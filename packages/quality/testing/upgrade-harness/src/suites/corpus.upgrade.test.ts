import { describe, expect, it } from 'vitest';

import { resolveUpgradeRunConfig } from '../config';
import { runTwinWorldUpgrade } from '../runner/docker-twin-world';
import { CorpusReplaySuite } from '../scenarios/corpus';

const runConfig = resolveUpgradeRunConfig();

describe.skipIf(!runConfig)(
	'Layer 1B/1C: Broader Node & Expression Corpus Replay (Docker Upgrade)',
	() => {
		it('preserves normalized per-node outputs across curated offline CLI fixtures and grammar-generated workflows', async () => {
			if (!runConfig) return;

			const suite = new CorpusReplaySuite({
				prefix: `corpus-${Date.now().toString(36)}`,
			});

			const report = await runTwinWorldUpgrade(
				{
					name: 'broader-node-and-expression-corpus',
					seed: async (client) => await suite.seedBaseline(client),
					verify: async (client, seedState) => await suite.verifyPostUpgrade(client, seedState),
				},
				{
					config: runConfig,
					testLicense: { plan: 'enterprise' },
				},
			);

			expect(report.regressions, JSON.stringify(report, null, 2)).toEqual([]);
			expect(report.overallVerdict).toBe('PASS');
		});
	},
);
