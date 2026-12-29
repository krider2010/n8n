import { describe, expect, it } from 'vitest';
import type {
	ExecutionSummary,
	N8nUpgradeClient,
	WebhookResponse,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../../client/types';
import { ExtendedCoreUpgradeSuite } from '../extended-oracles';
import { PINNED_DATA_PAYLOAD, SUBWORKFLOW_EXPECTED } from '../extended-workflows';

interface FakeWorldOptions {
	subworkflowBroken?: boolean;
	errorTriggerBroken?: boolean;
	formBroken?: boolean;
	branchingBroken?: boolean;
	binaryBroken?: boolean;
	variablesUnsupported?: boolean;
	variablesBroken?: boolean;
	foldersUnsupported?: boolean;
	foldersBroken?: boolean;
	dataTablesUnsupported?: boolean;
	dataTablesBroken?: boolean;
	pinDataBroken?: boolean;
	prototypePropsBroken?: boolean;
}

function createFakeExtendedClient(opts: FakeWorldOptions = {}) {
	let idCounter = 0;
	const workflows = new Map<string, WorkflowRecord>();
	const executions = new Map<string, ExecutionSummary[]>();
	const variables = new Map<string, string>();
	const folders = new Map<string, { id: string; name: string; parentFolderId?: string }>();
	const dataTables = new Map<string, Array<Record<string, unknown>>>();

	let phase: 'baseline' | 'post-upgrade' = 'baseline';
	let errorHandlerId = '';

	const client: N8nUpgradeClient = {
		baseUrl: 'http://127.0.0.1:5678',
		cookieHeader: 'n8n-auth=fake',
		async setupOwner() {},
		async login() {
			return 'n8n-auth=fake';
		},
		withSession() {
			return client;
		},
		async getHealth() {
			return { ok: true, status: 200 };
		},
		async getSettings() {
			return {};
		},
		async createWorkflow(def: WorkflowDefinition): Promise<WorkflowRecord> {
			const id = `wf-${++idCounter}`;
			const summary: WorkflowRecord = {
				...def,
				id,
				active: false,
				versionId: `v-${id}`,
			};
			workflows.set(id, summary);
			if (def.name.includes('core-error-handler')) {
				errorHandlerId = id;
			}
			return summary;
		},
		async getWorkflow(id: string): Promise<WorkflowRecord> {
			const wf = workflows.get(id);
			if (!wf) throw new Error(`Workflow ${id} not found`);
			if (phase === 'post-upgrade' && opts.foldersBroken && wf.parentFolderId) {
				return { ...wf, parentFolderId: null };
			}
			if (phase === 'post-upgrade' && opts.pinDataBroken && wf.pinData) {
				return { ...wf, pinData: {} };
			}
			return wf;
		},
		async updateWorkflow() {
			throw new Error('unused');
		},
		async activateWorkflow(id: string): Promise<WorkflowRecord> {
			const wf = workflows.get(id);
			if (!wf) throw new Error(`Workflow ${id} not found`);
			wf.active = true;
			return wf;
		},
		async deactivateWorkflow(id: string): Promise<WorkflowRecord> {
			const wf = workflows.get(id);
			if (!wf) throw new Error(`Workflow ${id} not found`);
			wf.active = false;
			return wf;
		},
		async runWorkflowManually() {
			return { status: 200, body: {} };
		},
		async callWebhook(path: string): Promise<WebhookResponse> {
			if (path.endsWith('-subworkflow')) {
				const body =
					phase === 'post-upgrade' && opts.subworkflowBroken
						? { ...SUBWORKFLOW_EXPECTED, total: 999 }
						: SUBWORKFLOW_EXPECTED;
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}
			if (path.endsWith('-error-producer')) {
				if (!(phase === 'post-upgrade' && opts.errorTriggerBroken) && errorHandlerId) {
					const list = executions.get(errorHandlerId) ?? [];
					list.push({
						id: `exec-${list.length + 1}`,
						workflowId: errorHandlerId,
						mode: 'error',
						status: 'success',
						finished: true,
					});
					executions.set(errorHandlerId, list);
				}
				return { status: 200, headers: {}, body: { message: 'started' }, rawText: '{}' };
			}
			if (path.endsWith('-branching')) {
				const body =
					phase === 'post-upgrade' && opts.branchingBroken
						? { results: [{ id: 'a', tier: 'low' }] }
						: {
								results: [
									{ id: 'a', tier: 'high' },
									{ id: 'c', tier: 'high' },
									{ id: 'b', tier: 'low' },
								],
							};
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}
			if (path.endsWith('-binary')) {
				const body =
					phase === 'post-upgrade' && opts.binaryBroken
						? { binaryOk: true, extracted: null }
						: { binaryOk: true, extracted: { label: 'binary-payload', count: 7 } };
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}
			if (path.endsWith('-variable')) {
				const [key, val] = Array.from(variables.entries())[0] ?? ['k', 'v'];
				const body =
					phase === 'post-upgrade' && opts.variablesBroken
						? { varKey: key, varValue: '' }
						: { varKey: key, varValue: val };
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}
			if (path.endsWith('-proto-props')) {
				const body =
					phase === 'post-upgrade' && opts.prototypePropsBroken
						? { branch: 'false', dotToString: null, bracketToString: null, dotValueOf: null }
						: { branch: 'true', dotToString: 'To Do', bracketToString: 'To Do', dotValueOf: 42 };
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}
			return { status: 404, headers: {}, body: null, rawText: 'not found' };
		},
		async listExecutions(workflowId: string): Promise<ExecutionSummary[]> {
			return [...(executions.get(workflowId) ?? [])];
		},
		async getExecution() {
			throw new Error('unused');
		},
		async createCredential() {
			throw new Error('unused');
		},
		async createProject(name: string) {
			return { id: 'proj-1', name };
		},
		async inviteUsers() {
			return [];
		},
		async rawRequest<T = unknown>(
			path: string,
			options: RequestInit & { json?: unknown } = {},
		): Promise<{
			status: number;
			ok: boolean;
			data: T;
			rawText: string;
			headers: Record<string, string>;
		}> {
			const method = options.method ?? 'GET';

			if (path === '/rest/projects/personal') {
				return {
					ok: true,
					status: 200,
					headers: {},
					data: { data: { id: 'proj-personal' } } as T,
					rawText: '{}',
				};
			}

			if (path.startsWith('/form/')) {
				if (phase === 'post-upgrade' && opts.formBroken) {
					return { ok: false, status: 404, headers: {}, data: null as T, rawText: 'not found' };
				}
				return { ok: true, status: 200, headers: {}, data: { formOk: true } as T, rawText: '{}' };
			}

			if (path === '/rest/variables' && method === 'POST') {
				if (opts.variablesUnsupported) {
					return { ok: false, status: 403, headers: {}, data: null as T, rawText: 'forbidden' };
				}
				const json = options.json as { key: string; value: string };
				variables.set(json.key, json.value);
				return { ok: true, status: 200, headers: {}, data: { data: json } as T, rawText: '{}' };
			}

			if (path === '/rest/projects/proj-personal/folders' && method === 'POST') {
				if (opts.foldersUnsupported) {
					return { ok: false, status: 404, headers: {}, data: null as T, rawText: 'not found' };
				}
				const json = options.json as { name: string; parentFolderId?: string };
				const id = `folder-${folders.size + 1}`;
				folders.set(id, { id, name: json.name, parentFolderId: json.parentFolderId });
				return {
					ok: true,
					status: 200,
					headers: {},
					data: { data: { id, ...json } } as T,
					rawText: '{}',
				};
			}

			if (path.includes('/folders/') && path.endsWith('/tree')) {
				const all = Array.from(folders.values());
				return {
					ok: true,
					status: 200,
					headers: {},
					data: { data: all } as T,
					rawText: JSON.stringify(all),
				};
			}

			if (path === '/rest/projects/proj-personal/data-tables' && method === 'POST') {
				if (opts.dataTablesUnsupported) {
					return { ok: false, status: 404, headers: {}, data: null as T, rawText: 'not found' };
				}
				const id = `dt-${dataTables.size + 1}`;
				dataTables.set(id, []);
				return { ok: true, status: 200, headers: {}, data: { data: { id } } as T, rawText: '{}' };
			}

			const insertMatch = /\/data-tables\/([^/]+)\/insert$/.exec(path);
			if (insertMatch && method === 'POST') {
				const rows = (options.json as { data: Array<Record<string, unknown>> }).data;
				dataTables.set(insertMatch[1], rows);
				return { ok: true, status: 200, headers: {}, data: { data: rows } as T, rawText: '{}' };
			}

			const rowsMatch = /\/data-tables\/([^/]+)\/rows$/.exec(path);
			if (rowsMatch && method === 'GET') {
				const rows =
					phase === 'post-upgrade' && opts.dataTablesBroken
						? []
						: (dataTables.get(rowsMatch[1]) ?? []);
				return {
					ok: true,
					status: 200,
					headers: {},
					data: { data: rows } as T,
					rawText: JSON.stringify(rows),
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

describe('ExtendedCoreUpgradeSuite', () => {
	it('passes all 10 extended core checks when post-upgrade behavior is preserved', async () => {
		const fake = createFakeExtendedClient();
		const suite = new ExtendedCoreUpgradeSuite({
			prefix: 'test-ext',
			errorTriggerTimeoutMs: 500,
			pollIntervalMs: 10,
		});

		const seed = await suite.seedBaseline(fake.client);
		expect(seed.variables.supported).toBe(true);
		expect(seed.folders.supported).toBe(true);
		expect(seed.dataTables.supported).toBe(true);
		expect(seed.pinData.expectedPinData).toEqual({
			'Manual Trigger': [{ json: PINNED_DATA_PAYLOAD }],
		});

		fake.enterPostUpgrade();
		const outcomes = await suite.verifyPostUpgrade(fake.client, seed);
		expect(outcomes).toHaveLength(10);
		expect(outcomes.every((o) => o.passed)).toBe(true);
	});

	it('detects regressions across subworkflows, error triggers, forms, branching, binary, vars, folders, data tables, and pinData', async () => {
		const fake = createFakeExtendedClient({
			subworkflowBroken: true,
			errorTriggerBroken: true,
			formBroken: true,
			branchingBroken: true,
			binaryBroken: true,
			variablesBroken: true,
			foldersBroken: true,
			dataTablesBroken: true,
			pinDataBroken: true,
			prototypePropsBroken: true,
		});
		const suite = new ExtendedCoreUpgradeSuite({
			prefix: 'test-reg',
			errorTriggerTimeoutMs: 60,
			pollIntervalMs: 10,
		});

		const seed = await suite.seedBaseline(fake.client);
		fake.enterPostUpgrade();
		const outcomes = await suite.verifyPostUpgrade(fake.client, seed);

		expect(outcomes).toHaveLength(10);
		for (const o of outcomes) {
			expect(o.passed, `${o.name} should have failed`).toBe(false);
		}
	});

	it('gracefully skips optional features (variables, folders, data tables) when unsupported on baseline image', async () => {
		const fake = createFakeExtendedClient({
			variablesUnsupported: true,
			foldersUnsupported: true,
			dataTablesUnsupported: true,
		});
		const suite = new ExtendedCoreUpgradeSuite({
			prefix: 'test-skip',
			errorTriggerTimeoutMs: 200,
			pollIntervalMs: 10,
		});

		const seed = await suite.seedBaseline(fake.client);
		expect(seed.variables.supported).toBe(false);
		expect(seed.folders.supported).toBe(false);
		expect(seed.dataTables.supported).toBe(false);

		fake.enterPostUpgrade();
		const outcomes = await suite.verifyPostUpgrade(fake.client, seed);
		expect(outcomes.every((o) => o.passed)).toBe(true);
		const skipped = outcomes.filter((o) => o.detail?.startsWith('Skipped:'));
		expect(skipped.map((s) => s.name)).toEqual([
			'core:variables-runtime',
			'core:folders-continuity',
			'core:data-tables-continuity',
		]);
	});
});
