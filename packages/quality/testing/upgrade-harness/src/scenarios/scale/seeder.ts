import type { N8nUpgradeClient, WorkflowDefinition, WorkflowRecord } from '../../client/types';
import { buildScaleArchetypeWorkflow, pickScaleArchetype, type ScaleArchetype } from './archetypes';

export interface ScaleSeedProfile {
	workflowCount: number;
	activeWorkflowCount: number;
	executionsPerWorkflow: number;
	tagCount: number;
	/** Bounded worker-pool concurrency to avoid overwhelming local Docker (default: 4). */
	concurrency?: number;
	/** Optional prefix for all seeded tags, workflows, and webhook paths. */
	prefix?: string;
	/**
	 * When true, distribute workflows across realistic archetypes (webhook branching,
	 * webhook+code, cron schedules, form triggers, manual+pinData) instead of only
	 * linear Set chains. Enabled by default on all `SCALE_PROFILES` presets.
	 */
	useArchetypes?: boolean;
	/**
	 * When true (with `useArchetypes`), send a subset of failing payloads to
	 * `webhook-code` workflows so Postgres contains mixed success & error history.
	 */
	includeErrorExecutions?: boolean;
}

export type ScaleSeedProfileName = 'small' | 'medium' | 'lived-in';

export const SCALE_PROFILES: Record<ScaleSeedProfileName, ScaleSeedProfile> = {
	small: {
		workflowCount: 10,
		activeWorkflowCount: 5,
		executionsPerWorkflow: 2,
		tagCount: 5,
		concurrency: 4,
		useArchetypes: true,
		includeErrorExecutions: true,
	},
	medium: {
		workflowCount: 50,
		activeWorkflowCount: 18,
		executionsPerWorkflow: 4,
		tagCount: 15,
		concurrency: 6,
		useArchetypes: true,
		includeErrorExecutions: true,
	},
	'lived-in': {
		workflowCount: 150,
		activeWorkflowCount: 45,
		executionsPerWorkflow: 6,
		tagCount: 30,
		concurrency: 8,
		useArchetypes: true,
		includeErrorExecutions: true,
	},
};

export interface SeededTagRecord {
	id: string;
	name: string;
}

export interface ScaleSeedReport {
	prefix: string;
	profile: ScaleSeedProfile;
	startedAtIso: string;
	finishedAtIso: string;
	durationMs: number;
	tagsCreated: SeededTagRecord[];
	workflowsCreated: number;
	activeWorkflows: number;
	activeWebhookPaths: string[];
	activeScheduleWorkflowIds: string[];
	activeFormPaths: string[];
	archetypeCounts: Record<string, number>;
	workflowIds: string[];
	executionsTriggered: number;
	executionsSucceeded: number;
	executionsFailed: number;
	maxObservedConcurrency: number;
}

export interface BoundedPoolResult<R> {
	results: R[];
	maxObservedConcurrency: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapData(payload: unknown): unknown {
	if (isRecord(payload) && 'data' in payload) {
		return payload.data;
	}
	return payload;
}

/**
 * Executes `worker` over `items` with at most `concurrency` promises in flight simultaneously.
 * Preserves input ordering in `results` and records the peak observed concurrency.
 */
export async function runBoundedPool<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<BoundedPoolResult<R>> {
	if (items.length === 0) {
		return { results: [], maxObservedConcurrency: 0 };
	}

	const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	let inFlight = 0;
	let maxObservedConcurrency = 0;

	async function runWorker(): Promise<void> {
		while (true) {
			const current = nextIndex;
			if (current >= items.length) {
				return;
			}
			nextIndex += 1;

			inFlight += 1;
			if (inFlight > maxObservedConcurrency) {
				maxObservedConcurrency = inFlight;
			}

			try {
				results[current] = await worker(items[current], current);
			} finally {
				inFlight -= 1;
			}
		}
	}

	const workers: Array<Promise<void>> = [];
	for (let i = 0; i < limit; i++) {
		workers.push(runWorker());
	}
	await Promise.all(workers);

	return { results, maxObservedConcurrency };
}

/**
 * Builds realistic seed workflows with varied node depths (2 to 5 nodes) and expressions
 * so Postgres workflow/execution tables contain non-trivial JSON graphs during migrations.
 */
export function buildVariedSeedWorkflow(
	prefix: string,
	index: number,
	options: { webhookPath?: string } = {},
): WorkflowDefinition {
	const isWebhook = Boolean(options.webhookPath);
	const stageCount = 1 + (index % 4); // 1..4 transformation stages -> 2..5 total nodes
	const nodes: Array<Record<string, unknown>> = [];
	const connections: Record<string, unknown> = {};

	const triggerName = isWebhook ? 'Scale Webhook Trigger' : 'Manual Trigger';
	if (isWebhook && options.webhookPath) {
		nodes.push({
			id: `scale-trigger-${index}`,
			name: triggerName,
			type: 'n8n-nodes-base.webhook',
			typeVersion: 2,
			webhookId: `scale-wh-${prefix}-${index}`,
			position: [0, 0],
			parameters: {
				httpMethod: 'POST',
				path: options.webhookPath,
				responseMode: 'lastNode',
				responseData: 'firstEntryJson',
				options: {},
			},
		});
	} else {
		nodes.push({
			id: `scale-trigger-${index}`,
			name: triggerName,
			type: 'n8n-nodes-base.manualTrigger',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		});
	}

	let previousNodeName = triggerName;
	for (let stage = 0; stage < stageCount; stage++) {
		const nodeName = `Transform Stage ${stage + 1}`;
		const exprValue =
			stage === 0
				? isWebhook
					? `={{ ($json.body?.seedIndex ?? ${index}) + ${stage + 1} }}`
					: `={{ ${index} * 2 + ${stage + 1} }}`
				: `={{ ($json.computed ?? ${index}) + ${stage + 1} }}`;

		nodes.push({
			id: `scale-set-${index}-${stage}`,
			name: nodeName,
			type: 'n8n-nodes-base.set',
			typeVersion: 3.4,
			position: [(stage + 1) * 240, 0],
			parameters: {
				mode: 'manual',
				assignments: {
					assignments: [
						{
							id: `field-computed-${stage}`,
							name: 'computed',
							type: 'number',
							value: exprValue,
						},
						{
							id: `field-tag-${stage}`,
							name: 'stageTag',
							type: 'string',
							value: `${prefix}-wf-${index}-s${stage + 1}`,
						},
						{
							id: `field-ts-${stage}`,
							name: 'stampedAt',
							type: 'string',
							value: '={{ $now.toISO() }}',
						},
					],
				},
				options: {},
			},
		});

		connections[previousNodeName] = {
			main: [[{ node: nodeName, type: 'main', index: 0 }]],
		};
		previousNodeName = nodeName;
	}

	return {
		name: `${prefix}: scale-wf-${String(index + 1).padStart(3, '0')}`,
		nodes,
		connections,
		settings: { executionOrder: 'v1' },
	};
}

interface SeededWorkflowEntry {
	record: WorkflowRecord;
	archetype: ScaleArchetype | 'varied-linear';
	webhookPath?: string;
	formPath?: string;
	isSchedule?: boolean;
}

/**
 * Seeds a lived-in baseline instance using bounded concurrency:
 * 1. Creates `tagCount` tags via `/rest/tags`.
 * 2. Creates `workflowCount` workflows with varied node counts & expressions, activating
 *    the first `activeWorkflowCount` workflows with production webhooks.
 * 3. Triggers `executionsPerWorkflow` executions across the seeded workflows so Postgres
 *    migrations run against non-trivial table sizes rather than an empty schema.
 */
export async function seedLivedInInstance(
	client: N8nUpgradeClient,
	profile: ScaleSeedProfile,
): Promise<ScaleSeedReport> {
	const startedAtMs = Date.now();
	const startedAtIso = new Date(startedAtMs).toISOString();
	const prefix = profile.prefix ?? `scale-${startedAtMs}`;
	const concurrency = Math.max(1, Math.floor(profile.concurrency ?? 4));
	const workflowCount = Math.max(0, Math.floor(profile.workflowCount));
	const activeWorkflowCount = Math.max(
		0,
		Math.min(workflowCount, Math.floor(profile.activeWorkflowCount)),
	);
	const executionsPerWorkflow = Math.max(0, Math.floor(profile.executionsPerWorkflow));
	const tagCount = Math.max(0, Math.floor(profile.tagCount));

	let maxObservedConcurrency = 0;

	// 1. Seed tags
	const tagIndices = Array.from({ length: tagCount }, (_, idx) => idx);
	const tagPool = await runBoundedPool(tagIndices, concurrency, async (idx) => {
		const name = `${prefix}-tag-${String(idx + 1).padStart(2, '0')}`;
		const res = await client.rawRequest('/rest/tags', {
			method: 'POST',
			json: { name },
		});
		if (!res.ok) {
			return null;
		}
		const unwrapped = unwrapData(res.data);
		const id =
			isRecord(unwrapped) && typeof unwrapped.id === 'string' && unwrapped.id.length > 0
				? unwrapped.id
				: `tag-${idx + 1}`;
		return { id, name } satisfies SeededTagRecord;
	});
	maxObservedConcurrency = Math.max(maxObservedConcurrency, tagPool.maxObservedConcurrency);
	const tagsCreated = tagPool.results.filter((tag): tag is SeededTagRecord => tag !== null);

	// 2. Seed workflows (first `activeWorkflowCount` are activated)
	const useArchetypes = Boolean(profile.useArchetypes);
	const includeErrorExecutions = Boolean(profile.includeErrorExecutions);
	const workflowIndices = Array.from({ length: workflowCount }, (_, idx) => idx);
	const workflowPool = await runBoundedPool(
		workflowIndices,
		concurrency,
		async (idx): Promise<SeededWorkflowEntry> => {
			const isActive = idx < activeWorkflowCount;
			let definition: WorkflowDefinition;
			let archetype: ScaleArchetype | 'varied-linear' = 'varied-linear';
			let webhookPath: string | undefined;
			let formPath: string | undefined;
			let isSchedule = false;

			if (useArchetypes) {
				archetype = pickScaleArchetype(idx, isActive);
				const built = buildScaleArchetypeWorkflow(prefix, idx, archetype);
				definition = built.definition;
				webhookPath = built.webhookPath;
				formPath = built.formPath;
				isSchedule = built.isSchedule;
			} else {
				webhookPath = isActive ? `${prefix}/scale-wh-${idx}` : undefined;
				definition = buildVariedSeedWorkflow(prefix, idx, { webhookPath });
			}

			let record = await client.createWorkflow(definition);

			// Associate a deterministic tag when tags were created successfully.
			if (tagsCreated.length > 0) {
				const tag = tagsCreated[idx % tagsCreated.length];
				if (tag) {
					await client.rawRequest(`/rest/workflows/${encodeURIComponent(record.id)}`, {
						method: 'PATCH',
						json: {
							name: record.name,
							nodes: record.nodes,
							connections: record.connections,
							settings: record.settings ?? { executionOrder: 'v1' },
							versionId: record.versionId,
							tags: [tag.id],
						},
					});
				}
			}

			if (isActive) {
				record = await client.activateWorkflow(record.id, record.versionId);
			}

			return { record, archetype, webhookPath, formPath, isSchedule };
		},
	);
	maxObservedConcurrency = Math.max(maxObservedConcurrency, workflowPool.maxObservedConcurrency);

	const seededWorkflows = workflowPool.results;
	const activeWebhookPaths = seededWorkflows
		.map((entry) => entry.webhookPath)
		.filter((path): path is string => typeof path === 'string');
	const activeScheduleWorkflowIds = seededWorkflows
		.filter((entry) => entry.isSchedule)
		.map((entry) => entry.record.id);
	const activeFormPaths = seededWorkflows
		.map((entry) => entry.formPath)
		.filter((path): path is string => typeof path === 'string');
	const archetypeCounts: Record<string, number> = {};
	for (const entry of seededWorkflows) {
		archetypeCounts[entry.archetype] = (archetypeCounts[entry.archetype] ?? 0) + 1;
	}

	// 3. Seed execution history across workflows
	interface ExecutionJob {
		entry: SeededWorkflowEntry;
		workflowIndex: number;
		runIndex: number;
	}
	const executionJobs: ExecutionJob[] = [];
	for (let runIndex = 0; runIndex < executionsPerWorkflow; runIndex++) {
		for (let workflowIndex = 0; workflowIndex < seededWorkflows.length; workflowIndex++) {
			const entry = seededWorkflows[workflowIndex];
			if (entry) {
				executionJobs.push({ entry, workflowIndex, runIndex });
			}
		}
	}

	const execPool = await runBoundedPool(
		executionJobs,
		concurrency,
		async (job): Promise<boolean> => {
			try {
				if (job.entry.webhookPath) {
					const shouldFail =
						includeErrorExecutions && job.entry.archetype === 'webhook-code' && job.runIndex === 0;
					const body =
						job.entry.archetype === 'webhook-branching'
							? {
									prefix,
									items: [
										{ id: `i-${job.runIndex}-a`, score: 85 },
										{ id: `i-${job.runIndex}-b`, score: 20 },
									],
								}
							: {
									prefix,
									seedIndex: job.workflowIndex,
									runIndex: job.runIndex,
									shouldFail,
								};
					const res = await client.callWebhook(job.entry.webhookPath, {
						method: 'POST',
						body,
					});
					return res.status >= 200 && res.status < 300;
				}
				if (job.entry.formPath) {
					const res = await client.rawRequest(`/form/${encodeURIComponent(job.entry.formPath)}`, {
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: `Customer=ScaleRun-${job.runIndex}`,
					});
					return res.ok;
				}
				const res = await client.runWorkflowManually(job.entry.record);
				return res.status >= 200 && res.status < 300;
			} catch {
				return false;
			}
		},
	);
	maxObservedConcurrency = Math.max(maxObservedConcurrency, execPool.maxObservedConcurrency);

	const executionsTriggered = execPool.results.length;
	const executionsSucceeded = execPool.results.filter(Boolean).length;
	const executionsFailed = executionsTriggered - executionsSucceeded;

	const finishedAtMs = Date.now();
	return {
		prefix,
		profile,
		startedAtIso,
		finishedAtIso: new Date(finishedAtMs).toISOString(),
		durationMs: finishedAtMs - startedAtMs,
		tagsCreated,
		workflowsCreated: seededWorkflows.length,
		activeWorkflows: activeWorkflowCount,
		activeWebhookPaths,
		activeScheduleWorkflowIds,
		activeFormPaths,
		archetypeCounts,
		workflowIds: seededWorkflows.map((entry) => entry.record.id),
		executionsTriggered,
		executionsSucceeded,
		executionsFailed,
		maxObservedConcurrency,
	};
}
