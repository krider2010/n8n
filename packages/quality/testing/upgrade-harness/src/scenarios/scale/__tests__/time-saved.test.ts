import { describe, expect, it } from 'vitest';
import type { N8nUpgradeClient, WorkflowRecord } from '../../../client/types';
import { TimeSavedUpgradeOracle } from '../time-saved';

function createFakeInsightsClient(
	opts: {
		insightsUnsupported?: boolean;
		postUpgradeTimeSavedBroken?: boolean;
	} = {},
) {
	let phase: 'baseline' | 'post-upgrade' = 'baseline';
	let totalTimeSavedMin = 0;

	const client: N8nUpgradeClient = {
		baseUrl: 'http://fake-scale.local',
		cookieHeader: 'n8n-auth=fake',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=fake',
		withSession: () => client,
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => ({}),
		createWorkflow: async (wf): Promise<WorkflowRecord> => ({
			...wf,
			id: 'wf-ts-1',
			active: false,
			versionId: 'v1',
		}),
		updateWorkflow: async () => {
			throw new Error('unused');
		},
		getWorkflow: async () => {
			throw new Error('unused');
		},
		activateWorkflow: async (id) => ({
			id,
			name: 'ts',
			nodes: [],
			connections: {},
			active: true,
			versionId: 'v1',
		}),
		deactivateWorkflow: async (id) => ({
			id,
			name: 'ts',
			nodes: [],
			connections: {},
			active: false,
		}),
		runWorkflowManually: async () => ({ status: 200, body: {} }),
		callWebhook: async () => {
			if (!(phase === 'post-upgrade' && opts.postUpgradeTimeSavedBroken)) {
				totalTimeSavedMin += 15;
			}
			return { status: 200, headers: {}, body: { ok: true, minutesSaved: 15 }, rawText: '{}' };
		},
		listExecutions: async () => [],
		getExecution: async () => {
			throw new Error('unused');
		},
		createCredential: async () => {
			throw new Error('unused');
		},
		createProject: async () => ({ id: 'p1', name: 'p1' }),
		inviteUsers: async () => [],
		rawRequest: async <T = unknown>(path: string) => {
			if (path === '/rest/insights/summary') {
				if (opts.insightsUnsupported) {
					return { ok: false, status: 404, headers: {}, data: null as T, rawText: 'not found' };
				}
				return {
					ok: true,
					status: 200,
					headers: {},
					data: {
						data: { timeSaved: { value: totalTimeSavedMin, unit: 'minute', deviation: 0 } },
					} as T,
					rawText: '{}',
				};
			}
			return { ok: false, status: 404, headers: {}, data: null as T, rawText: 'not found' };
		},
	};

	return {
		client,
		enterPostUpgrade() {
			phase = 'post-upgrade';
		},
	};
}

describe('TimeSavedUpgradeOracle (GOV-286)', () => {
	it('passes when baseline and post-upgrade Time Saved runs increment Insights summary', async () => {
		const fake = createFakeInsightsClient();
		const oracle = new TimeSavedUpgradeOracle({
			prefix: 'gov-test',
			minutesPerRun: 15,
			baselineRuns: 2,
			postUpgradeRuns: 2,
			insightsPollTimeoutMs: 200,
			pollIntervalMs: 10,
		});

		const seed = await oracle.seedBaseline(fake.client);
		expect(seed.supported).toBe(true);
		expect(seed.baselineTimeSavedMin).toBe(30);

		fake.enterPostUpgrade();
		const outcomes = await oracle.verifyPostUpgrade(fake.client, seed);
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]?.passed).toBe(true);
	});

	it('detects GOV-286 regression when post-upgrade worker runs fail to record timeSaved', async () => {
		const fake = createFakeInsightsClient({ postUpgradeTimeSavedBroken: true });
		const oracle = new TimeSavedUpgradeOracle({
			prefix: 'gov-reg',
			minutesPerRun: 15,
			baselineRuns: 2,
			postUpgradeRuns: 2,
			insightsPollTimeoutMs: 60,
			pollIntervalMs: 10,
		});

		const seed = await oracle.seedBaseline(fake.client);
		expect(seed.supported).toBe(true);

		fake.enterPostUpgrade();
		const outcomes = await oracle.verifyPostUpgrade(fake.client, seed);
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]?.passed).toBe(false);
		expect(outcomes[0]?.detail).toContain('GOV-286 regression');
	});

	it('gracefully skips when Insights summary endpoint is unavailable on baseline', async () => {
		const fake = createFakeInsightsClient({ insightsUnsupported: true });
		const oracle = new TimeSavedUpgradeOracle({
			prefix: 'gov-skip',
			insightsPollTimeoutMs: 50,
			pollIntervalMs: 10,
		});

		const seed = await oracle.seedBaseline(fake.client);
		expect(seed.supported).toBe(false);

		fake.enterPostUpgrade();
		const outcomes = await oracle.verifyPostUpgrade(fake.client, seed);
		expect(outcomes[0]?.passed).toBe(true);
		expect(outcomes[0]?.detail).toContain('Skipped:');
	});
});
