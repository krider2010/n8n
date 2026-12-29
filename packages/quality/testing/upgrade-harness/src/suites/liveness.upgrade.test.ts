import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { TriggerLivenessWatchdog } from '../liveness/watchdog';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)('Slice 1: Trigger Liveness Watchdog (Docker Upgrade)', () => {
	it('keeps interval schedules, 5-field cron, and webhooks firing across minor upgrade', async () => {
		if (!runConfig) return;

		const watchdog = new TriggerLivenessWatchdog(`live-${Date.now().toString(36)}`);
		const report = await runTwinWorldUpgrade(
			{
				name: 'trigger-liveness-watchdog',
				seed: async (client) =>
					await watchdog.seedAndVerifyBaseline(client, {
						intervalTimeoutMs: runConfig.livenessTimeoutMs,
					}),
				verify: async (client, seedState) =>
					await watchdog.verifyPostUpgrade(client, seedState, {
						intervalTimeoutMs: runConfig.livenessTimeoutMs,
						waitForFiveFieldCron: process.env.UPGRADE_WAIT_CRON === 'true',
					}),
			},
			{
				config: runConfig,
				testLicense: { plan: 'enterprise' },
			},
		);

		expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
		expect(report.overallVerdict).toBe('PASS');
	});
});
