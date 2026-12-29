import { describe, expect, it } from 'vitest';

import type { N8nUpgradeClient, WorkflowDefinition, WorkflowRecord } from '../../../client/types';
import { evaluateTwinWorld } from '../../../runner/twin-world';
import {
	buildCustomTriggerExtensionFile,
	CUSTOM_TRIGGER_EXTENSION_DIR,
	CUSTOM_TRIGGER_NODE_TYPE,
	CustomTriggerStaticDataSuite,
} from '../custom-trigger';

function createFakeCustomTriggerClient(options: {
	persistWebhookStaticData: boolean;
	dropRemoteId?: boolean;
	breakWebhook?: boolean;
}): {
	client: N8nUpgradeClient;
	setMode(next: Partial<typeof options>): void;
	clone(): N8nUpgradeClient;
} {
	const state = { ...options };
	let workflow: WorkflowRecord | null = null;
	let staticData: Record<string, unknown> = {};

	const makeClient = (
		getMode: () => typeof options,
		getWf: () => WorkflowRecord | null,
		setWf: (wf: WorkflowRecord) => void,
		getStatic: () => Record<string, unknown>,
		setStatic: (sd: Record<string, unknown>) => void,
	): N8nUpgradeClient => {
		const client: N8nUpgradeClient = {
			baseUrl: 'http://n8n.test',
			cookieHeader: 'n8n-auth=fake',
			setupOwner: async () => {},
			login: async () => 'n8n-auth=fake',
			withSession: () => client,
			getHealth: async () => ({ ok: true, status: 200 }),
			getSettings: async () => ({}),
			createWorkflow: async (def: WorkflowDefinition) => {
				const rec: WorkflowRecord = {
					...def,
					id: 'wf-ctrig-1',
					active: false,
					versionId: 'v1',
					staticData: {},
				};
				setWf(rec);
				setStatic({});
				return { ...rec };
			},
			updateWorkflow: async () => {
				throw new Error('unused');
			},
			getWorkflow: async () => {
				const wf = getWf()!;
				const sd = structuredClone(getStatic());
				if (getMode().dropRemoteId) {
					const nodeKey = Object.keys(sd).find((k) => k.startsWith('node:'));
					if (nodeKey && typeof sd[nodeKey] === 'object' && sd[nodeKey] !== null) {
						delete (sd[nodeKey] as Record<string, unknown>).remoteId;
					}
				}
				return { ...wf, staticData: sd };
			},
			activateWorkflow: async () => {
				const wf = getWf()!;
				wf.active = true;
				const triggerNode = wf.nodes.find((n) => n.type === CUSTOM_TRIGGER_NODE_TYPE);
				const nodeName =
					typeof triggerNode?.name === 'string' ? triggerNode.name : 'Upgrade Webhook Static Data';
				const sd = getStatic();
				sd[`node:${nodeName}`] = { remoteId: 'remote-hook-1' };
				return { ...wf, staticData: structuredClone(sd) };
			},
			deactivateWorkflow: async () => {
				throw new Error('unused');
			},
			runWorkflowManually: async () => ({ status: 200, body: {} }),
			listExecutions: async () => [],
			getExecution: async () => {
				throw new Error('unused');
			},
			callWebhook: async (_path, init) => {
				const mode = getMode();
				if (mode.breakWebhook) {
					return {
						status: 404,
						headers: {},
						body: { message: 'not registered' },
						rawText: 'not registered',
					};
				}
				const wf = getWf()!;
				const triggerNode = wf.nodes.find((n) => n.type === CUSTOM_TRIGGER_NODE_TYPE);
				const nodeName =
					typeof triggerNode?.name === 'string' ? triggerNode.name : 'Upgrade Webhook Static Data';
				const key = `node:${nodeName}`;
				const sd = structuredClone(getStatic());
				const nodeData = (sd[key] as Record<string, unknown> | undefined) ?? {};
				if (mode.dropRemoteId) {
					delete nodeData.remoteId;
				}
				const body = (init?.body ?? {}) as { eventId?: string };
				const eventId = body.eventId ?? 'unknown';
				const nextCount = (typeof nodeData.count === 'number' ? nodeData.count : 0) + 1;
				const seenIds = Array.isArray(nodeData.seenIds) ? [...(nodeData.seenIds as string[])] : [];
				seenIds.push(eventId);
				nodeData.count = nextCount;
				nodeData.seenIds = seenIds;
				sd[key] = nodeData;

				if (mode.persistWebhookStaticData) {
					setStatic(sd);
				}

				const payload = {
					count: nextCount,
					remoteId: nodeData.remoteId ?? null,
					seenIds,
					eventId,
				};
				return {
					status: 200,
					headers: {},
					body: payload,
					rawText: JSON.stringify(payload),
				};
			},
			createCredential: async (p) => ({ id: 'cred-1', name: p.name, type: p.type }),
			createProject: async (name) => ({ id: 'proj-1', name }),
			inviteUsers: async () => [],
			rawRequest: async <T = unknown>() => ({
				status: 200,
				ok: true,
				data: {} as T,
				rawText: '{}',
				headers: {},
			}),
		};
		return client;
	};

	const rootClient = makeClient(
		() => state,
		() => workflow,
		(wf) => {
			workflow = wf;
		},
		() => staticData,
		(sd) => {
			staticData = sd;
		},
	);

	return {
		client: rootClient,
		setMode(next) {
			Object.assign(state, next);
		},
		clone() {
			let clonedWf = structuredClone(workflow);
			let clonedStatic = structuredClone(staticData);
			const clonedMode = { ...state };
			return makeClient(
				() => clonedMode,
				() => clonedWf,
				(wf) => {
					clonedWf = wf;
				},
				() => clonedStatic,
				(sd) => {
					clonedStatic = sd;
				},
			);
		},
	};
}

describe('CustomTriggerStaticDataSuite (CET-481)', () => {
	it('builds a valid N8N_CUSTOM_EXTENSIONS node file for container mounting', () => {
		const file = buildCustomTriggerExtensionFile();
		expect(file.target).toBe(`${CUSTOM_TRIGGER_EXTENSION_DIR}/UpgradeWebhookStaticData.node.js`);
		expect(file.content).toContain('class UpgradeWebhookStaticData');
		expect(file.content).toContain('module.exports = { UpgradeWebhookStaticData }');
		expect(file.content).toContain("getWorkflowStaticData('node')");
	});

	it('passes both checks when custom trigger webhook() static data persists across upgrade', async () => {
		const suite = new CustomTriggerStaticDataSuite({ prefix: 'ok' });
		const fake = createFakeCustomTriggerClient({ persistWebhookStaticData: true });

		const seed = await suite.seedBaseline(fake.client);
		expect(seed.baselineStaticDataPersisted).toBe(true);
		expect(seed.baselinePersistedCount).toBe(2);
		expect(seed.baselineRemoteId).toBe('remote-hook-1');

		const outcomes = await suite.verifyPostUpgrade(fake.client, seed);
		expect(outcomes.every((o) => o.passed)).toBe(true);
	});

	it('catches CET-481 as an UPGRADE_REGRESSION when candidate stops persisting webhook() static data', async () => {
		const suite = new CustomTriggerStaticDataSuite({ prefix: 'cet481' });
		const fake = createFakeCustomTriggerClient({ persistWebhookStaticData: true });

		// Baseline on 2.19.0 persists count=1, 2
		const seed = await suite.seedBaseline(fake.client);
		expect(seed.baselineStaticDataPersisted).toBe(true);

		// Control branch (2.19.0 -> 2.19.0) continues persisting count=3, 4
		const controlClient = fake.clone();
		const controlOutcomes = await suite.verifyPostUpgrade(controlClient, seed);

		// Candidate branch (2.19.0 -> 2.19.2) drops webhook() staticData persistence: returns 3, 3 and DB stays at 2
		fake.setMode({ persistWebhookStaticData: false });
		const candidateOutcomes = await suite.verifyPostUpgrade(fake.client, seed);

		const report = evaluateTwinWorld(
			'n8nio/n8n:2.19.0',
			'n8nio/n8n:2.19.2',
			controlOutcomes,
			candidateOutcomes,
		);
		expect(report.overallVerdict).toBe('UPGRADE_REGRESSION');
		expect(report.regressions.map((r) => r.name)).toEqual([
			'custom-trigger:webhook-static-data-persistence',
		]);
		expect(report.regressions[0]?.candidate.detail).toContain('CET-481');
	});

	it('does not false-fail clean pairs when baseline already had pre-existing CET-481 unless strict mode is set', async () => {
		const suite = new CustomTriggerStaticDataSuite({ prefix: 'preexisting' });
		const fake = createFakeCustomTriggerClient({ persistWebhookStaticData: false });

		const seed = await suite.seedBaseline(fake.client);
		expect(seed.baselineStaticDataPersisted).toBe(false);

		const outcomes = await suite.verifyPostUpgrade(fake.client, seed);
		expect(outcomes.every((o) => o.passed)).toBe(true);
		expect(outcomes[1]?.detail).toContain('pre-existing CET-481');

		const strictSuite = new CustomTriggerStaticDataSuite({
			prefix: 'strict',
			requireBaselinePersistence: true,
		});
		const strictOutcomes = await strictSuite.verifyPostUpgrade(fake.client, seed);
		expect(strictOutcomes[1]?.passed).toBe(false);
	});
});
