import { createN8NStack } from 'n8n-containers';
import { describe, expect, it } from 'vitest';

import { N8nHttpClient } from '../client/n8n-api';
import { resolveUpgradeRunConfig, topologyDimensions } from '../config';
import { buildWebhookLivenessWorkflow } from '../liveness/workflows';
import {
	RollingLoadDriver,
	SCALE_PROFILES,
	seedLivedInInstance,
	TimeSavedUpgradeOracle,
} from '../scenarios/scale';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)(
	'Slice 4: Lived-In Scale & Rolling Load Upgrade (Docker Upgrade)',
	() => {
		it('survives a lived-in rolling multi-main upgrade under continuous webhook traffic', async () => {
			if (!runConfig) return;

			const dims = topologyDimensions(runConfig.topology);
			const sharedEnv: Record<string, string> = {
				N8N_ENCRYPTION_KEY: runConfig.encryptionKey,
				N8N_RUNNERS_MODE: 'internal',
				N8N_INSIGHTS_FLUSH_INTERVAL_SECONDS: '1',
				N8N_INSIGHTS_FLUSH_BATCH_SIZE: '1',
				N8N_INSIGHTS_COMPACTION_INTERVAL_MINUTES: '0.05',
				...(runConfig.postgresSchema ? { DB_POSTGRESDB_SCHEMA: runConfig.postgresSchema } : {}),
			};

			const stack = await createN8NStack({
				image: runConfig.fromImage,
				postgres: true,
				mains: dims.mains,
				workers: dims.workers,
				webhooks: dims.webhooks,
				testLicense: { plan: 'enterprise' },
				env: sharedEnv,
			});

			try {
				const client = new N8nHttpClient(stack.baseUrl);
				await client.setupOwner({
					email: 'scale-owner@n8n.test',
					password: 'UpgradeHarnessPassword123!',
				});

				const prefix = `scale-${Date.now().toString(36)}`;
				await seedLivedInInstance(client, SCALE_PROFILES.small);
				const pgSchema = runConfig.postgresSchema ?? 'public';
				const timeSavedOracle = new TimeSavedUpgradeOracle({
					prefix,
					readTimeSavedMinutes: async () => {
						try {
							const raw = await stack.services.postgres.exec(
								`SELECT (
								COALESCE((SELECT SUM(value) FROM "${pgSchema}"."insights_raw" WHERE type = 0), 0) +
								COALESCE((SELECT SUM(value) FROM "${pgSchema}"."insights_by_period" WHERE type = 0), 0)
							)::bigint;`,
							);
							const parsed = Number(raw.trim().split(/\s+/).pop());
							return Number.isFinite(parsed) ? parsed : null;
						} catch {
							return null;
						}
					},
				});
				const timeSavedSeed = await timeSavedOracle.seedBaseline(client);

				const webhookPath = `${prefix}/rolling-load`;
				const loadWf = await client.createWorkflow(
					buildWebhookLivenessWorkflow(prefix, webhookPath),
				);
				await client.activateWorkflow(loadWf.id, loadWf.versionId);

				const driver = new RollingLoadDriver({
					webhookPath,
					concurrency: 4,
					intervalMs: 250,
					maxErrorRate: 0.05,
					maxP95LatencyMs: 5_000,
				});

				driver.start(client);
				let summary;
				try {
					await stack.upgradeCluster({
						image: runConfig.toImage,
						strategy: dims.mains > 1 ? 'rolling' : 'cold',
						env: sharedEnv,
						onStep: (step) => {
							driver.setPhase(
								`${step.phase}:${step.role ?? 'cluster'}-${step.instanceNumber ?? 0}`,
							);
						},
					});
				} finally {
					summary = await driver.stop();
				}

				await client.login('scale-owner@n8n.test', 'UpgradeHarnessPassword123!');
				const timeSavedOutcomes = await timeSavedOracle.verifyPostUpgrade(client, timeSavedSeed);
				const outcomes = [...driver.evaluate(summary), ...timeSavedOutcomes];
				const failed = outcomes.filter((o) => !o.passed);
				expect(failed, JSON.stringify(outcomes, null, 2)).toEqual([]);
			} finally {
				await stack.stop();
			}
		});
	},
);
