import { describe, expect, it } from 'vitest';

import type {
	ExecutionDetail,
	ExecutionSummary,
	N8nUpgradeClient,
	WebhookResponse,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../../client/types';
import { evaluateTwinWorld } from '../../../runner/twin-world';
import {
	buildCodeErrorBranchWorkflow,
	buildDurableWaitWorkflow,
	buildStaticDataCounterWorkflow,
	buildVersionSplitWorkflowV1,
	buildVersionSplitWorkflowV2,
	buildWebhookTransformWorkflow,
	CoreUpgradeSuite,
	diffJson,
	DURABLE_WAIT_FINAL_MARKER,
	formatJsonDiff,
	VERSION_SPLIT_DRAFT_MARKER,
	VERSION_SPLIT_PUBLISHED_MARKER,
	WEBHOOK_TRANSFORM_EXPECTED,
	type CoreSeedState,
} from '../index';

interface StubWorkflowState {
	record: WorkflowRecord;
	activateCalls: number;
	updateCalls: number;
}

interface StubClientOverrides {
	webhookHandler?: (
		path: string,
		body: unknown,
		state: Map<string, StubWorkflowState>,
	) => WebhookResponse;
	getExecution?: (executionId: string) => Promise<ExecutionDetail>;
	getWorkflow?: (id: string, stored?: WorkflowRecord) => Promise<WorkflowRecord>;
}

function createStubClient(overrides: StubClientOverrides = {}): {
	client: N8nUpgradeClient;
	workflows: Map<string, StubWorkflowState>;
	webhookCalls: Array<{ path: string; body: unknown }>;
} {
	const workflows = new Map<string, StubWorkflowState>();
	const executionsByWorkflow = new Map<string, ExecutionSummary[]>();
	const executionDetails = new Map<string, ExecutionDetail>();
	const webhookCalls: Array<{ path: string; body: unknown }> = [];
	let workflowSeq = 0;
	let executionSeq = 0;
	let staticCount = 0;

	const defaultWebhookHandler = (path: string, body: unknown): WebhookResponse => {
		if (path.endsWith('-webhook-transform')) {
			return {
				status: 200,
				headers: {},
				body: { ...WEBHOOK_TRANSFORM_EXPECTED },
				rawText: JSON.stringify(WEBHOOK_TRANSFORM_EXPECTED),
			};
		}
		if (path.endsWith('-code-error-branch')) {
			const payload = {
				first_default: 'boom [line 1]',
				first_1: 'boom [line 1]',
				json_error: 'boom [line 1]',
				pass_first: 'boom [line 1]',
				try_catch: 'OK',
			};
			return { status: 200, headers: {}, body: payload, rawText: JSON.stringify(payload) };
		}
		if (path.endsWith('-static-data-counter')) {
			const seed =
				body !== null && typeof body === 'object' && 'seed' in body
					? (body as { seed?: unknown }).seed
					: undefined;
			if (typeof seed === 'number') {
				staticCount = seed;
			}
			staticCount += 1;
			const payload = { count: staticCount };
			return { status: 200, headers: {}, body: payload, rawText: JSON.stringify(payload) };
		}
		if (path.endsWith('-version-split')) {
			const payload = { marker: VERSION_SPLIT_PUBLISHED_MARKER };
			return { status: 200, headers: {}, body: payload, rawText: JSON.stringify(payload) };
		}
		if (path.endsWith('-durable-wait')) {
			const payload = { marker: DURABLE_WAIT_FINAL_MARKER, resumed: true };
			return { status: 200, headers: {}, body: payload, rawText: JSON.stringify(payload) };
		}
		return { status: 404, headers: {}, body: { message: 'not found' }, rawText: 'not found' };
	};

	const findWorkflowByWebhookPath = (path: string): WorkflowRecord | undefined => {
		for (const entry of workflows.values()) {
			const hasPath = entry.record.nodes.some((n) => {
				const params = n.parameters as Record<string, unknown> | undefined;
				return params?.path === path;
			});
			if (hasPath) return entry.record;
		}
		return undefined;
	};

	const client: N8nUpgradeClient = {
		baseUrl: 'http://stub.local',
		cookieHeader: 'n8n-auth=stub',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=stub',
		withSession: () => client,
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => ({}),
		createWorkflow: async (wf: WorkflowDefinition): Promise<WorkflowRecord> => {
			workflowSeq += 1;
			const id = `wf-${workflowSeq}`;
			const record: WorkflowRecord = {
				...wf,
				id,
				active: false,
				versionId: `${id}-v1`,
				activeVersionId: null,
			};
			workflows.set(id, { record, activateCalls: 0, updateCalls: 0 });
			return { ...record };
		},
		updateWorkflow: async (
			id: string,
			patch: Partial<WorkflowDefinition>,
		): Promise<WorkflowRecord> => {
			const entry = workflows.get(id);
			if (!entry) throw new Error(`Workflow ${id} not found`);
			entry.updateCalls += 1;
			const nextVersion = `${id}-v${entry.updateCalls + 1}`;
			entry.record = {
				...entry.record,
				...patch,
				id,
				versionId: nextVersion,
			};
			return { ...entry.record };
		},
		getWorkflow: async (id: string): Promise<WorkflowRecord> => {
			const stored = workflows.get(id)?.record;
			if (overrides.getWorkflow) {
				return await overrides.getWorkflow(id, stored);
			}
			if (!stored) {
				return {
					id,
					name: id,
					nodes: [{ id: 'n1', name: 'Webhook', type: 'n8n-nodes-base.webhook' }],
					connections: {},
					active: true,
				};
			}
			return { ...stored };
		},
		activateWorkflow: async (id: string, versionId?: string): Promise<WorkflowRecord> => {
			const entry = workflows.get(id);
			if (!entry) throw new Error(`Workflow ${id} not found`);
			entry.activateCalls += 1;
			const activeVersion = versionId ?? entry.record.versionId ?? `${id}-v1`;
			entry.record = {
				...entry.record,
				active: true,
				activeVersionId: activeVersion,
			};
			return { ...entry.record };
		},
		deactivateWorkflow: async (id: string): Promise<WorkflowRecord> => {
			const entry = workflows.get(id);
			if (!entry) throw new Error(`Workflow ${id} not found`);
			entry.record = { ...entry.record, active: false };
			return { ...entry.record };
		},
		runWorkflowManually: async (wf: WorkflowRecord) => {
			executionSeq += 1;
			return { executionId: `exec-manual-${executionSeq}`, status: 200, body: { wf: wf.id } };
		},
		listExecutions: async (workflowId: string): Promise<ExecutionSummary[]> => {
			return executionsByWorkflow.get(workflowId) ?? [];
		},
		getExecution: async (executionId: string): Promise<ExecutionDetail> => {
			if (overrides.getExecution) {
				return await overrides.getExecution(executionId);
			}
			const detail = executionDetails.get(executionId);
			if (!detail) {
				throw new Error(`Execution ${executionId} not found`);
			}
			return detail;
		},
		callWebhook: async (path, opts) => {
			const body = opts?.body;
			webhookCalls.push({ path, body });
			const res = overrides.webhookHandler
				? overrides.webhookHandler(path, body, workflows)
				: defaultWebhookHandler(path, body);

			const wf = findWorkflowByWebhookPath(path);
			if (wf && res.status === 200) {
				executionSeq += 1;
				const execId = `exec-${executionSeq}`;
				const summary: ExecutionSummary = {
					id: execId,
					workflowId: wf.id,
					finished: true,
					mode: 'webhook',
					status: 'success',
					startedAt: new Date(Date.now() + executionSeq * 1000).toISOString(),
					workflowVersionId: wf.activeVersionId ?? wf.versionId,
				};
				const list = executionsByWorkflow.get(wf.id) ?? [];
				list.push(summary);
				executionsByWorkflow.set(wf.id, list);
				executionDetails.set(execId, {
					...summary,
					workflowData: {
						id: wf.id,
						name: wf.name,
						nodes: wf.nodes,
						connections: wf.connections,
						settings: wf.settings,
					},
				});
			}
			return res;
		},
		createCredential: async (p) => ({ id: 'cred-1', name: p.name, type: p.type }),
		createProject: async (name) => ({ id: 'proj-1', name }),
		inviteUsers: async (users) => users.map((u, idx) => ({ id: `u-${idx}`, email: u.email })),
		rawRequest: async () => ({
			status: 200,
			ok: true,
			data: {} as never,
			rawText: '{}',
			headers: {},
		}),
	};

	return { client, workflows, webhookCalls };
}

function createFixtureSeedState(): CoreSeedState {
	return {
		prefix: 'test-core',
		seededAtIso: '2026-01-01T00:00:00.000Z',
		webhookTransform: {
			workflowId: 'wf-1',
			workflowName: 'test-core: core-webhook-transform',
			webhookPath: 'test-core-webhook-transform',
			baselineStatus: 200,
			baselineBody: { ...WEBHOOK_TRANSFORM_EXPECTED },
			executionId: 'exec-1',
		},
		codeErrorBranch: {
			workflowId: 'wf-2',
			workflowName: 'test-core: core-code-error-branch',
			webhookPath: 'test-core-code-error-branch',
			baselineStatus: 200,
			baselineBody: {
				first_default: 'boom [line 1]',
				first_1: 'boom [line 1]',
				json_error: 'boom [line 1]',
				pass_first: 'boom [line 1]',
				try_catch: 'OK',
			},
			executionId: 'exec-2',
		},
		staticDataCounter: {
			workflowId: 'wf-3',
			workflowName: 'test-core: core-static-data-counter',
			webhookPath: 'test-core-static-data-counter',
			baselineStatus: 200,
			baselineBody: { count: 41 },
			executionId: 'exec-3',
			seedValue: 40,
			baselineCount: 41,
		},
		versionSplit: {
			workflowId: 'wf-4',
			workflowName: 'test-core: core-version-split',
			webhookPath: 'test-core-version-split',
			baselineStatus: 200,
			baselineBody: { marker: VERSION_SPLIT_PUBLISHED_MARKER },
			executionId: 'exec-4',
			publishedVersionId: 'wf-4-v1',
			draftVersionId: 'wf-4-v2',
			publishedMarker: VERSION_SPLIT_PUBLISHED_MARKER,
			draftMarker: VERSION_SPLIT_DRAFT_MARKER,
		},
		durableWait: {
			workflowId: 'wf-5',
			workflowName: 'test-core: core-durable-wait',
			webhookPath: 'test-core-durable-wait',
			baselineStatus: 200,
			baselineBody: { marker: DURABLE_WAIT_FINAL_MARKER, resumed: true },
			executionId: 'exec-5',
			resumeMode: 'timeInterval',
		},
		historicalExecutions: [
			{
				executionId: 'exec-1',
				workflowId: 'wf-1',
				scenario: 'webhook-transform',
				workflowName: 'test-core: core-webhook-transform',
			},
			{
				executionId: 'exec-3',
				workflowId: 'wf-3',
				scenario: 'static-data-counter',
				workflowName: 'test-core: core-static-data-counter',
			},
		],
	};
}

describe('diffJson', () => {
	it('returns an empty array for identical nested objects and arrays', () => {
		const payload = {
			label: 'SAMPLE-42',
			units: 6,
			enabled: false,
			meta: { tags: ['a', 'b'], nested: { ok: true, empty: null } },
		};
		expect(diffJson(payload, structuredClone(payload))).toEqual([]);
		expect(formatJsonDiff([])).toBe('no differences');
	});

	it('reports exact nested missing, extra, value, and type differences', () => {
		const expected = {
			label: 'SAMPLE-42',
			units: 6,
			meta: { kept: 'yes', removed: 123 },
		};
		const actual = {
			label: 'sample-42',
			units: '6',
			meta: { kept: 'yes', added: true },
		};

		const diffs = diffJson(expected, actual);
		expect(diffs).toEqual([
			{ path: '$.label', expected: 'SAMPLE-42', actual: 'sample-42', kind: 'value' },
			{ path: '$.meta.added', expected: undefined, actual: true, kind: 'extra' },
			{ path: '$.meta.removed', expected: 123, actual: undefined, kind: 'missing' },
			{ path: '$.units', expected: 6, actual: '6', kind: 'type' },
		]);
		expect(formatJsonDiff(diffs)).toContain('$.units (type)');
	});

	it('detects null vs string/number/object as a type diff', () => {
		expect(diffJson({ error: 'boom' }, { error: null })).toEqual([
			{ path: '$.error', expected: 'boom', actual: null, kind: 'type' },
		]);
		expect(diffJson(null, { a: 1 })).toEqual([
			{ path: '$', expected: null, actual: { a: 1 }, kind: 'type' },
		]);
		expect(diffJson([1, 2], { '0': 1, '1': 2 })).toEqual([
			{ path: '$', expected: [1, 2], actual: { '0': 1, '1': 2 }, kind: 'type' },
		]);
	});

	it('diffs arrays element-by-element including missing and extra items', () => {
		const expected = {
			items: [
				{ id: 1, name: 'alpha' },
				{ id: 2, name: 'beta' },
			],
		};
		const actual = { items: [{ id: 1, name: 'ALPHA' }] };

		expect(diffJson(expected, actual)).toEqual([
			{ path: '$.items[0].name', expected: 'alpha', actual: 'ALPHA', kind: 'value' },
			{
				path: '$.items[1]',
				expected: { id: 2, name: 'beta' },
				actual: undefined,
				kind: 'missing',
			},
		]);

		const longer = diffJson([1], [1, 2]);
		expect(longer).toEqual([{ path: '$[1]', expected: undefined, actual: 2, kind: 'extra' }]);
	});

	it('respects ignoreKeys at root and nested object depths', () => {
		const expected = {
			id: 'exec-1',
			timestamp: '2026-01-01T00:00:00Z',
			data: { value: 42, timestamp: 'old', volatile: 'a' },
		};
		const actual = {
			id: 'exec-2',
			timestamp: '2026-12-31T23:59:59Z',
			data: { value: 42, timestamp: 'new' },
		};

		expect(diffJson(expected, actual, { ignoreKeys: ['id', 'timestamp', 'volatile'] })).toEqual([]);
	});
});

describe('core workflow builders', () => {
	it('buildWebhookTransformWorkflow wires Webhook -> Transform with expected expressions', () => {
		const wf = buildWebhookTransformWorkflow('slice2', 'slice2-transform');
		expect(wf.name).toBe('slice2: core-webhook-transform');
		expect(wf.nodes).toHaveLength(2);
		const setNode = wf.nodes.find((n) => n.name === 'Transform');
		expect(setNode?.type).toBe('n8n-nodes-base.set');
		const assignments = (
			(setNode?.parameters as { assignments?: { assignments?: Array<Record<string, unknown>> } })
				?.assignments?.assignments ?? []
		).map((a) => [a.name, a.value]);
		expect(assignments).toEqual([
			['label', '={{ $json.body.label.trim().toUpperCase() }}'],
			['units', '={{ $json.body.units * 2 }}'],
			['enabled', '={{ $json.body.enabled ?? true }}'],
			['tier', "={{ $json.body.tier ?? 'standard' }}"],
		]);
		expect(wf.connections.Webhook).toBeDefined();
	});

	it('buildCodeErrorBranchWorkflow routes Thrower error output (main[1]) to Pass -> Check', () => {
		const wf = buildCodeErrorBranchWorkflow('slice2', 'slice2-err');
		const thrower = wf.nodes.find((n) => n.name === 'Thrower');
		expect(thrower?.type).toBe('n8n-nodes-base.code');
		expect(thrower?.onError).toBe('continueErrorOutput');
		expect((thrower?.parameters as { jsCode?: string })?.jsCode).toContain("new Error('boom')");

		const throwerMain = (wf.connections.Thrower as { main?: unknown[][] })?.main;
		expect(throwerMain).toHaveLength(2);
		expect(throwerMain?.[0]).toEqual([]);
		expect(throwerMain?.[1]).toEqual([{ node: 'Pass', type: 'main', index: 0 }]);
	});

	it('buildStaticDataCounterWorkflow uses $getWorkflowStaticData global counter', () => {
		const wf = buildStaticDataCounterWorkflow('slice2', 'slice2-counter');
		const codeNode = wf.nodes.find((n) => n.name === 'Counter');
		expect(codeNode?.type).toBe('n8n-nodes-base.code');
		const jsCode = (codeNode?.parameters as { jsCode?: string })?.jsCode ?? '';
		expect(jsCode).toContain("$getWorkflowStaticData('global')");
		expect(jsCode).toContain('staticData.count');
	});

	it('buildVersionSplitWorkflowV1 and V2 preserve node IDs while changing only the marker', () => {
		const v1 = buildVersionSplitWorkflowV1('slice2', 'slice2-vsplit');
		const v2 = buildVersionSplitWorkflowV2('slice2', 'slice2-vsplit');
		expect(v1.nodes.map((n) => n.id)).toEqual(v2.nodes.map((n) => n.id));
		expect(v1.nodes.map((n) => n.name)).toContain('Manual');
		expect(v1.nodes.map((n) => n.name)).toContain('Webhook');

		const getMarker = (wf: WorkflowDefinition) => {
			const resultNode = wf.nodes.find((n) => n.name === 'Result');
			const list = (
				resultNode?.parameters as { assignments?: { assignments?: Array<{ value: unknown }> } }
			)?.assignments?.assignments;
			return list?.[0]?.value;
		};
		expect(getMarker(v1)).toBe(VERSION_SPLIT_PUBLISHED_MARKER);
		expect(getMarker(v2)).toBe(VERSION_SPLIT_DRAFT_MARKER);
	});

	it('buildDurableWaitWorkflow supports both timeInterval and resume-webhook modes', () => {
		const timed = buildDurableWaitWorkflow('slice2', 'slice2-wait-timed', {
			resumeMode: 'timeInterval',
			waitSeconds: 3,
		});
		const timedWait = timed.nodes.find((n) => n.name === 'Wait');
		expect(timedWait?.type).toBe('n8n-nodes-base.wait');
		expect(timedWait?.parameters).toEqual({
			resume: 'timeInterval',
			amount: 3,
			unit: 'seconds',
		});

		const hooked = buildDurableWaitWorkflow('slice2', 'slice2-wait-hook', {
			resumeMode: 'webhook',
		});
		const hookedWebhook = hooked.nodes.find((n) => n.name === 'Webhook');
		const hookedWait = hooked.nodes.find((n) => n.name === 'Wait');
		expect((hookedWebhook?.parameters as { responseMode?: string })?.responseMode).toBe(
			'onReceived',
		);
		expect((hookedWait?.parameters as { resume?: string })?.resume).toBe('webhook');
	});
});

describe('CoreUpgradeSuite', () => {
	it('seeds all 5 workflows on Image A (saving draft V2 unpublished) and passes all post-upgrade checks', async () => {
		const { client, workflows } = createStubClient();
		const suite = new CoreUpgradeSuite({ prefix: 'slice2-test' });

		const seedState = await suite.seedBaseline(client);
		expect(workflows.size).toBe(5);
		expect(seedState.staticDataCounter.baselineCount).toBe(41);
		expect(seedState.versionSplit.publishedVersionId).toBe('wf-4-v1');
		expect(seedState.versionSplit.draftVersionId).toBe('wf-4-v2');
		expect(seedState.historicalExecutions.length).toBe(5);

		// Confirm version-split was activated only once (V1) and updated once (unpublished draft V2)
		const vsplitEntry = workflows.get(seedState.versionSplit.workflowId);
		expect(vsplitEntry?.activateCalls).toBe(1);
		expect(vsplitEntry?.updateCalls).toBe(1);
		expect(vsplitEntry?.record.activeVersionId).toBe('wf-4-v1');
		expect(vsplitEntry?.record.versionId).toBe('wf-4-v2');

		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const byName = new Map(outcomes.map((o) => [o.name, o]));
		expect(byName.get('core:webhook-transform')?.passed).toBe(true);
		expect(byName.get('core:code-error-branch')?.passed).toBe(true);
		expect(byName.get('core:static-data-continuity')?.passed).toBe(true);
		expect(byName.get('core:version-split')?.passed).toBe(true);
		expect(byName.get('core:durable-wait')?.passed).toBe(true);
		expect(byName.get('core:historical-execution-readback')?.passed).toBe(true);
	});

	it('catches silent HTTP 200 semantic drift in core:webhook-transform via diffJson', async () => {
		const seedState = createFixtureSeedState();
		const { client } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.webhookTransform.webhookPath) {
					const drifted = { ...WEBHOOK_TRANSFORM_EXPECTED, enabled: true };
					return { status: 200, headers: {}, body: drifted, rawText: JSON.stringify(drifted) };
				}
				return { status: 200, headers: {}, body: {}, rawText: '{}' };
			},
			getExecution: async (id) => ({
				id,
				workflowId: id === 'exec-1' ? 'wf-1' : 'wf-3',
				finished: true,
				mode: 'webhook',
				status: 'success',
				workflowData: {
					name:
						id === 'exec-1'
							? 'test-core: core-webhook-transform'
							: 'test-core: core-static-data-counter',
					nodes: [{ id: 'n1' }],
					connections: {},
				},
			}),
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:webhook-transform');

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain('$.enabled (value)');
	});

	it('catches #44333 regression when core:code-error-branch evaluates error fields to null', async () => {
		const seedState = createFixtureSeedState();
		const { client } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.codeErrorBranch.webhookPath) {
					const regressed = {
						first_default: null,
						first_1: null,
						json_error: 'boom [line 1]',
						pass_first: null,
						try_catch: 'OK',
					};
					return { status: 200, headers: {}, body: regressed, rawText: JSON.stringify(regressed) };
				}
				return { status: 200, headers: {}, body: {}, rawText: '{}' };
			},
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:code-error-branch');

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain('#44333');
		expect(check?.detail).toContain('first_default');
		expect(check?.detail).toContain('null');
	});

	it('catches core:static-data-continuity resetting counter to 1 instead of incrementing to 42', async () => {
		const seedState = createFixtureSeedState();
		const { client, webhookCalls } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.staticDataCounter.webhookPath) {
					return { status: 200, headers: {}, body: { count: 1 }, rawText: '{"count":1}' };
				}
				return { status: 200, headers: {}, body: {}, rawText: '{}' };
			},
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:static-data-continuity');

		// Verify empty body was sent (no seed parameter!)
		const counterCall = webhookCalls.find(
			(c) => c.path === seedState.staticDataCounter.webhookPath,
		);
		expect(counterCall?.body).toEqual({});

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain('count=42');
		expect(check?.detail).toContain('reset');
	});

	it('catches core:version-split leaking unpublished draft-B to production webhook', async () => {
		const seedState = createFixtureSeedState();
		const { client } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.versionSplit.webhookPath) {
					const leaked = { marker: VERSION_SPLIT_DRAFT_MARKER };
					return { status: 200, headers: {}, body: leaked, rawText: JSON.stringify(leaked) };
				}
				return { status: 200, headers: {}, body: {}, rawText: '{}' };
			},
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:version-split');

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain(VERSION_SPLIT_DRAFT_MARKER);
		expect(check?.detail).toContain('leaked');
	});

	it('catches core:version-split activeVersionId drift even if webhook returns V1', async () => {
		const seedState = createFixtureSeedState();
		const { client } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.versionSplit.webhookPath) {
					const ok = { marker: VERSION_SPLIT_PUBLISHED_MARKER };
					return { status: 200, headers: {}, body: ok, rawText: JSON.stringify(ok) };
				}
				return { status: 200, headers: {}, body: {}, rawText: '{}' };
			},
			getWorkflow: async (id) => ({
				id,
				name: 'test-core: core-version-split',
				nodes: [{ id: 'n1' }],
				connections: {},
				active: true,
				versionId: 'wf-4-v2',
				activeVersionId: 'wf-4-v2',
			}),
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:version-split');

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain('activeVersionId drifted');
	});

	it('catches core:historical-execution-readback corruption (missing workflowData or error status)', async () => {
		const seedState = createFixtureSeedState();
		const { client } = createStubClient({
			getExecution: async (id) => {
				if (id === 'exec-1') {
					return {
						id,
						workflowId: 'wf-1',
						finished: true,
						mode: 'webhook',
						status: 'success',
						workflowData: undefined,
					};
				}
				return {
					id,
					workflowId: 'wf-3',
					finished: true,
					mode: 'webhook',
					status: 'error',
					workflowData: {
						name: 'test-core: core-static-data-counter',
						nodes: [{ id: 'n1' }],
						connections: {},
					},
				};
			},
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core' });
		const outcomes = await suite.verifyPostUpgrade(client, seedState);
		const check = outcomes.find((o) => o.name === 'core:historical-execution-readback');

		expect(check?.passed).toBe(false);
		expect(check?.detail).toContain('missing or empty workflowData');
		expect(check?.detail).toContain('expected status="success", got "error"');
	});

	it('verifies in-flight durable-wait execution survival in resumeMode=webhook', async () => {
		const seedState = createFixtureSeedState();
		seedState.durableWait.resumeMode = 'webhook';

		const { client: healthyClient } = createStubClient({
			getExecution: async (id) => ({
				id,
				workflowId: id === 'exec-5' ? 'wf-5' : id === 'exec-1' ? 'wf-1' : 'wf-3',
				finished: id !== 'exec-5',
				mode: 'webhook',
				status: id === 'exec-5' ? 'waiting' : 'success',
				workflowData: {
					name:
						id === 'exec-1'
							? 'test-core: core-webhook-transform'
							: 'test-core: core-static-data-counter',
					nodes: [{ id: 'n1' }],
					connections: {},
				},
			}),
		});

		const { client: crashedClient } = createStubClient({
			getExecution: async (id) => ({
				id,
				workflowId: 'wf-5',
				finished: true,
				mode: 'webhook',
				status: 'crashed',
			}),
		});

		const suite = new CoreUpgradeSuite({ prefix: 'test-core', durableWaitMode: 'webhook' });
		const healthy = await suite.verifyPostUpgrade(healthyClient, seedState);
		expect(healthy.find((o) => o.name === 'core:durable-wait')?.passed).toBe(true);

		const crashed = await suite.verifyPostUpgrade(crashedClient, seedState);
		const crashedWait = crashed.find((o) => o.name === 'core:durable-wait');
		expect(crashedWait?.passed).toBe(false);
		expect(crashedWait?.detail).toContain('crashed');
	});

	it('classifies A->A passing + A->B failing Layer 1 checks as UPGRADE_REGRESSION in Twin-World', async () => {
		const { client: controlClient } = createStubClient();
		const suite = new CoreUpgradeSuite({ prefix: 'twin-test' });
		const seedState = await suite.seedBaseline(controlClient);
		const controlOutcomes = await suite.verifyPostUpgrade(controlClient, seedState);

		const { client: candidateClient } = createStubClient({
			webhookHandler: (path) => {
				if (path === seedState.webhookTransform.webhookPath) {
					return {
						status: 200,
						headers: {},
						body: { ...WEBHOOK_TRANSFORM_EXPECTED },
						rawText: JSON.stringify(WEBHOOK_TRANSFORM_EXPECTED),
					};
				}
				if (path === seedState.codeErrorBranch.webhookPath) {
					const regressed = {
						first_default: null,
						first_1: null,
						json_error: null,
						pass_first: null,
						try_catch: 'OK',
					};
					return { status: 200, headers: {}, body: regressed, rawText: JSON.stringify(regressed) };
				}
				if (path === seedState.staticDataCounter.webhookPath) {
					return { status: 200, headers: {}, body: { count: 1 }, rawText: '{"count":1}' };
				}
				if (path === seedState.versionSplit.webhookPath) {
					const leaked = { marker: VERSION_SPLIT_DRAFT_MARKER };
					return { status: 200, headers: {}, body: leaked, rawText: JSON.stringify(leaked) };
				}
				if (path === seedState.durableWait.webhookPath) {
					const ok = { marker: DURABLE_WAIT_FINAL_MARKER, resumed: true };
					return { status: 200, headers: {}, body: ok, rawText: JSON.stringify(ok) };
				}
				return { status: 404, headers: {}, body: null, rawText: '' };
			},
			getExecution: async (id) => {
				const snap = seedState.historicalExecutions.find((h) => h.executionId === id);
				return {
					id,
					workflowId: snap?.workflowId ?? 'wf-unknown',
					finished: true,
					mode: 'webhook',
					status: 'success',
					workflowData: {
						name: snap?.workflowName ?? 'wf',
						nodes: [{ id: 'n1' }],
						connections: {},
					},
				};
			},
		});

		const candidateOutcomes = await suite.verifyPostUpgrade(candidateClient, seedState);
		const report = evaluateTwinWorld(
			'n8nio/n8n:2.45.0',
			'n8nio/n8n:2.46.0-rc.1',
			controlOutcomes,
			candidateOutcomes,
		);

		expect(report.overallVerdict).toBe('UPGRADE_REGRESSION');
		expect(report.regressions.map((r) => r.name)).toEqual([
			'core:code-error-branch',
			'core:static-data-continuity',
			'core:version-split',
		]);
	});
});
