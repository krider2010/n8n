import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';
import {
	ExternalServicesUpgradeSuite,
	requiredContainerServices,
	resolveEnabledIntegrations,
} from '../scenarios/integrations';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)(
	'Layer 2B (Nightly): External-Service & Enterprise Integration Upgrade Continuity',
	() => {
		it('preserves SMTP, LangChain/LiteLLM, S3/SecretsManager, Kafka triggers, and Keycloak OIDC across upgrade', async () => {
			if (!runConfig) return;

			const enabled = resolveEnabledIntegrations();
			const suite = new ExternalServicesUpgradeSuite({
				prefix: `int-${Date.now().toString(36)}`,
				integrations: enabled,
			});

			const report = await runTwinWorldUpgrade(
				{
					name: 'external-services-integration-continuity',
					seed: async (client, ctx) => await suite.seedBaseline(client, ctx),
					verify: async (client, seedState, world, ctx) =>
						await suite.verifyPostUpgrade(client, seedState, world, ctx),
				},
				{
					config: runConfig,
					testLicense: { plan: 'enterprise' },
					services: requiredContainerServices(enabled),
				},
			);

			expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
			expect(report.overallVerdict, JSON.stringify(report, null, 2)).toBe('PASS');
		});
	},
);
