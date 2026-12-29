import { describe, expect, it } from 'vitest';

import type { ExecutionSummary, N8nUpgradeClient, WorkflowRecord } from '../../client/types';
import { evaluateTwinWorld } from '../../runner/twin-world';
import {
	findNewSuccessfulExecutions,
	TriggerLivenessWatchdog,
	type WatchdogSeedState,
} from '../watchdog';

function createStubClient(overrides: {
	activeById?: Record<string, boolean>;
	executionsById?: Record<string, ExecutionSummary[]>;
	webhookStatus?: number;
	webhookBody?: (nonce: string) => unknown;
}): N8nUpgradeClient {
	return {
		baseUrl: 'http://stub.local',
		cookieHeader: 'n8n-auth=stub',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=stub',
		withSession: () => createStubClient(overrides),
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => ({}),
		createWorkflow: async (wf) => ({ ...wf, id: 'wf-1', active: false, versionId: 'v1' }),
		updateWorkflow: async (id, patch) => ({
			id,
			name: patch.name ?? 'wf',
			nodes: patch.nodes ?? [],
			connections: patch.connections ?? {},
			active: false,
		}),
		getWorkflow: async (id): Promise<WorkflowRecord> => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: overrides.activeById?.[id] ?? true,
		}),
		activateWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: true,
		}),
		deactivateWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: false,
		}),
		runWorkflowManually: async () => ({ status: 200, body: {} }),
		listExecutions: async (workflowId) => overrides.executionsById?.[workflowId] ?? [],
		getExecution: async (executionId) => ({
			id: executionId,
			workflowId: 'wf-1',
			finished: true,
			mode: 'trigger',
			status: 'success',
		}),
		callWebhook: async (_path, opts) => {
			const nonce = (opts?.body as { nonce?: string } | undefined)?.nonce ?? '';
			const body = overrides.webhookBody ? overrides.webhookBody(nonce) : { ok: true, nonce };
			return {
				status: overrides.webhookStatus ?? 200,
				headers: {},
				body,
				rawText: JSON.stringify(body),
			};
		},
		createCredential: async (p) => ({ id: 'cred-1', name: p.name, type: p.type }),
		createProject: async (name) => ({ id: 'proj-1', name }),
		inviteUsers: async () => [],
		rawRequest: async () => ({
			status: 200,
			ok: true,
			data: {} as never,
			rawText: '{}',
			headers: {},
		}),
	};
}

describe('TriggerLivenessWatchdog', () => {
	it('filters out pre-upgrade and failed executions using watermark + timestamp', () => {
		const cutoff = '2026-12-29T12:00:00.000Z';
		const seen = new Set(['ex-old-1']);
		const executions: ExecutionSummary[] = [
			{
				id: 'ex-old-1',
				workflowId: 'wf-1',
				finished: true,
				mode: 'trigger',
				status: 'success',
				startedAt: '2026-12-29T12:00:05.000Z',
			},
			{
				id: 'ex-stale',
				workflowId: 'wf-1',
				finished: true,
				mode: 'trigger',
				status: 'success',
				startedAt: '2026-12-29T11:59:50.000Z',
			},
			{
				id: 'ex-err',
				workflowId: 'wf-1',
				finished: true,
				mode: 'trigger',
				status: 'error',
				startedAt: '2026-12-29T12:00:06.000Z',
			},
			{
				id: 'ex-fresh',
				workflowId: 'wf-1',
				finished: true,
				mode: 'trigger',
				status: 'success',
				startedAt: '2026-12-29T12:00:07.000Z',
			},
		];

		const fresh = findNewSuccessfulExecutions(executions, seen, cutoff);
		expect(fresh.map((e) => e.id)).toEqual(['ex-fresh']);
	});

	it('detects silent post-upgrade schedule stoppage even when workflow stays active=true', async () => {
		const watchdog = new TriggerLivenessWatchdog('test');
		const seed: WatchdogSeedState = {
			prefix: 'test',
			watermarks: [
				{
					capturedAtIso: '2026-12-29T12:00:00.000Z',
					workflowId: 'wf-interval',
					workflowName: 'interval',
					kind: 'interval-schedule',
					seenExecutionIds: ['ex-1'],
				},
				{
					capturedAtIso: '2026-12-29T12:00:00.000Z',
					workflowId: 'wf-wh',
					workflowName: 'webhook',
					kind: 'webhook',
					seenExecutionIds: [],
					webhookPath: 'test/live',
				},
			],
		};

		const stalledClient = createStubClient({
			activeById: { 'wf-interval': true, 'wf-wh': true },
			executionsById: {
				'wf-interval': [
					{
						id: 'ex-1',
						workflowId: 'wf-interval',
						finished: true,
						mode: 'trigger',
						status: 'success',
					},
				],
			},
		});

		const outcomes = await watchdog.verifyPostUpgrade(stalledClient, seed, {
			intervalTimeoutMs: 60,
			pollIntervalMs: 15,
		});

		expect(outcomes).toEqual([
			expect.objectContaining({
				name: 'liveness:interval-schedule',
				passed: false,
				detail: expect.stringContaining('Silent stoppage'),
			}),
			expect.objectContaining({
				name: 'liveness:webhook',
				passed: true,
			}),
		]);
	});

	it('classifies A->A passing + A->B failing as UPGRADE_REGRESSION via evaluateTwinWorld', () => {
		const report = evaluateTwinWorld(
			'n8nio/n8n:2.45.0',
			'n8nio/n8n:2.46.0-rc.1',
			[
				{ name: 'liveness:interval-schedule', passed: true },
				{ name: 'liveness:webhook', passed: true },
			],
			[
				{ name: 'liveness:interval-schedule', passed: false, detail: 'Silent stoppage' },
				{ name: 'liveness:webhook', passed: true },
			],
		);

		expect(report.overallVerdict).toBe('UPGRADE_REGRESSION');
		expect(report.regressions).toHaveLength(1);
		expect(report.regressions[0]?.name).toBe('liveness:interval-schedule');
	});
});
