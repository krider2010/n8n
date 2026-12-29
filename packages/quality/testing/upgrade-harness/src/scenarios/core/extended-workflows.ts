import type { WorkflowDefinition } from '../../client/types';

export const SUBWORKFLOW_INPUT = {
	label: 'child-check',
	units: 6,
} as const;

export const SUBWORKFLOW_EXPECTED = {
	label: 'child-check',
	childMarker: 'child-finished',
	total: 13,
	parentCompleted: true,
} as const;

export const BRANCHING_ITEMS_INPUT = {
	items: [
		{ id: 'a', score: 80 },
		{ id: 'b', score: 25 },
		{ id: 'c', score: 65 },
	],
} as const;

export const BINARY_ROUNDTRIP_INPUT = {
	label: 'binary-payload',
	count: 7,
} as const;

export const PINNED_DATA_PAYLOAD = {
	pinMarker: 'pinned-across-upgrade',
	version: 42,
} as const;

const DEFAULT_SETTINGS: Record<string, unknown> = {
	executionOrder: 'v1',
	saveManualExecutions: true,
	saveDataSuccessExecution: 'all',
	saveDataErrorExecution: 'all',
};

/**
 * Child sub-workflow invoked by `buildSubworkflowParent` via `executeWorkflow`.
 */
export function buildSubworkflowChild(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: core-subworkflow-child`,
		nodes: [
			{
				id: 'subwf-child-trigger',
				name: 'Child Trigger',
				type: 'n8n-nodes-base.executeWorkflowTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				parameters: {
					inputSource: 'passthrough',
				},
			},
			{
				id: 'subwf-child-set',
				name: 'Child Output',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'child-label',
								name: 'label',
								type: 'string',
								value: '={{ $json.label }}',
							},
							{
								id: 'child-units',
								name: 'childUnits',
								type: 'number',
								value: '={{ ($json.units ?? 0) * 2 }}',
							},
							{
								id: 'child-marker',
								name: 'childMarker',
								type: 'string',
								value: 'child-finished',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Child Trigger': {
				main: [[{ node: 'Child Output', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Parent workflow calling `childWorkflowId` synchronously (`waitForSubWorkflow: true`).
 */
export function buildSubworkflowParent(
	prefix: string,
	webhookPath: string,
	childWorkflowId: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-subworkflow-parent`,
		nodes: [
			{
				id: 'subwf-parent-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `subwf-wh-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'subwf-parent-prep',
				name: 'Prepare Child Input',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [220, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'prep-label',
								name: 'label',
								type: 'string',
								value: '={{ $json.body.label }}',
							},
							{
								id: 'prep-units',
								name: 'units',
								type: 'number',
								value: '={{ $json.body.units }}',
							},
						],
					},
					options: {},
				},
			},
			{
				id: 'subwf-parent-exec',
				name: 'Call Child',
				type: 'n8n-nodes-base.executeWorkflow',
				typeVersion: 1.2,
				position: [440, 0],
				parameters: {
					source: 'database',
					workflowId: {
						__rl: true,
						mode: 'id',
						value: childWorkflowId,
					},
					mode: 'once',
					options: {
						waitForSubWorkflow: true,
					},
				},
			},
			{
				id: 'subwf-parent-out',
				name: 'Parent Output',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [660, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'out-label',
								name: 'label',
								type: 'string',
								value: '={{ $json.label }}',
							},
							{
								id: 'out-marker',
								name: 'childMarker',
								type: 'string',
								value: '={{ $json.childMarker }}',
							},
							{
								id: 'out-total',
								name: 'total',
								type: 'number',
								value: '={{ ($json.childUnits ?? 0) + 1 }}',
							},
							{
								id: 'out-completed',
								name: 'parentCompleted',
								type: 'boolean',
								value: true,
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Prepare Child Input', type: 'main', index: 0 }]],
			},
			'Prepare Child Input': {
				main: [[{ node: 'Call Child', type: 'main', index: 0 }]],
			},
			'Call Child': {
				main: [[{ node: 'Parent Output', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Shared Error Trigger workflow linked via `settings.errorWorkflow` on `buildErrorProducerWorkflow`.
 */
export function buildErrorHandlerWorkflow(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: core-error-handler`,
		nodes: [
			{
				id: 'err-handler-trigger',
				name: 'Error Trigger',
				type: 'n8n-nodes-base.errorTrigger',
				typeVersion: 1,
				position: [0, 0],
				parameters: {},
			},
			{
				id: 'err-handler-set',
				name: 'Record Error',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{
								id: 'err-handled',
								name: 'handled',
								type: 'boolean',
								value: true,
							},
							{
								id: 'err-source',
								name: 'failedWorkflow',
								type: 'string',
								value: '={{ $json.workflow?.name ?? "" }}',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Error Trigger': {
				main: [[{ node: 'Record Error', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Failing production webhook workflow linked to `errorWorkflowId` so an Error Trigger
 * execution is fired automatically when called.
 */
export function buildErrorProducerWorkflow(
	prefix: string,
	webhookPath: string,
	errorWorkflowId: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-error-producer`,
		nodes: [
			{
				id: 'err-prod-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `err-prod-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'onReceived',
					options: {},
				},
			},
			{
				id: 'err-prod-throw',
				name: 'Fail Intentionally',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [240, 0],
				parameters: {
					mode: 'runOnceForAllItems',
					jsCode: "throw new Error('intentional-error-trigger-probe');",
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Fail Intentionally', type: 'main', index: 0 }]],
			},
		},
		settings: {
			...DEFAULT_SETTINGS,
			errorWorkflow: errorWorkflowId,
		},
	};
}

/**
 * n8n Form Trigger workflow served at `/form/<formPath>`.
 */
export function buildFormTriggerWorkflow(prefix: string, formPath: string): WorkflowDefinition {
	return {
		name: `${prefix}: core-form-trigger`,
		nodes: [
			{
				id: 'form-trigger-1',
				name: 'On Form Submission',
				type: 'n8n-nodes-base.formTrigger',
				typeVersion: 2.2,
				webhookId: formPath,
				position: [0, 0],
				parameters: {
					formTitle: `${prefix} Intake Form`,
					formDescription: 'Upgrade harness form trigger probe',
					formFields: {
						values: [
							{
								fieldLabel: 'Customer',
								fieldType: 'text',
								requiredField: true,
							},
						],
					},
					responseMode: 'lastNode',
					options: { path: formPath },
				},
			},
			{
				id: 'form-set-1',
				name: 'Format Form Output',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'form-ok',
								name: 'formOk',
								type: 'boolean',
								value: true,
							},
							{
								id: 'form-customer',
								name: 'customer',
								type: 'string',
								value: '={{ $json.Customer }}',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'On Form Submission': {
				main: [[{ node: 'Format Form Output', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Multi-item branching and aggregation workflow:
 * `Webhook -> Split Out -> If (score >= 50) -> Set (high/low) -> Merge (append) -> Aggregate`.
 */
export function buildBranchingItemsWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-branching-items`,
		nodes: [
			{
				id: 'branch-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `branch-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'branch-split',
				name: 'Split Items',
				type: 'n8n-nodes-base.splitOut',
				typeVersion: 1,
				position: [200, 0],
				parameters: {
					fieldToSplitOut: 'body.items',
					include: 'noOtherFields',
					options: {},
				},
			},
			{
				id: 'branch-if',
				name: 'Score Check',
				type: 'n8n-nodes-base.if',
				typeVersion: 2.2,
				position: [400, 0],
				parameters: {
					conditions: {
						options: {
							caseSensitive: true,
							leftValue: '',
							typeValidation: 'loose',
							version: 2,
						},
						conditions: [
							{
								id: 'score-gte-50',
								leftValue: '={{ $json.score }}',
								rightValue: 50,
								operator: {
									type: 'number',
									operation: 'gte',
								},
							},
						],
						combinator: 'and',
					},
					looseTypeValidation: true,
					options: { ignoreCase: false },
				},
			},
			{
				id: 'branch-high',
				name: 'Tag High',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [620, -100],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'hi-id', name: 'id', type: 'string', value: '={{ $json.id }}' },
							{ id: 'hi-tier', name: 'tier', type: 'string', value: 'high' },
						],
					},
					options: {},
				},
			},
			{
				id: 'branch-low',
				name: 'Tag Low',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [620, 100],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'lo-id', name: 'id', type: 'string', value: '={{ $json.id }}' },
							{ id: 'lo-tier', name: 'tier', type: 'string', value: 'low' },
						],
					},
					options: {},
				},
			},
			{
				id: 'branch-merge',
				name: 'Merge Branches',
				type: 'n8n-nodes-base.merge',
				typeVersion: 3,
				position: [840, 0],
				parameters: {
					mode: 'append',
					numberInputs: 2,
				},
			},
			{
				id: 'branch-agg',
				name: 'Aggregate Results',
				type: 'n8n-nodes-base.aggregate',
				typeVersion: 1,
				position: [1060, 0],
				parameters: {
					aggregate: 'aggregateAllItemData',
					destinationFieldName: 'results',
					include: 'allFields',
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Split Items', type: 'main', index: 0 }]] },
			'Split Items': { main: [[{ node: 'Score Check', type: 'main', index: 0 }]] },
			'Score Check': {
				main: [
					[{ node: 'Tag High', type: 'main', index: 0 }],
					[{ node: 'Tag Low', type: 'main', index: 0 }],
				],
			},
			'Tag High': { main: [[{ node: 'Merge Branches', type: 'main', index: 0 }]] },
			'Tag Low': { main: [[{ node: 'Merge Branches', type: 'main', index: 1 }]] },
			'Merge Branches': { main: [[{ node: 'Aggregate Results', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Binary data round-trip workflow: `Webhook -> Set -> Convert to File (JSON) -> Extract from File (JSON) -> Set`.
 */
export function buildBinaryRoundtripWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-binary-roundtrip`,
		nodes: [
			{
				id: 'bin-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `bin-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'bin-prep',
				name: 'Prepare Payload',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [220, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'bin-label', name: 'label', type: 'string', value: '={{ $json.body.label }}' },
							{ id: 'bin-count', name: 'count', type: 'number', value: '={{ $json.body.count }}' },
						],
					},
					options: {},
				},
			},
			{
				id: 'bin-convert',
				name: 'Convert to File',
				type: 'n8n-nodes-base.convertToFile',
				typeVersion: 1.1,
				position: [440, 0],
				parameters: {
					operation: 'toJson',
					mode: 'each',
					binaryPropertyName: 'data',
					options: {},
				},
			},
			{
				id: 'bin-extract',
				name: 'Extract from File',
				type: 'n8n-nodes-base.extractFromFile',
				typeVersion: 1,
				position: [660, 0],
				parameters: {
					operation: 'fromJson',
					binaryPropertyName: 'data',
					destinationKey: 'extracted',
					options: {},
				},
			},
			{
				id: 'bin-out',
				name: 'Wrap Binary Result',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [880, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'bin-ok', name: 'binaryOk', type: 'boolean', value: true },
							{
								id: 'bin-extracted',
								name: 'extracted',
								type: 'object',
								value: '={{ $json.extracted }}',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Prepare Payload', type: 'main', index: 0 }]] },
			'Prepare Payload': { main: [[{ node: 'Convert to File', type: 'main', index: 0 }]] },
			'Convert to File': { main: [[{ node: 'Extract from File', type: 'main', index: 0 }]] },
			'Extract from File': { main: [[{ node: 'Wrap Binary Result', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Enterprise Variables runtime workflow reading `$vars.<variableKey>`.
 */
export function buildVariableReaderWorkflow(
	prefix: string,
	webhookPath: string,
	variableKey: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-variable-reader`,
		nodes: [
			{
				id: 'var-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `var-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'var-set',
				name: 'Read Variable',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'var-k', name: 'varKey', type: 'string', value: variableKey },
							{
								id: 'var-v',
								name: 'varValue',
								type: 'string',
								value: `={{ $vars.${variableKey} }}`,
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Read Variable', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Workflow seeded with `pinData` to verify pinned test data survives schema migrations.
 */
export function buildPinnedDataWorkflow(
	prefix: string,
	pinPayload: Record<string, unknown> = PINNED_DATA_PAYLOAD,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-pinned-data`,
		nodes: [
			{
				id: 'pin-manual',
				name: 'Manual Trigger',
				type: 'n8n-nodes-base.manualTrigger',
				typeVersion: 1,
				position: [0, 0],
				parameters: {},
			},
			{
				id: 'pin-set',
				name: 'Echo Pinned',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{ id: 'pin-m', name: 'marker', type: 'string', value: '={{ $json.pinMarker }}' },
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Manual Trigger': { main: [[{ node: 'Echo Pinned', type: 'main', index: 0 }]] },
		},
		pinData: {
			'Manual Trigger': [{ json: pinPayload }],
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

export const PROTOTYPE_PROPS_INPUT = {
	changelog: {
		id: '1001',
		items: [
			{
				field: 'status',
				fromString: 'Pending',
				toString: 'To Do',
				valueOf: 'v1',
			},
			{
				field: 'status',
				fromString: 'To Do',
				toString: 'In Progress',
				valueOf: 'v2',
			},
		],
	},
} as const;

/**
 * Guards against CET-141 (#36473), where JSON objects with own properties named `toString`
 * or `valueOf` (such as Jira webhook changelogs) failed expression and IF-node evaluation.
 */
export function buildPrototypePropsExpressionWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-expression-prototype-props`,
		nodes: [
			{
				id: 'proto-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `proto-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'proto-if',
				name: 'Is To Do via toString',
				type: 'n8n-nodes-base.if',
				typeVersion: 2.2,
				position: [240, 0],
				parameters: {
					conditions: {
						options: {
							caseSensitive: true,
							leftValue: '',
							typeValidation: 'strict',
							version: 2,
						},
						conditions: [
							{
								id: 'check-to-string-dot',
								leftValue:
									"={{ ($json.body.changelog?.items ?? []).some((item) => item.toString === 'To Do') }}",
								rightValue: '',
								operator: { type: 'boolean', operation: 'true', singleValue: true },
							},
						],
						combinator: 'and',
					},
					options: {},
				},
			},
			{
				id: 'proto-true',
				name: 'Matched Branch',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [480, -80],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{ id: 'p-branch', name: 'branch', type: 'string', value: 'true' },
							{
								id: 'p-dot',
								name: 'dotToString',
								type: 'string',
								value: '={{ $json.body.changelog.items[0].toString }}',
							},
							{
								id: 'p-bracket',
								name: 'bracketToString',
								type: 'string',
								value: "={{ $json.body.changelog.items[0]['toString'] }}",
							},
							{
								id: 'p-valueof',
								name: 'dotValueOf',
								type: 'string',
								value: '={{ $json.body.changelog.items[0].valueOf }}',
							},
						],
					},
					options: {},
				},
			},
			{
				id: 'proto-false',
				name: 'Missed Branch',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [480, 80],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [{ id: 'p-miss', name: 'branch', type: 'string', value: 'false' }],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Is To Do via toString', type: 'main', index: 0 }]] },
			'Is To Do via toString': {
				main: [
					[{ node: 'Matched Branch', type: 'main', index: 0 }],
					[{ node: 'Missed Branch', type: 'main', index: 0 }],
				],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}
