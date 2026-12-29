import { describe, expect, it } from 'vitest';

import type { N8nUpgradeClient, WorkflowDefinition, WorkflowRecord } from '../../../client/types';
import {
	computePercentile,
	evaluateRollingLoad,
	RollingLoadDriver,
	summarizeRollingLoadSamples,
	type RollingLoadSample,
} from '../rolling-load';
import {
	buildVariedSeedWorkflow,
	runBoundedPool,
	SCALE_PROFILES,
	seedLivedInInstance,
} from '../seeder';

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

function createScaleStubClient(
	options: {
		delayMs?: number;
		webhookHandler?: (
			path: string,
			callIndex: number,
		) => Promise<{ status: number; body?: unknown }> | { status: number; body?: unknown };
		onInFlightChange?: (currentInFlight: number) => void;
	} = {},
): {
	client: N8nUpgradeClient;
	createdWorkflows: WorkflowDefinition[];
	activatedIds: string[];
	webhookCalls: string[];
	manualRunIds: string[];
	tagNames: string[];
	maxInFlight: () => number;
} {
	const createdWorkflows: WorkflowDefinition[] = [];
	const activatedIds: string[] = [];
	const webhookCalls: string[] = [];
	const manualRunIds: string[] = [];
	const tagNames: string[] = [];
	let wfSeq = 0;
	let tagSeq = 0;
	let webhookSeq = 0;
	let inFlight = 0;
	let peakInFlight = 0;

	async function track<T>(fn: () => Promise<T>): Promise<T> {
		inFlight += 1;
		if (inFlight > peakInFlight) {
			peakInFlight = inFlight;
		}
		options.onInFlightChange?.(inFlight);
		try {
			if (options.delayMs && options.delayMs > 0) {
				await delay(options.delayMs);
			}
			return await fn();
		} finally {
			inFlight -= 1;
			options.onInFlightChange?.(inFlight);
		}
	}

	const client: N8nUpgradeClient = {
		baseUrl: 'http://stub-scale.local',
		cookieHeader: 'n8n-auth=stub',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=stub',
		withSession: () => client,
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => ({}),
		createWorkflow: async (wf): Promise<WorkflowRecord> =>
			await track(async () => {
				wfSeq += 1;
				createdWorkflows.push(wf);
				return {
					...wf,
					id: `wf-${wfSeq}`,
					active: false,
					versionId: `v-${wfSeq}`,
				};
			}),
		updateWorkflow: async (id, patch) => ({
			id,
			name: patch.name ?? id,
			nodes: patch.nodes ?? [],
			connections: patch.connections ?? {},
			active: false,
		}),
		getWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: true,
		}),
		activateWorkflow: async (id) =>
			await track(async () => {
				activatedIds.push(id);
				return {
					id,
					name: id,
					nodes: [],
					connections: {},
					active: true,
				};
			}),
		deactivateWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: false,
		}),
		runWorkflowManually: async (wf) =>
			await track(async () => {
				manualRunIds.push(wf.id);
				return {
					executionId: `exec-manual-${manualRunIds.length}`,
					status: 200,
					body: { ok: true },
				};
			}),
		listExecutions: async () => [],
		getExecution: async (id) => ({
			id,
			workflowId: 'wf-1',
			finished: true,
			mode: 'manual',
			status: 'success',
		}),
		callWebhook: async (path) =>
			await track(async () => {
				webhookSeq += 1;
				webhookCalls.push(path);
				const res = options.webhookHandler
					? await options.webhookHandler(path, webhookSeq)
					: { status: 200, body: { ok: true } };
				const body = res.body ?? { ok: res.status >= 200 && res.status < 300 };
				return {
					status: res.status,
					headers: {},
					body,
					rawText: JSON.stringify(body),
				};
			}),
		createCredential: async (p) => ({ id: 'cred-1', name: p.name, type: p.type }),
		createProject: async (name) => ({ id: 'proj-1', name }),
		inviteUsers: async () => [],
		rawRequest: async <T = unknown>(path: string, init?: RequestInit & { json?: unknown }) =>
			await track(async () => {
				if (path === '/rest/tags' && init?.method === 'POST') {
					tagSeq += 1;
					const payload = (init.json ?? {}) as { name?: string };
					const name = payload.name ?? `tag-${tagSeq}`;
					tagNames.push(name);
					return {
						status: 200,
						ok: true,
						data: { data: { id: `tag-${tagSeq}`, name } } as T,
						rawText: JSON.stringify({ id: `tag-${tagSeq}`, name }),
						headers: {},
					};
				}
				return {
					status: 200,
					ok: true,
					data: {} as T,
					rawText: '{}',
					headers: {},
				};
			}),
	};

	return {
		client,
		createdWorkflows,
		activatedIds,
		webhookCalls,
		manualRunIds,
		tagNames,
		maxInFlight: () => peakInFlight,
	};
}

describe('Layer 3 Lived-In Scale & Rolling Load', () => {
	describe('computePercentile', () => {
		it('handles empty, singleton, and unsorted 1..100 latency distributions accurately', () => {
			expect(computePercentile([], 50)).toBe(0);
			expect(computePercentile([42], 50)).toBe(42);
			expect(computePercentile([42], 95)).toBe(42);
			expect(computePercentile([42], 99)).toBe(42);

			// Unsorted 1..100
			const values = Array.from({ length: 100 }, (_, i) => 100 - i);
			expect(computePercentile(values, 0)).toBe(1);
			expect(computePercentile(values, 50)).toBe(50);
			expect(computePercentile(values, 95)).toBe(95);
			expect(computePercentile(values, 99)).toBe(99);
			expect(computePercentile(values, 100)).toBe(100);
		});
	});

	describe('RollingLoadDriver & evaluateRollingLoad', () => {
		it('runs continuous webhook traffic across phases and passes error-rate and p95 thresholds', async () => {
			const { client } = createScaleStubClient({
				webhookHandler: async () => {
					await delay(2);
					return { status: 200 };
				},
			});

			const driver = new RollingLoadDriver({
				webhookPath: 'scale/rolling-probe',
				concurrency: 3,
				intervalMs: 5,
				maxErrorRate: 0.05,
				maxP95LatencyMs: 500,
			});

			driver.start(client, 'pre-upgrade');
			expect(driver.isRunning()).toBe(true);
			await delay(25);
			driver.setPhase('rolling-swap');
			await delay(25);
			driver.setPhase('post-upgrade');
			await delay(25);

			const summary = await driver.stop();
			expect(driver.isRunning()).toBe(false);
			expect(summary.totalRequests).toBeGreaterThanOrEqual(6);
			expect(summary.successCount).toBe(summary.totalRequests);
			expect(summary.failureCount).toBe(0);
			expect(summary.errorRate).toBe(0);
			expect(summary.statusCounts['200']).toBe(summary.totalRequests);
			expect(Object.keys(summary.phases).length).toBeGreaterThanOrEqual(2);
			expect(summary.p50Ms).toBeGreaterThanOrEqual(0);
			expect(summary.p95Ms).toBeGreaterThanOrEqual(summary.p50Ms);
			expect(summary.p99Ms).toBeGreaterThanOrEqual(summary.p95Ms);

			const outcomes = driver.evaluate(summary);
			expect(outcomes).toHaveLength(3);
			expect(outcomes.every((o) => o.passed)).toBe(true);
		});

		it('fails error-rate threshold when rolling swap produces 502s and network errors', async () => {
			const { client } = createScaleStubClient({
				webhookHandler: async (_path, callIndex) => {
					if (callIndex % 3 === 0) {
						throw new Error('socket hang up');
					}
					if (callIndex % 2 === 0) {
						return { status: 502 };
					}
					return { status: 200 };
				},
			});

			const driver = new RollingLoadDriver({
				webhookPath: 'scale/rolling-flaky',
				concurrency: 2,
				intervalMs: 4,
				maxErrorRate: 0.05,
				maxP95LatencyMs: 500,
			});

			driver.start(client, 'rolling-swap');
			await delay(40);
			const summary = await driver.stop();

			expect(summary.totalRequests).toBeGreaterThanOrEqual(4);
			expect(summary.failureCount).toBeGreaterThan(0);
			expect(summary.errorRate).toBeGreaterThan(0.05);
			expect((summary.statusCounts['502'] ?? 0) + (summary.statusCounts.network_error ?? 0)).toBe(
				summary.failureCount,
			);

			const outcomes = evaluateRollingLoad(summary, {
				maxErrorRate: 0.05,
				maxP95LatencyMs: 500,
			});
			const errorOutcome = outcomes.find((o) => o.name === 'rolling-load:error-rate');
			expect(errorOutcome?.passed).toBe(false);
			expect(errorOutcome?.detail).toContain('exceeded threshold');
		});

		it('fails p95 latency threshold when tail latency spikes above SLO', async () => {
			const samples: RollingLoadSample[] = Array.from({ length: 20 }, (_, i) => ({
				seq: i + 1,
				phase: 'rolling-main',
				startedAtMs: 1_700_000_000_000 + i * 10,
				latencyMs: i < 18 ? 15 : 260,
				status: 200,
				ok: true,
			}));

			const summary = summarizeRollingLoadSamples('scale/rolling-slow', samples, {
				startedAtMs: 1_700_000_000_000,
				stoppedAtMs: 1_700_000_000_500,
			});

			expect(summary.p50Ms).toBe(15);
			expect(summary.p95Ms).toBe(260);
			expect(summary.p99Ms).toBe(260);

			const outcomes = evaluateRollingLoad(summary, {
				maxErrorRate: 0.01,
				maxP95LatencyMs: 100,
			});
			expect(outcomes.find((o) => o.name === 'rolling-load:traffic-observed')?.passed).toBe(true);
			expect(outcomes.find((o) => o.name === 'rolling-load:error-rate')?.passed).toBe(true);
			const p95Outcome = outcomes.find((o) => o.name === 'rolling-load:p95-latency');
			expect(p95Outcome?.passed).toBe(false);
			expect(p95Outcome?.detail).toContain('260ms');
		});

		it('fails all checks when zero requests were observed', () => {
			const emptySummary = summarizeRollingLoadSamples('scale/empty', [], {
				startedAtMs: 1_700_000_000_000,
				stoppedAtMs: 1_700_000_000_100,
			});

			const outcomes = evaluateRollingLoad(emptySummary, {
				maxErrorRate: 0.01,
				maxP95LatencyMs: 250,
			});
			expect(outcomes.every((o) => !o.passed)).toBe(true);
		});
	});

	describe('seedLivedInInstance & bounded concurrency', () => {
		it('exposes realistic escalating SCALE_PROFILES presets', () => {
			expect(SCALE_PROFILES.small.workflowCount).toBeLessThan(SCALE_PROFILES.medium.workflowCount);
			expect(SCALE_PROFILES.medium.workflowCount).toBeLessThan(
				SCALE_PROFILES['lived-in'].workflowCount,
			);
			expect(SCALE_PROFILES['lived-in'].activeWorkflowCount).toBeLessThanOrEqual(
				SCALE_PROFILES['lived-in'].workflowCount,
			);
		});

		it('enforces bounded worker pool concurrency strictly below the configured limit', async () => {
			const items = Array.from({ length: 15 }, (_, i) => i);
			let active = 0;
			let observedPeak = 0;

			const { results, maxObservedConcurrency } = await runBoundedPool(items, 3, async (item) => {
				active += 1;
				observedPeak = Math.max(observedPeak, active);
				await delay(5);
				active -= 1;
				return item * 10;
			});

			expect(results).toEqual(items.map((item) => item * 10));
			expect(observedPeak).toBeLessThanOrEqual(3);
			expect(observedPeak).toBeGreaterThanOrEqual(2);
			expect(maxObservedConcurrency).toBe(observedPeak);
		});

		it('seeds varied workflows, tags, active webhooks, and executions within bounded concurrency', async () => {
			const stub = createScaleStubClient({ delayMs: 4 });
			const report = await seedLivedInInstance(stub.client, {
				prefix: 'scale-test',
				workflowCount: 8,
				activeWorkflowCount: 3,
				executionsPerWorkflow: 2,
				tagCount: 4,
				concurrency: 3,
			});

			expect(report.prefix).toBe('scale-test');
			expect(report.tagsCreated).toHaveLength(4);
			expect(report.workflowsCreated).toBe(8);
			expect(report.activeWorkflows).toBe(3);
			expect(report.activeWebhookPaths).toHaveLength(3);
			expect(report.workflowIds).toHaveLength(8);
			expect(report.executionsTriggered).toBe(16);
			expect(report.executionsSucceeded).toBe(16);
			expect(report.executionsFailed).toBe(0);

			// Active workflows ran via webhooks (3 * 2 = 6), inactive via manual runs (5 * 2 = 10)
			expect(stub.activatedIds).toHaveLength(3);
			expect(stub.webhookCalls).toHaveLength(6);
			expect(stub.manualRunIds).toHaveLength(10);

			// Bounded concurrency never exceeded 3 in-flight operations
			expect(report.maxObservedConcurrency).toBeLessThanOrEqual(3);
			expect(stub.maxInFlight()).toBeLessThanOrEqual(3);
			expect(stub.maxInFlight()).toBeGreaterThanOrEqual(2);

			// Workflows vary in node count (2..5 nodes)
			const distinctNodeCounts = new Set(stub.createdWorkflows.map((wf) => wf.nodes.length));
			expect(distinctNodeCounts.size).toBe(4);
			expect(buildVariedSeedWorkflow('p', 0).nodes.length).toBe(2);
			expect(buildVariedSeedWorkflow('p', 3).nodes.length).toBe(5);
		});

		it('seeds weighted realistic archetypes (webhooks, branching, code, cron schedules, forms, pinned drafts)', async () => {
			const stub = createScaleStubClient({ delayMs: 1 });
			const report = await seedLivedInInstance(stub.client, {
				...SCALE_PROFILES.small,
				prefix: 'arch-test',
				workflowCount: 12,
				activeWorkflowCount: 8,
				executionsPerWorkflow: 1,
				tagCount: 3,
				concurrency: 3,
			});

			expect(report.workflowsCreated).toBe(12);
			expect(report.activeWorkflows).toBe(8);
			expect(Object.keys(report.archetypeCounts).length).toBeGreaterThanOrEqual(5);
			expect(report.activeWebhookPaths.length).toBeGreaterThan(0);
			expect(report.activeScheduleWorkflowIds.length).toBeGreaterThan(0);
			expect(report.activeFormPaths.length).toBeGreaterThan(0);
			expect(stub.createdWorkflows.some((wf) => Boolean(wf.pinData))).toBe(true);
		});
	});
});
