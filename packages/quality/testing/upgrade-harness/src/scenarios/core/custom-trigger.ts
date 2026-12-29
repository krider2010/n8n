import type { FileToMount } from 'n8n-containers';

import type { N8nUpgradeClient, WorkflowDefinition } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';

export const CUSTOM_TRIGGER_EXTENSION_DIR = '/tmp/n8n-upgrade-custom-nodes';
export const CUSTOM_TRIGGER_NODE_TYPE = 'CUSTOM.upgradeWebhookStaticData';
const CUSTOM_TRIGGER_NODE_NAME = 'Upgrade Webhook Static Data';

/**
 * Minimal custom webhook trigger node loaded via `N8N_CUSTOM_EXTENSIONS` to test:
 * 1. Custom extension discovery & webhook registration across minor upgrades.
 * 2. Lifecycle hooks (`webhookMethods.default.create` persists `remoteId` in node static data).
 * 3. Node static data writes inside `webhook()` persisting across sequential deliveries (CET-481).
 *
 * Notice that `webhookMethods.create` populates `remoteId` on activation so the workflow's
 * static data store is already non-empty before the first delivery, matching real third-party
 * triggers (e.g. GitHub/Stripe/community triggers) and reproducing CET-481 faithfully.
 */
const CUSTOM_TRIGGER_NODE_SOURCE = `'use strict';

class UpgradeWebhookStaticData {
	constructor() {
		this.description = {
			displayName: 'Upgrade Webhook Static Data',
			name: 'upgradeWebhookStaticData',
			group: ['trigger'],
			version: 1,
			description: 'Counts deliveries and records event IDs in node static data inside webhook()',
			defaults: { name: 'Upgrade Webhook Static Data' },
			inputs: [],
			outputs: ['main'],
			webhooks: [
				{
					name: 'default',
					httpMethod: 'POST',
					responseMode: 'lastNode',
					path: 'repro',
				},
			],
			properties: [],
		};
		this.webhookMethods = {
			default: {
				async checkExists() {
					return this.getWorkflowStaticData('node').remoteId !== undefined;
				},
				async create() {
					this.getWorkflowStaticData('node').remoteId = 'remote-hook-1';
					return true;
				},
				async delete() {
					delete this.getWorkflowStaticData('node').remoteId;
					return true;
				},
			},
		};
	}

	async webhook() {
		const data = this.getWorkflowStaticData('node');
		const body = this.getBodyData() || {};
		const eventId = typeof body.eventId === 'string' ? body.eventId : 'unknown';
		data.count = (typeof data.count === 'number' ? data.count : 0) + 1;
		if (!Array.isArray(data.seenIds)) {
			data.seenIds = [];
		}
		data.seenIds.push(eventId);
		return {
			workflowData: [
				this.helpers.returnJsonArray({
					count: data.count,
					remoteId: data.remoteId ?? null,
					seenIds: [...data.seenIds],
					eventId,
				}),
			],
		};
	}
}

module.exports = { UpgradeWebhookStaticData };
`;

export function buildCustomTriggerExtensionFile(
	dir: string = CUSTOM_TRIGGER_EXTENSION_DIR,
): FileToMount {
	return {
		target: `${dir}/UpgradeWebhookStaticData.node.js`,
		content: CUSTOM_TRIGGER_NODE_SOURCE,
	};
}

export function buildCustomWebhookTriggerWorkflow(prefix: string): {
	workflow: WorkflowDefinition;
	webhookPath: string;
	nodeName: string;
} {
	const webhookId = `${prefix}-cet481-hook`;
	return {
		webhookPath: `${webhookId}/repro`,
		nodeName: CUSTOM_TRIGGER_NODE_NAME,
		workflow: {
			name: `[${prefix}] Custom Webhook Trigger Static Data (CET-481)`,
			nodes: [
				{
					id: 'custom-trigger-node',
					name: CUSTOM_TRIGGER_NODE_NAME,
					type: CUSTOM_TRIGGER_NODE_TYPE,
					typeVersion: 1,
					position: [200, 300],
					webhookId,
					parameters: {},
				},
				{
					id: 'pass-through-node',
					name: 'Echo Payload',
					type: 'n8n-nodes-base.noOp',
					typeVersion: 1,
					position: [440, 300],
					parameters: {},
				},
			],
			connections: {
				[CUSTOM_TRIGGER_NODE_NAME]: {
					main: [[{ node: 'Echo Payload', type: 'main', index: 0 }]],
				},
			},
			settings: { executionOrder: 'v1' },
		},
	};
}

export interface CustomTriggerSeedState {
	workflowId: string;
	webhookPath: string;
	nodeName: string;
	baselineRemoteId: string | null;
	baselineDeliveries: Array<{ status: number; count: number | null; seenIds: string[] }>;
	baselinePersistedCount: number | null;
	baselineStaticDataPersisted: boolean;
}

export interface CustomTriggerSuiteOptions {
	prefix?: string;
	/**
	 * When true, fails verification even when the baseline image itself lacked webhook()
	 * static data persistence (useful for absolute regression assertions rather than differential checks).
	 */
	requireBaselinePersistence?: boolean;
}

function readNodeStaticData(
	staticData: Record<string, unknown> | null | undefined,
	nodeName: string,
): Record<string, unknown> | null {
	if (!staticData || typeof staticData !== 'object') return null;
	const exactKey = `node:${nodeName}`;
	const exact = staticData[exactKey];
	if (exact && typeof exact === 'object') {
		return exact as Record<string, unknown>;
	}
	for (const [key, value] of Object.entries(staticData)) {
		if (key.startsWith('node:') && value && typeof value === 'object') {
			return value as Record<string, unknown>;
		}
	}
	return null;
}

function parseDeliveryBody(body: unknown): {
	count: number | null;
	remoteId: string | null;
	seenIds: string[];
} {
	const item = Array.isArray(body) ? (body[0] as Record<string, unknown> | undefined) : body;
	if (!item || typeof item !== 'object') {
		return { count: null, remoteId: null, seenIds: [] };
	}
	const rec = item as Record<string, unknown>;
	const count = typeof rec.count === 'number' ? rec.count : null;
	const remoteId = typeof rec.remoteId === 'string' ? rec.remoteId : null;
	const seenIds = Array.isArray(rec.seenIds)
		? rec.seenIds.filter((v): v is string => typeof v === 'string')
		: [];
	return { count, remoteId, seenIds };
}

/**
 * Custom webhook trigger & node static data persistence oracle (CET-481).
 *
 * Proves two things across minor releases:
 * 1. A custom `N8N_CUSTOM_EXTENSIONS` webhook trigger stays loaded, active, and keeps its
 *    `webhookMethods.create()` static data (`remoteId`) intact after upgrade.
 * 2. Sequential deliveries to the custom trigger's `webhook()` method persist mutations to
 *    `this.getWorkflowStaticData('node')` across deliveries and across upgrades.
 */
export class CustomTriggerStaticDataSuite {
	private readonly prefix: string;
	private readonly requireBaselinePersistence: boolean;

	constructor(options: CustomTriggerSuiteOptions = {}) {
		this.prefix = options.prefix ?? `ctrig-${Date.now().toString(36)}`;
		this.requireBaselinePersistence = options.requireBaselinePersistence ?? false;
	}

	async seedBaseline(client: N8nUpgradeClient): Promise<CustomTriggerSeedState> {
		const { workflow, webhookPath, nodeName } = buildCustomWebhookTriggerWorkflow(this.prefix);
		const created = await client.createWorkflow(workflow);
		await client.activateWorkflow(created.id, created.versionId);

		const d1 = await client.callWebhook(webhookPath, {
			method: 'POST',
			body: { eventId: 'baseline-1' },
		});
		const d2 = await client.callWebhook(webhookPath, {
			method: 'POST',
			body: { eventId: 'baseline-2' },
		});

		const p1 = parseDeliveryBody(d1.body);
		const p2 = parseDeliveryBody(d2.body);

		const afterWf = await client.getWorkflow(created.id);
		const nodeStatic = readNodeStaticData(afterWf.staticData, nodeName);
		const persistedRemoteId =
			typeof nodeStatic?.remoteId === 'string' ? nodeStatic.remoteId : p2.remoteId;
		const persistedCount = typeof nodeStatic?.count === 'number' ? nodeStatic.count : null;

		const baselineStaticDataPersisted =
			d1.status >= 200 &&
			d1.status < 300 &&
			d2.status >= 200 &&
			d2.status < 300 &&
			p1.count === 1 &&
			p2.count === 2 &&
			persistedCount === 2;

		return {
			workflowId: created.id,
			webhookPath,
			nodeName,
			baselineRemoteId: persistedRemoteId,
			baselineDeliveries: [
				{ status: d1.status, count: p1.count, seenIds: p1.seenIds },
				{ status: d2.status, count: p2.count, seenIds: p2.seenIds },
			],
			baselinePersistedCount: persistedCount,
			baselineStaticDataPersisted,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: CustomTriggerSeedState,
	): Promise<CheckOutcome[]> {
		const outcomes: CheckOutcome[] = [];

		// 1. Verify custom extension loaded, workflow stayed active, remoteId survived, and webhook responds.
		let preWf;
		try {
			preWf = await client.getWorkflow(seed.workflowId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			outcomes.push({
				name: 'custom-trigger:extension-loaded-and-registered',
				passed: false,
				detail: `Failed to read custom trigger workflow after upgrade: ${message}`,
			});
			outcomes.push({
				name: 'custom-trigger:webhook-static-data-persistence',
				passed: false,
				detail: `Skipped because workflow read failed: ${message}`,
			});
			return outcomes;
		}

		const preNodeStatic = readNodeStaticData(preWf.staticData, seed.nodeName);
		const preRemoteId = typeof preNodeStatic?.remoteId === 'string' ? preNodeStatic.remoteId : null;

		const post1 = await client.callWebhook(seed.webhookPath, {
			method: 'POST',
			body: { eventId: 'post-1' },
		});
		const post2 = await client.callWebhook(seed.webhookPath, {
			method: 'POST',
			body: { eventId: 'post-2' },
		});

		const r1 = parseDeliveryBody(post1.body);
		const r2 = parseDeliveryBody(post2.body);
		const postWf = await client.getWorkflow(seed.workflowId);
		const postNodeStatic = readNodeStaticData(postWf.staticData, seed.nodeName);
		const postPersistedCount =
			typeof postNodeStatic?.count === 'number' ? postNodeStatic.count : null;
		const postPersistedSeen = Array.isArray(postNodeStatic?.seenIds)
			? postNodeStatic.seenIds.filter((v): v is string => typeof v === 'string')
			: [];
		const postRemoteId =
			typeof postNodeStatic?.remoteId === 'string' ? postNodeStatic.remoteId : r2.remoteId;

		const webhookOk =
			post1.status >= 200 && post1.status < 300 && post2.status >= 200 && post2.status < 300;
		const remoteIdIntact = seed.baselineRemoteId === null || postRemoteId === seed.baselineRemoteId;

		outcomes.push({
			name: 'custom-trigger:extension-loaded-and-registered',
			passed: preWf.active && webhookOk && remoteIdIntact,
			detail:
				preWf.active && webhookOk && remoteIdIntact
					? `Custom trigger stayed active, remoteId=${postRemoteId} survived upgrade, and POST deliveries succeeded (${post1.status}/${post2.status})`
					: `active=${preWf.active}, statuses=${post1.status}/${post2.status}, preRemoteId=${preRemoteId}, postRemoteId=${postRemoteId} (baseline=${seed.baselineRemoteId})`,
			observed: {
				active: preWf.active,
				statuses: [post1.status, post2.status],
				preRemoteId,
				postRemoteId,
			},
		});

		// 2. Verify node static data written inside webhook() persists across sequential deliveries (CET-481).
		const baselineCount = seed.baselinePersistedCount ?? 0;
		const expected1 = baselineCount + 1;
		const expected2 = baselineCount + 2;
		const persistedAcrossDeliveries =
			webhookOk &&
			r1.count === expected1 &&
			r2.count === expected2 &&
			postPersistedCount === expected2 &&
			postPersistedSeen.includes('post-1') &&
			postPersistedSeen.includes('post-2');

		if (seed.baselineStaticDataPersisted || this.requireBaselinePersistence) {
			outcomes.push({
				name: 'custom-trigger:webhook-static-data-persistence',
				passed: persistedAcrossDeliveries,
				detail: persistedAcrossDeliveries
					? `Node static data persisted across upgrade and deliveries (count ${baselineCount} -> ${r1.count} -> ${r2.count}, persisted=${postPersistedCount})`
					: `CET-481 regression: webhook() static data did not persist across deliveries (baseline=${baselineCount}, expected=${expected1}/${expected2}, got=${r1.count}/${r2.count}, persistedCount=${postPersistedCount}, persistedSeen=${JSON.stringify(postPersistedSeen)})`,
				observed: {
					baselineCount,
					postCounts: [r1.count, r2.count],
					postPersistedCount,
					postPersistedSeen,
				},
			});
		} else if (persistedAcrossDeliveries) {
			outcomes.push({
				name: 'custom-trigger:webhook-static-data-persistence',
				passed: true,
				detail: `Candidate improved over baseline: webhook() node static data now persists (count -> ${r1.count} -> ${r2.count}, persisted=${postPersistedCount})`,
				observed: {
					baselinePersisted: false,
					postCounts: [r1.count, r2.count],
					postPersistedCount,
				},
			});
		} else {
			outcomes.push({
				name: 'custom-trigger:webhook-static-data-persistence',
				passed: webhookOk && remoteIdIntact,
				detail:
					webhookOk && remoteIdIntact
						? `Baseline image did not persist webhook() static data (pre-existing CET-481: baseline counts=${seed.baselineDeliveries.map((d) => d.count).join(',')}, post counts=${r1.count},${r2.count}); remoteId and delivery continuity preserved`
						: `Custom trigger delivery or remoteId regressed on top of pre-existing CET-481 (statuses=${post1.status}/${post2.status}, remoteId=${postRemoteId})`,
				observed: {
					baselinePersisted: false,
					baselineCounts: seed.baselineDeliveries.map((d) => d.count),
					postCounts: [r1.count, r2.count],
					postPersistedCount,
				},
			});
		}

		return outcomes;
	}
}
