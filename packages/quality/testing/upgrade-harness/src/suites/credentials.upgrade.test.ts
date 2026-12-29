import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { UpgradeMockHttpServer } from '../helpers/mock-http-server';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';
import { CredentialUpgradeSuite } from '../scenarios/credentials';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)('Credential Decryption & Execution (Docker Upgrade)', () => {
	it('preserves encrypted HTTP and Postgres credentials across minor upgrade', async () => {
		if (!runConfig) return;

		const mockServer = new UpgradeMockHttpServer();
		const { containerBaseUrl } = await mockServer.start({ exposeToContainers: true });

		try {
			const suite = new CredentialUpgradeSuite(`cred-${Date.now().toString(36)}`);
			const report = await runTwinWorldUpgrade(
				{
					name: 'credential-decryption-and-execution',
					seed: async (client, context) =>
						await suite.seedBaseline(client, {
							mockBaseUrl: containerBaseUrl,
							postgres: context.postgres,
						}),
					verify: async (client, seedState) => await suite.verifyPostUpgrade(client, seedState),
				},
				{
					config: runConfig,
					testLicense: { plan: 'enterprise' },
				},
			);

			expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
			expect(report.overallVerdict).toBe('PASS');
		} finally {
			await mockServer.stop();
		}
	});
});
