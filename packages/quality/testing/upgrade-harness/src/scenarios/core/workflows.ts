import type { WorkflowDefinition } from '../../client/types';

export type DurableWaitResumeMode = 'timeInterval' | 'webhook';

export interface DurableWaitWorkflowOptions {
	resumeMode?: DurableWaitResumeMode;
	waitSeconds?: number;
}

export const WEBHOOK_TRANSFORM_INPUT = {
	label: '  sample-42  ',
	units: 3,
	enabled: false,
	ignored: 'unused',
} as const;

export const WEBHOOK_TRANSFORM_EXPECTED = {
	label: 'SAMPLE-42',
	units: 6,
	enabled: false,
	tier: 'standard',
} as const;

export const VERSION_SPLIT_PUBLISHED_MARKER = 'published-A';
export const VERSION_SPLIT_DRAFT_MARKER = 'draft-B';

export const DURABLE_WAIT_FINAL_MARKER = 'wait-resumed';

const DEFAULT_WORKFLOW_SETTINGS: Record<string, unknown> = {
	executionOrder: 'v1',
	saveManualExecutions: true,
	saveDataSuccessExecution: 'all',
	saveDataErrorExecution: 'all',
};

/**
 * Set/expression transform workflow exercising string normalization (`trim().toUpperCase()`),
 * arithmetic, boolean preservation (`false` must not coerce to `true`), and nullish coalescing.
 */
export function buildWebhookTransformWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-webhook-transform`,
		nodes: [
			{
				id: 'core-transform-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'core-transform-set',
				name: 'Transform',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'transform-label',
								name: 'label',
								type: 'string',
								value: '={{ $json.body.label.trim().toUpperCase() }}',
							},
							{
								id: 'transform-units',
								name: 'units',
								type: 'number',
								value: '={{ $json.body.units * 2 }}',
							},
							{
								id: 'transform-enabled',
								name: 'enabled',
								type: 'boolean',
								value: '={{ $json.body.enabled ?? true }}',
							},
							{
								id: 'transform-tier',
								name: 'tier',
								type: 'string',
								value: "={{ $json.body.tier ?? 'standard' }}",
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Transform', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_WORKFLOW_SETTINGS },
	};
}

/**
 * Code error-branch workflow guarding against n8n issue #44333, where throwing from a Code node
 * with `onError: 'continueErrorOutput'` caused downstream expressions to evaluate to `null`
 * instead of receiving the `"boom"` error string.
 */
export function buildCodeErrorBranchWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-code-error-branch`,
		nodes: [
			{
				id: 'core-err-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'core-err-thrower',
				name: 'Thrower',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [240, 0],
				onError: 'continueErrorOutput',
				parameters: {
					mode: 'runOnceForAllItems',
					language: 'javaScript',
					jsCode: "throw new Error('boom');",
				},
			},
			{
				id: 'core-err-pass',
				name: 'Pass',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [480, 0],
				parameters: {
					mode: 'runOnceForAllItems',
					language: 'javaScript',
					jsCode: 'return $input.all();',
				},
			},
			{
				id: 'core-err-check',
				name: 'Check',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [720, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'err-first-default',
								name: 'first_default',
								type: 'string',
								value: "={{ $('Thrower').first().json.error }}",
							},
							{
								id: 'err-first-1',
								name: 'first_1',
								type: 'string',
								value: "={{ $('Thrower').first(1).json.error }}",
							},
							{
								id: 'err-json-error',
								name: 'json_error',
								type: 'string',
								value: '={{ $json.error }}',
							},
							{
								id: 'err-pass-first',
								name: 'pass_first',
								type: 'string',
								value: "={{ $('Pass').first().json.error }}",
							},
							{
								id: 'err-try-catch',
								name: 'try_catch',
								type: 'string',
								value:
									"={{ (() => { try { $('Thrower').first(1); return 'OK'; } catch (e) { return 'ERR: ' + e.message; } })() }}",
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Thrower', type: 'main', index: 0 }]],
			},
			Thrower: {
				main: [[], [{ node: 'Pass', type: 'main', index: 0 }]],
			},
			Pass: {
				main: [[{ node: 'Check', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_WORKFLOW_SETTINGS },
	};
}

/**
 * Workflow using `$getWorkflowStaticData('global')` to verify durable static data persistence.
 * Seeding with `{ seed: 40 }` produces `41`; a post-upgrade empty call `{}` MUST produce `42`
 * and never reset to `1`.
 */
export function buildStaticDataCounterWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	const jsCode = [
		"const staticData = $getWorkflowStaticData('global');",
		'const seed = $json.body?.seed;',
		"if (typeof seed === 'number') {",
		'\tstaticData.count = seed;',
		'}',
		"staticData.count = (typeof staticData.count === 'number' ? staticData.count : 0) + 1;",
		'return [{ json: { count: staticData.count } }];',
	].join('\n');

	return {
		name: `${prefix}: core-static-data-counter`,
		nodes: [
			{
				id: 'core-counter-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'core-counter-code',
				name: 'Counter',
				type: 'n8n-nodes-base.code',
				typeVersion: 2,
				position: [240, 0],
				parameters: {
					mode: 'runOnceForAllItems',
					language: 'javaScript',
					jsCode,
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Counter', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_WORKFLOW_SETTINGS },
	};
}

function buildVersionSplitWorkflow(
	prefix: string,
	webhookPath: string,
	marker: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: core-version-split`,
		nodes: [
			{
				id: 'core-vsplit-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'core-vsplit-manual',
				name: 'Manual',
				type: 'n8n-nodes-base.manualTrigger',
				typeVersion: 1,
				position: [0, 200],
				parameters: {},
			},
			{
				id: 'core-vsplit-result',
				name: 'Result',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [260, 100],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'vsplit-marker',
								name: 'marker',
								type: 'string',
								value: marker,
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Result', type: 'main', index: 0 }]],
			},
			Manual: {
				main: [[{ node: 'Result', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_WORKFLOW_SETTINGS },
	};
}

/**
 * Published V1 revision (`marker: 'published-A'`) for the published-vs-draft version split oracle.
 */
export function buildVersionSplitWorkflowV1(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return buildVersionSplitWorkflow(prefix, webhookPath, VERSION_SPLIT_PUBLISHED_MARKER);
}

/**
 * Unpublished draft V2 revision (`marker: 'draft-B'`) saved over V1 without publishing.
 * Production webhooks must continue serving V1 while manual execution runs V2.
 */
export function buildVersionSplitWorkflowV2(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return buildVersionSplitWorkflow(prefix, webhookPath, VERSION_SPLIT_DRAFT_MARKER);
}

/**
 * Durable Wait workflow (`Webhook -> Wait -> Set Final Marker`) supporting either a short
 * configurable time-interval wait or resume-webhook mode so in-flight Wait executions survive
 * an upgrade and resume cleanly.
 */
export function buildDurableWaitWorkflow(
	prefix: string,
	webhookPath: string,
	options?: DurableWaitWorkflowOptions,
): WorkflowDefinition {
	const resumeMode: DurableWaitResumeMode = options?.resumeMode ?? 'timeInterval';
	const waitSeconds = options?.waitSeconds ?? 1;

	const webhookParameters =
		resumeMode === 'webhook'
			? {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'onReceived',
					options: {},
				}
			: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				};

	const waitParameters =
		resumeMode === 'webhook'
			? {
					resume: 'webhook',
					httpMethod: 'POST',
					responseMode: 'onReceived',
					limitWaitTime: false,
					options: {},
				}
			: {
					resume: 'timeInterval',
					amount: waitSeconds,
					unit: 'seconds',
				};

	return {
		name: `${prefix}: core-durable-wait`,
		nodes: [
			{
				id: 'core-wait-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: webhookParameters,
			},
			{
				id: 'core-wait-node',
				name: 'Wait',
				type: 'n8n-nodes-base.wait',
				typeVersion: 1.1,
				position: [240, 0],
				parameters: waitParameters,
			},
			{
				id: 'core-wait-result',
				name: 'Set Final Marker',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [480, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'wait-marker',
								name: 'marker',
								type: 'string',
								value: DURABLE_WAIT_FINAL_MARKER,
							},
							{
								id: 'wait-resumed',
								name: 'resumed',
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
				main: [[{ node: 'Wait', type: 'main', index: 0 }]],
			},
			Wait: {
				main: [[{ node: 'Set Final Marker', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_WORKFLOW_SETTINGS },
	};
}
