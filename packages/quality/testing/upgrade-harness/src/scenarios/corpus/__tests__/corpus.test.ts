import { describe, expect, it } from 'vitest';

import type {
	ExecutionDetail,
	N8nUpgradeClient,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../../client/types';
import {
	classifyWorkflowFixture,
	CorpusReplaySuite,
	CURATED_OFFLINE_CLI_FIXTURES,
	decodeFlattedIfNeeded,
	extractNormalizedExecutionOutput,
	generateGrammarCorpus,
	GRAMMAR_ARCHETYPE_KINDS,
	loadOfflineWorkflowFixtures,
	normalizeOutputValue,
} from '../index';

function createFakeCorpusClient(
	options: {
		driftWorkflowNameSubstring?: string;
		failPostUpgradeSubstring?: string;
		failBaselineSubstring?: string;
	} = {},
) {
	let wfSeq = 0;
	let execSeq = 0;
	let phase: 'baseline' | 'post-upgrade' = 'baseline';
	const workflows = new Map<string, WorkflowRecord>();
	const executions = new Map<string, ExecutionDetail>();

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
		async createWorkflow(wf: WorkflowDefinition): Promise<WorkflowRecord> {
			const id = `wf-${++wfSeq}`;
			const record: WorkflowRecord = { ...wf, id, active: false, versionId: `v-${id}` };
			workflows.set(id, record);
			return record;
		},
		async updateWorkflow() {
			throw new Error('unused');
		},
		async getWorkflow(id: string): Promise<WorkflowRecord> {
			const wf = workflows.get(id);
			if (!wf) throw new Error(`Missing workflow ${id}`);
			return wf;
		},
		async activateWorkflow(id: string) {
			const wf = workflows.get(id)!;
			wf.active = true;
			return wf;
		},
		async deactivateWorkflow(id: string) {
			const wf = workflows.get(id)!;
			wf.active = false;
			return wf;
		},
		async runWorkflowManually(wf: WorkflowRecord) {
			const execId = `exec-${++execSeq}`;
			const isBaselineFail =
				phase === 'baseline' &&
				options.failBaselineSubstring &&
				wf.name.includes(options.failBaselineSubstring);
			const isPostFail =
				phase === 'post-upgrade' &&
				options.failPostUpgradeSubstring &&
				wf.name.includes(options.failPostUpgradeSubstring);
			const isDrift =
				phase === 'post-upgrade' &&
				options.driftWorkflowNameSubstring &&
				wf.name.includes(options.driftWorkflowNameSubstring);

			const status = isBaselineFail || isPostFail ? 'error' : 'success';
			const resultValue = isDrift ? 'DRIFTED_VALUE' : `ok-${wf.nodes.length}`;
			executions.set(execId, {
				id: execId,
				workflowId: wf.id,
				finished: true,
				mode: 'manual',
				status,
				data: {
					resultData: {
						...(status === 'error' ? { error: { message: 'simulated node failure' } } : {}),
						runData: {
							'Final Node': [
								{
									data: {
										main: [
											[
												{
													json: {
														result: resultValue,
														timestamp: new Date().toISOString(),
														executionId: execId,
													},
												},
											],
										],
									},
								},
							],
						},
					},
				},
			});
			return { executionId: execId, status: 200, body: { executionId: execId } };
		},
		async listExecutions() {
			return [];
		},
		async getExecution(id: string) {
			const detail = executions.get(id);
			if (!detail) throw new Error(`Missing execution ${id}`);
			return detail;
		},
		async callWebhook() {
			return { status: 404, headers: {}, body: null, rawText: '' };
		},
		async createCredential() {
			throw new Error('unused');
		},
		async createProject(name: string) {
			return { id: 'p1', name };
		},
		async inviteUsers() {
			return [];
		},
		async rawRequest<T = unknown>() {
			return { status: 200, ok: true, data: {} as T, rawText: '{}', headers: {} };
		},
	};

	return {
		client,
		enterPostUpgrade() {
			phase = 'post-upgrade';
		},
	};
}

describe('Layer 1B/1C Broader Node & Expression Corpus', () => {
	describe('offline CLI fixture loader & classifier', () => {
		it('loads all 11 curated offline CLI fixtures from the Playwright workflow corpus', () => {
			const loaded = loadOfflineWorkflowFixtures({
				files: CURATED_OFFLINE_CLI_FIXTURES,
				prefix: 'test-cli',
			});

			expect(loaded).toHaveLength(CURATED_OFFLINE_CLI_FIXTURES.length);
			const allNodeTypes = new Set(loaded.flatMap((e) => e.nodeTypes));
			expect(allNodeTypes.has('n8n-nodes-base.merge')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.if')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.crypto')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.xml')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.dateTime')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.sort')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.renameKeys')).toBe(true);
			expect(allNodeTypes.has('n8n-nodes-base.spreadsheetFile')).toBe(true);
		});

		it('rejects fixtures requiring external credentials or network/host nodes', () => {
			const withCreds = classifyWorkflowFixture({
				name: 'Slack',
				nodes: [{ type: 'n8n-nodes-base.slack', credentials: { slackApi: { id: '1' } } }],
			});
			expect(withCreds.offlineSafe).toBe(false);
			expect(withCreds.hasCredentials).toBe(true);

			const withHttp = classifyWorkflowFixture({
				name: 'HTTP',
				nodes: [{ type: 'n8n-nodes-base.httpRequest' }],
			});
			expect(withHttp.offlineSafe).toBe(false);
		});
	});

	describe('deterministic grammar workflow generator', () => {
		it('produces byte-identical corpora for the same seed and covers all 8 structural archetypes', () => {
			const runA = generateGrammarCorpus({ seed: 4242, count: 12, prefix: 'g' });
			const runB = generateGrammarCorpus({ seed: 4242, count: 12, prefix: 'g' });
			const runC = generateGrammarCorpus({ seed: 9999, count: 12, prefix: 'g' });

			expect(runA).toHaveLength(12);
			expect(runA).toEqual(runB);
			expect(runA).not.toEqual(runC);

			for (const kind of GRAMMAR_ARCHETYPE_KINDS) {
				expect(runA.some((entry) => entry.id.endsWith(`:${kind}`))).toBe(true);
			}

			const nodeTypes = new Set(runA.flatMap((e) => e.nodeTypes));
			expect(nodeTypes.has('n8n-nodes-base.switch')).toBe(true);
			expect(nodeTypes.has('n8n-nodes-base.splitInBatches')).toBe(true);
			expect(nodeTypes.has('n8n-nodes-base.filter')).toBe(true);
			expect(nodeTypes.has('n8n-nodes-base.limit')).toBe(true);
			expect(nodeTypes.has('n8n-nodes-base.removeDuplicates')).toBe(true);
			expect(nodeTypes.has('n8n-nodes-base.summarize')).toBe(true);
		});
	});

	describe('execution output decoding & normalization', () => {
		it('decodes flatted execution.data payloads and strips volatile timestamps/IDs', () => {
			// Flatted encoding of { resultData: { runData: { Set: [{ data: { main: [[{ json: { ok: true, at: '2026-12-29T10:00:00.000Z', executionId: '99' } }]] } }] } } }
			const flatted = JSON.stringify([
				{ resultData: '1' },
				{ runData: '2' },
				{ Set: '3' },
				['4'],
				{ data: '5' },
				{ main: '6' },
				['7'],
				['8'],
				{ json: '9' },
				{ ok: true, at: '2026-12-29T10:00:00.000Z', executionId: '99' },
			]);

			const decoded = decodeFlattedIfNeeded(flatted);
			expect(decoded).toHaveProperty('resultData');

			const snapshot = extractNormalizedExecutionOutput({
				id: 'e1',
				workflowId: 'w1',
				finished: true,
				mode: 'manual',
				status: 'success',
				data: flatted,
			});

			expect(snapshot.nodes.Set).toEqual([[[{ json: { at: '<ISO_DATE>', ok: true } }]]]);
			expect(normalizeOutputValue({ b: 2, a: -0, timestamp: 'x' })).toEqual({ a: 0, b: 2 });
		});
	});

	describe('CorpusReplaySuite', () => {
		it('passes all corpus checks when post-upgrade outputs match baseline (ignoring volatile fields)', async () => {
			const fake = createFakeCorpusClient();
			const suite = new CorpusReplaySuite({
				prefix: 'replay-ok',
				includeCliFixtures: true,
				cliFixtureFiles: ['95.json', '101.json'],
				includeGrammar: true,
				grammarCount: 4,
				grammarSeed: 777,
			});

			const seed = await suite.seedBaseline(fake.client);
			expect(seed.items).toHaveLength(6);
			expect(seed.items.every((i) => i.baselineSupported)).toBe(true);

			fake.enterPostUpgrade();
			const outcomes = await suite.verifyPostUpgrade(fake.client, seed);
			expect(outcomes).toHaveLength(6);
			expect(outcomes.every((o) => o.passed)).toBe(true);
		});

		it('flags output drift and status regressions while gracefully skipping baseline-unsupported fixtures', async () => {
			const fake = createFakeCorpusClient({
				failBaselineSubstring: '95',
				driftWorkflowNameSubstring: 'if-diamond',
				failPostUpgradeSubstring: 'switch-fanout',
			});
			const suite = new CorpusReplaySuite({
				prefix: 'replay-reg',
				includeCliFixtures: true,
				cliFixtureFiles: ['95.json', '101.json'],
				includeGrammar: true,
				grammarCount: 4,
				grammarSeed: 777,
			});

			const seed = await suite.seedBaseline(fake.client);
			const skippedItem = seed.items.find((i) => i.id.includes('95.json'));
			expect(skippedItem?.baselineSupported).toBe(false);

			fake.enterPostUpgrade();
			const outcomes = await suite.verifyPostUpgrade(fake.client, seed);

			const byId = new Map(outcomes.map((o) => [o.name, o]));
			expect(byId.get('corpus:cli-fixture:95.json')?.passed).toBe(true);
			expect(byId.get('corpus:cli-fixture:95.json')?.detail).toContain('Skipped:');
			expect(byId.get('corpus:cli-fixture:101.json')?.passed).toBe(true);
			expect(byId.get('corpus:grammar:777:1:if-diamond')?.passed).toBe(false);
			expect(byId.get('corpus:grammar:777:1:if-diamond')?.detail).toContain('Output drifted');
			expect(byId.get('corpus:grammar:777:2:switch-fanout')?.passed).toBe(false);
			expect(byId.get('corpus:grammar:777:2:switch-fanout')?.detail).toContain('status changed');
		});
	});
});
