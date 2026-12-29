import type { WorkflowDefinition } from '../../client/types';
import type { CorpusWorkflowEntry } from './cli-fixtures';

export type GrammarArchetypeKind =
	| 'linear-expressions'
	| 'if-diamond'
	| 'switch-fanout'
	| 'item-pipeline'
	| 'split-in-batches-loop'
	| 'merge-combine'
	| 'code-each-item'
	| 'dedup-summarize';

export const GRAMMAR_ARCHETYPE_KINDS: readonly GrammarArchetypeKind[] = [
	'linear-expressions',
	'if-diamond',
	'switch-fanout',
	'item-pipeline',
	'split-in-batches-loop',
	'merge-combine',
	'code-each-item',
	'dedup-summarize',
];

export interface GenerateGrammarCorpusOptions {
	/** Deterministic PRNG seed (default: 202601). */
	seed?: number;
	/** Number of workflows to generate (default: 8 — one of every archetype). */
	count?: number;
	/** Optional subset of archetype kinds to generate. */
	kinds?: readonly GrammarArchetypeKind[];
	/** Workflow name prefix (default: `'grammar'`). */
	prefix?: string;
}

const DEFAULT_SETTINGS: Record<string, unknown> = {
	executionOrder: 'v1',
	saveManualExecutions: true,
	saveDataSuccessExecution: 'all',
	saveDataErrorExecution: 'all',
};

/**
 * Deterministic 32-bit PRNG (Mulberry32) so generated workflow corpora are 100% reproducible
 * across CI runs and across A->A vs A->B Twin-World branches.
 */
export function createSeededRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randInt(rng: () => number, min: number, max: number): number {
	return min + Math.floor(rng() * (max - min + 1));
}

function manualTriggerNode(id: string): Record<string, unknown> {
	return {
		id,
		name: 'Manual Trigger',
		type: 'n8n-nodes-base.manualTrigger',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
	};
}

function seedItemsCodeNode(
	id: string,
	name: string,
	items: Array<Record<string, unknown>>,
	position: [number, number] = [220, 0],
): Record<string, unknown> {
	return {
		id,
		name,
		type: 'n8n-nodes-base.code',
		typeVersion: 2,
		position,
		parameters: {
			mode: 'runOnceForAllItems',
			jsCode: `return ${JSON.stringify(items.map((json) => ({ json })))};`,
		},
	};
}

function collectNodeTypes(nodes: Array<Record<string, unknown>>): string[] {
	return Array.from(
		new Set(nodes.map((n) => (typeof n.type === 'string' ? n.type : 'unknown'))),
	).sort();
}

function buildGrammarWorkflow(
	kind: GrammarArchetypeKind,
	prefix: string,
	index: number,
	rng: () => number,
): WorkflowDefinition {
	const name = `${prefix}: grammar-${String(index + 1).padStart(2, '0')}-${kind}`;
	const itemCount = randInt(rng, 4, 7);
	const threshold = randInt(rng, 35, 65);
	const multiplier = randInt(rng, 2, 5);
	const categories = ['alpha', 'beta', 'gamma'] as const;

	const baseItems = Array.from({ length: itemCount }, (_, i) => ({
		key: `k-${i + 1}`,
		score: randInt(rng, 10, 95),
		category: categories[i % categories.length],
		tags: [`t${i}`, `g${i % 2}`],
	}));

	switch (kind) {
		case 'linear-expressions': {
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Items', baseItems),
				{
					id: `g-${index}-set1`,
					name: 'Compute Expressions',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [440, 0],
					parameters: {
						mode: 'manual',
						includeOtherFields: false,
						assignments: {
							assignments: [
								{
									id: 'f1',
									name: 'upperKey',
									type: 'string',
									value: '={{ $json.key.toUpperCase() }}',
								},
								{
									id: 'f2',
									name: 'scaled',
									type: 'number',
									value: `={{ $json.score * ${multiplier} + $itemIndex }}`,
								},
								{ id: 'f3', name: 'tagCount', type: 'number', value: '={{ $json.tags.length }}' },
								{ id: 'f4', name: 'joined', type: 'string', value: '={{ $json.tags.join("|") }}' },
							],
						},
						options: {},
					},
				},
				{
					id: `g-${index}-set2`,
					name: 'Cross Node Raw',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [660, 0],
					parameters: {
						mode: 'raw',
						jsonOutput:
							'={{ { "upperKey": $json.upperKey, "scaled": $json.scaled, "origCategory": $("Seed Items").item.json.category, "even": ($json.scaled % 2) === 0 } }}',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Items', type: 'main', index: 0 }]] },
					'Seed Items': { main: [[{ node: 'Compute Expressions', type: 'main', index: 0 }]] },
					'Compute Expressions': { main: [[{ node: 'Cross Node Raw', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'if-diamond': {
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Items', baseItems),
				{
					id: `g-${index}-if`,
					name: 'Threshold Split',
					type: 'n8n-nodes-base.if',
					typeVersion: 2.2,
					position: [440, 0],
					parameters: {
						conditions: {
							options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
							conditions: [
								{
									id: 'cond-1',
									leftValue: '={{ $json.score }}',
									rightValue: threshold,
									operator: { type: 'number', operation: 'gte' },
								},
							],
							combinator: 'and',
						},
						looseTypeValidation: true,
						options: { ignoreCase: false },
					},
				},
				{
					id: `g-${index}-hi`,
					name: 'High Branch',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [660, -100],
					parameters: {
						mode: 'manual',
						includeOtherFields: false,
						assignments: {
							assignments: [
								{ id: 'h1', name: 'key', type: 'string', value: '={{ $json.key }}' },
								{ id: 'h2', name: 'bucket', type: 'string', value: 'high' },
								{
									id: 'h3',
									name: 'delta',
									type: 'number',
									value: `={{ $json.score - ${threshold} }}`,
								},
							],
						},
						options: {},
					},
				},
				{
					id: `g-${index}-lo`,
					name: 'Low Branch',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [660, 100],
					parameters: {
						mode: 'manual',
						includeOtherFields: false,
						assignments: {
							assignments: [
								{ id: 'l1', name: 'key', type: 'string', value: '={{ $json.key }}' },
								{ id: 'l2', name: 'bucket', type: 'string', value: 'low' },
								{
									id: 'l3',
									name: 'delta',
									type: 'number',
									value: `={{ ${threshold} - $json.score }}`,
								},
							],
						},
						options: {},
					},
				},
				{
					id: `g-${index}-merge`,
					name: 'Merge Diamond',
					type: 'n8n-nodes-base.merge',
					typeVersion: 3,
					position: [880, 0],
					parameters: { mode: 'append', numberInputs: 2 },
				},
				{
					id: `g-${index}-sort`,
					name: 'Sort Output',
					type: 'n8n-nodes-base.sort',
					typeVersion: 1,
					position: [1100, 0],
					parameters: {
						type: 'simple',
						sortFieldsUi: { sortField: [{ fieldName: 'key', order: 'ascending' }] },
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Items', type: 'main', index: 0 }]] },
					'Seed Items': { main: [[{ node: 'Threshold Split', type: 'main', index: 0 }]] },
					'Threshold Split': {
						main: [
							[{ node: 'High Branch', type: 'main', index: 0 }],
							[{ node: 'Low Branch', type: 'main', index: 0 }],
						],
					},
					'High Branch': { main: [[{ node: 'Merge Diamond', type: 'main', index: 0 }]] },
					'Low Branch': { main: [[{ node: 'Merge Diamond', type: 'main', index: 1 }]] },
					'Merge Diamond': { main: [[{ node: 'Sort Output', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'switch-fanout': {
			const makeRule = (cat: string, idx: number) => ({
				conditions: {
					options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
					conditions: [
						{
							id: `sw-${idx}`,
							leftValue: '={{ $json.category }}',
							rightValue: cat,
							operator: { type: 'string', operation: 'equals' },
						},
					],
					combinator: 'and',
				},
				renameOutput: true,
				outputKey: cat,
			});
			const makeTagSet = (cat: string, y: number, idx: number) => ({
				id: `g-${index}-sw-set-${idx}`,
				name: `Route ${cat}`,
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [660, y],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: `s-${idx}-k`, name: 'key', type: 'string', value: '={{ $json.key }}' },
							{ id: `s-${idx}-r`, name: 'routed', type: 'string', value: `${cat}-handled` },
						],
					},
					options: {},
				},
			});
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Items', baseItems),
				{
					id: `g-${index}-sw`,
					name: 'Category Switch',
					type: 'n8n-nodes-base.switch',
					typeVersion: 3.2,
					position: [440, 0],
					parameters: {
						mode: 'rules',
						rules: { values: categories.map((cat, idx) => makeRule(cat, idx)) },
						options: {},
					},
				},
				makeTagSet('alpha', -140, 0),
				makeTagSet('beta', 0, 1),
				makeTagSet('gamma', 140, 2),
				{
					id: `g-${index}-merge`,
					name: 'Merge Fanout',
					type: 'n8n-nodes-base.merge',
					typeVersion: 3,
					position: [880, 0],
					parameters: { mode: 'append', numberInputs: 3 },
				},
				{
					id: `g-${index}-agg`,
					name: 'Aggregate Fanout',
					type: 'n8n-nodes-base.aggregate',
					typeVersion: 1,
					position: [1100, 0],
					parameters: {
						aggregate: 'aggregateAllItemData',
						destinationFieldName: 'routedItems',
						include: 'allFields',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Items', type: 'main', index: 0 }]] },
					'Seed Items': { main: [[{ node: 'Category Switch', type: 'main', index: 0 }]] },
					'Category Switch': {
						main: [
							[{ node: 'Route alpha', type: 'main', index: 0 }],
							[{ node: 'Route beta', type: 'main', index: 0 }],
							[{ node: 'Route gamma', type: 'main', index: 0 }],
						],
					},
					'Route alpha': { main: [[{ node: 'Merge Fanout', type: 'main', index: 0 }]] },
					'Route beta': { main: [[{ node: 'Merge Fanout', type: 'main', index: 1 }]] },
					'Route gamma': { main: [[{ node: 'Merge Fanout', type: 'main', index: 2 }]] },
					'Merge Fanout': { main: [[{ node: 'Aggregate Fanout', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'item-pipeline': {
			const limitCount = randInt(rng, 2, 3);
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Envelope', [{ envelope: baseItems }]),
				{
					id: `g-${index}-split`,
					name: 'Split Envelope',
					type: 'n8n-nodes-base.splitOut',
					typeVersion: 1,
					position: [440, 0],
					parameters: { fieldToSplitOut: 'envelope', include: 'noOtherFields', options: {} },
				},
				{
					id: `g-${index}-filter`,
					name: 'Filter Score',
					type: 'n8n-nodes-base.filter',
					typeVersion: 2.2,
					position: [660, 0],
					parameters: {
						conditions: {
							options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
							conditions: [
								{
									id: 'flt-1',
									leftValue: '={{ $json.score }}',
									rightValue: 20,
									operator: { type: 'number', operation: 'gte' },
								},
							],
							combinator: 'and',
						},
						looseTypeValidation: true,
						options: { ignoreCase: false },
					},
				},
				{
					id: `g-${index}-sort`,
					name: 'Sort Descending',
					type: 'n8n-nodes-base.sort',
					typeVersion: 1,
					position: [880, 0],
					parameters: {
						type: 'simple',
						sortFieldsUi: { sortField: [{ fieldName: 'score', order: 'descending' }] },
						options: {},
					},
				},
				{
					id: `g-${index}-limit`,
					name: 'Limit Top',
					type: 'n8n-nodes-base.limit',
					typeVersion: 1,
					position: [1100, 0],
					parameters: { maxItems: limitCount, keep: 'firstItems' },
				},
				{
					id: `g-${index}-agg`,
					name: 'Collect Top',
					type: 'n8n-nodes-base.aggregate',
					typeVersion: 1,
					position: [1320, 0],
					parameters: {
						aggregate: 'aggregateAllItemData',
						destinationFieldName: 'topItems',
						include: 'allFields',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Envelope', type: 'main', index: 0 }]] },
					'Seed Envelope': { main: [[{ node: 'Split Envelope', type: 'main', index: 0 }]] },
					'Split Envelope': { main: [[{ node: 'Filter Score', type: 'main', index: 0 }]] },
					'Filter Score': { main: [[{ node: 'Sort Descending', type: 'main', index: 0 }]] },
					'Sort Descending': { main: [[{ node: 'Limit Top', type: 'main', index: 0 }]] },
					'Limit Top': { main: [[{ node: 'Collect Top', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'split-in-batches-loop': {
			const batchSize = randInt(rng, 1, 2);
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Loop Items', baseItems),
				{
					id: `g-${index}-loop`,
					name: 'Loop Batches',
					type: 'n8n-nodes-base.splitInBatches',
					typeVersion: 3,
					position: [440, 0],
					parameters: { batchSize, options: {} },
				},
				{
					id: `g-${index}-body`,
					name: 'Loop Body',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [660, 120],
					parameters: {
						mode: 'manual',
						includeOtherFields: false,
						assignments: {
							assignments: [
								{ id: 'lb-k', name: 'key', type: 'string', value: '={{ $json.key }}' },
								{ id: 'lb-v', name: 'doubled', type: 'number', value: '={{ $json.score * 2 }}' },
							],
						},
						options: {},
					},
				},
				{
					id: `g-${index}-done`,
					name: 'Loop Summary',
					type: 'n8n-nodes-base.aggregate',
					typeVersion: 1,
					position: [660, -100],
					parameters: {
						aggregate: 'aggregateAllItemData',
						destinationFieldName: 'looped',
						include: 'allFields',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Loop Items', type: 'main', index: 0 }]] },
					'Seed Loop Items': { main: [[{ node: 'Loop Batches', type: 'main', index: 0 }]] },
					'Loop Batches': {
						main: [
							[{ node: 'Loop Summary', type: 'main', index: 0 }],
							[{ node: 'Loop Body', type: 'main', index: 0 }],
						],
					},
					'Loop Body': { main: [[{ node: 'Loop Batches', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'merge-combine': {
			const leftItems = baseItems.slice(0, 4).map((x) => ({ key: x.key, leftScore: x.score }));
			const rightItems = baseItems
				.slice(0, 4)
				.map((x, i) => ({ key: x.key, rightBonus: (i + 1) * multiplier }));
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-left`, 'Left Stream', leftItems, [220, -100]),
				seedItemsCodeNode(`g-${index}-right`, 'Right Stream', rightItems, [220, 100]),
				{
					id: `g-${index}-merge`,
					name: 'Combine Position',
					type: 'n8n-nodes-base.merge',
					typeVersion: 3,
					position: [480, 0],
					parameters: {
						mode: 'combine',
						combineBy: 'combineByPosition',
						options: {},
					},
				},
				{
					id: `g-${index}-set`,
					name: 'Sum Combined',
					type: 'n8n-nodes-base.set',
					typeVersion: 3.4,
					position: [720, 0],
					parameters: {
						mode: 'manual',
						includeOtherFields: false,
						assignments: {
							assignments: [
								{ id: 'mc-k', name: 'key', type: 'string', value: '={{ $json.key }}' },
								{
									id: 'mc-t',
									name: 'total',
									type: 'number',
									value: '={{ ($json.leftScore ?? 0) + ($json.rightBonus ?? 0) }}',
								},
							],
						},
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': {
						main: [
							[
								{ node: 'Left Stream', type: 'main', index: 0 },
								{ node: 'Right Stream', type: 'main', index: 0 },
							],
						],
					},
					'Left Stream': { main: [[{ node: 'Combine Position', type: 'main', index: 0 }]] },
					'Right Stream': { main: [[{ node: 'Combine Position', type: 'main', index: 1 }]] },
					'Combine Position': { main: [[{ node: 'Sum Combined', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'code-each-item': {
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed Items', baseItems),
				{
					id: `g-${index}-each`,
					name: 'Transform Each Item',
					type: 'n8n-nodes-base.code',
					typeVersion: 2,
					position: [440, 0],
					parameters: {
						mode: 'runOnceForEachItem',
						jsCode: [
							'const item = $input.item.json;',
							`return { json: { key: item.key, weighted: item.score * ${multiplier} + $itemIndex, cat: item.category } };`,
						].join('\n'),
					},
				},
				{
					id: `g-${index}-noop`,
					name: 'Pass Through',
					type: 'n8n-nodes-base.noOp',
					typeVersion: 1,
					position: [660, 0],
					parameters: {},
				},
				{
					id: `g-${index}-agg`,
					name: 'Gather Items',
					type: 'n8n-nodes-base.aggregate',
					typeVersion: 1,
					position: [880, 0],
					parameters: {
						aggregate: 'aggregateAllItemData',
						destinationFieldName: 'processed',
						include: 'allFields',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed Items', type: 'main', index: 0 }]] },
					'Seed Items': { main: [[{ node: 'Transform Each Item', type: 'main', index: 0 }]] },
					'Transform Each Item': { main: [[{ node: 'Pass Through', type: 'main', index: 0 }]] },
					'Pass Through': { main: [[{ node: 'Gather Items', type: 'main', index: 0 }]] },
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}

		case 'dedup-summarize':
		default: {
			const withDupes = [...baseItems, baseItems[0], baseItems[1]].filter(Boolean) as Array<
				Record<string, unknown>
			>;
			const nodes = [
				manualTriggerNode(`g-${index}-t`),
				seedItemsCodeNode(`g-${index}-seed`, 'Seed With Duplicates', withDupes),
				{
					id: `g-${index}-dedup`,
					name: 'Remove Duplicate Keys',
					type: 'n8n-nodes-base.removeDuplicates',
					typeVersion: 2,
					position: [440, 0],
					parameters: {
						operation: 'removeDuplicateInputItems',
						compare: 'selectedFields',
						fieldsToCompare: 'key',
						options: {},
					},
				},
				{
					id: `g-${index}-sum`,
					name: 'Summarize Scores',
					type: 'n8n-nodes-base.summarize',
					typeVersion: 1.1,
					position: [660, 0],
					parameters: {
						fieldsToSummarize: {
							values: [
								{ aggregation: 'sum', field: 'score' },
								{ aggregation: 'count', field: 'key' },
							],
						},
						fieldsToSplitBy: 'category',
						options: {},
					},
				},
			];
			return {
				name,
				nodes,
				connections: {
					'Manual Trigger': { main: [[{ node: 'Seed With Duplicates', type: 'main', index: 0 }]] },
					'Seed With Duplicates': {
						main: [[{ node: 'Remove Duplicate Keys', type: 'main', index: 0 }]],
					},
					'Remove Duplicate Keys': {
						main: [[{ node: 'Summarize Scores', type: 'main', index: 0 }]],
					},
				},
				settings: { ...DEFAULT_SETTINGS },
			};
		}
	}
}

/**
 * Generates a deterministic corpus of multi-node expression, branching, loop, merge,
 * and aggregation workflows from a numeric seed (zero external dependencies).
 */
export function generateGrammarCorpus(
	options: GenerateGrammarCorpusOptions = {},
): CorpusWorkflowEntry[] {
	const seed = options.seed ?? 202601;
	const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : GRAMMAR_ARCHETYPE_KINDS;
	const count = Math.max(0, Math.floor(options.count ?? kinds.length));
	const prefix = options.prefix ?? 'grammar';
	const rng = createSeededRng(seed);

	const entries: CorpusWorkflowEntry[] = [];
	for (let i = 0; i < count; i++) {
		const kind = kinds[i % kinds.length];
		const definition = buildGrammarWorkflow(kind, prefix, i, rng);
		entries.push({
			id: `grammar:${seed}:${i}:${kind}`,
			source: 'grammar',
			name: `${kind} (#${i + 1})`,
			nodeTypes: collectNodeTypes(definition.nodes),
			definition,
		});
	}

	return entries;
}
