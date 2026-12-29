import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';
import { UpgradeMockHttpServer } from '../helpers/mock-http-server';
import {
	buildCustomTriggerExtensionFile,
	CoreUpgradeSuite,
	CUSTOM_TRIGGER_EXTENSION_DIR,
	CustomTriggerStaticDataSuite,
	ExtendedCoreUpgradeSuite,
} from '../scenarios/core';
import { CredentialUpgradeSuite } from '../scenarios/credentials';
import { PublicApiUpgradeSuite } from '../scenarios/public-api';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)(
	'Slice 2: Core Workflows, Engine & Durable State (Docker Upgrade)',
	() => {
		it('preserves expression outputs, error branches, static data, version split, Wait, and execution readback', async () => {
			if (!runConfig) return;

			const prefix = `core-${Date.now().toString(36)}`;
			const coreSuite = new CoreUpgradeSuite({ prefix });
			const extendedSuite = new ExtendedCoreUpgradeSuite({ prefix: `${prefix}-ext` });
			const credSuite = new CredentialUpgradeSuite(`${prefix}-cred`);
			const publicApiSuite = new PublicApiUpgradeSuite(`${prefix}-pubapi`);
			const customTriggerSuite = new CustomTriggerStaticDataSuite({ prefix: `${prefix}-ctrig` });
			const mockServer = new UpgradeMockHttpServer();
			const { containerBaseUrl } = await mockServer.start({ exposeToContainers: true });

			let report;
			try {
				report = await runTwinWorldUpgrade(
					{
						name: 'core-workflows-and-durable-state',
						seed: async (client, ctx) => ({
							core: await coreSuite.seedBaseline(client),
							extended: await extendedSuite.seedBaseline(client),
							credentials: await credSuite.seedBaseline(client, {
								mockBaseUrl: containerBaseUrl,
								postgres: ctx.postgres,
							}),
							publicApi: await publicApiSuite.seedBaseline(client),
							customTrigger: await customTriggerSuite.seedBaseline(client),
						}),
						verify: async (client, seedState) => [
							...(await coreSuite.verifyPostUpgrade(client, seedState.core)),
							...(await extendedSuite.verifyPostUpgrade(client, seedState.extended)),
							...(await credSuite.verifyPostUpgrade(client, seedState.credentials)),
							...(await publicApiSuite.verifyPostUpgrade(client, seedState.publicApi)),
							...(await customTriggerSuite.verifyPostUpgrade(client, seedState.customTrigger)),
						],
					},
					{
						config: runConfig,
						testLicense: { plan: 'enterprise' },
						env: {
							N8N_CUSTOM_EXTENSIONS: CUSTOM_TRIGGER_EXTENSION_DIR,
						},
						files: [buildCustomTriggerExtensionFile()],
					},
				);
			} finally {
				await mockServer.stop();
			}

			expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
			expect(report.overallVerdict).toBe('PASS');
		});
	},
);
