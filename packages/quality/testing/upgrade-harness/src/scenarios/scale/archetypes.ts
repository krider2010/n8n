import type { WorkflowDefinition } from '../../client/types';
import { buildBranchingItemsWorkflow, buildFormTriggerWorkflow } from '../core/extended-workflows';

export type ScaleArchetype =
	| 'webhook-transform'
	| 'webhook-branching'
	| 'webhook-code'
	| 'schedule-cron'
	| 'form-intake'
	| 'manual-pinned';

export const SCALE_CRON_EXPRESSIONS = [
	'*/5 * * * *',
	'*/15 * * * *',
	'0 * * * *',
	'0 0 * * *',
] as const;

/**
 * Weighted distribution across active workflows:
 * - 30% webhook-transform (3/10)
 * - 20% webhook-branching (2/10)
 * - 20% webhook-code (2/10)
 * - 20% schedule-cron (2/10)
 * - 10% form-intake (1/10)
 */
const ACTIVE_ARCHETYPE_RING: readonly ScaleArchetype[] = [
	'webhook-transform',
	'webhook-branching',
	'webhook-code',
	'schedule-cron',
	'form-intake',
	'webhook-transform',
	'webhook-branching',
	'webhook-code',
	'schedule-cron',
	'webhook-transform',
];

export function pickScaleArchetype(index: number, isActive: boolean): ScaleArchetype {
	if (!isActive) {
		return 'manual-pinned';
	}
	return ACTIVE_ARCHETYPE_RING[index % ACTIVE_ARCHETYPE_RING.length] ?? 'webhook-transform';
}

export interface BuiltScaleArchetype {
	archetype: ScaleArchetype;
	definition: WorkflowDefinition;
	webhookPath?: string;
	formPath?: string;
	isSchedule: boolean;
}

function sanitizeSlug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'scale'
	);
}

export function buildScaleArchetypeWorkflow(
	prefix: string,
	index: number,
	archetype: ScaleArchetype,
): BuiltScaleArchetype {
	const slug = sanitizeSlug(prefix);
	const padded = String(index + 1).padStart(3, '0');

	switch (archetype) {
		case 'webhook-branching': {
			const webhookPath = `${slug}/scale-branch-${padded}`;
			const base = buildBranchingItemsWorkflow(`${prefix}-s${padded}`, webhookPath);
			return {
				archetype,
				definition: {
					...base,
					name: `${prefix}: scale-branch-${padded}`,
				},
				webhookPath,
				isSchedule: false,
			};
		}

		case 'form-intake': {
			const formPath = `${slug}-scale-form-${padded}`;
			const base = buildFormTriggerWorkflow(`${prefix}-s${padded}`, formPath);
			return {
				archetype,
				definition: {
					...base,
					name: `${prefix}: scale-form-${padded}`,
				},
				formPath,
				isSchedule: false,
			};
		}

		case 'webhook-code': {
			const webhookPath = `${slug}/scale-code-${padded}`;
			return {
				archetype,
				webhookPath,
				isSchedule: false,
				definition: {
					name: `${prefix}: scale-code-${padded}`,
					nodes: [
						{
							id: `sc-code-wh-${index}`,
							name: 'Webhook',
							type: 'n8n-nodes-base.webhook',
							typeVersion: 2,
							webhookId: `sc-code-${slug}-${padded}`,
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
							id: `sc-code-fn-${index}`,
							name: 'Transform Payload',
							type: 'n8n-nodes-base.code',
							typeVersion: 2,
							position: [240, 0],
							parameters: {
								mode: 'runOnceForAllItems',
								jsCode: [
									'const body = $input.first()?.json?.body ?? {};',
									'if (body.shouldFail === true) {',
									"  throw new Error('scale-seeded-intentional-failure');",
									'}',
									`return [{ json: { ok: true, index: ${index}, runIndex: body.runIndex ?? 0, checksum: (body.seedIndex ?? 0) * 17 + 3 } }];`,
								].join('\n'),
							},
						},
						{
							id: `sc-code-set-${index}`,
							name: 'Stamp Output',
							type: 'n8n-nodes-base.set',
							typeVersion: 3.4,
							position: [480, 0],
							parameters: {
								mode: 'manual',
								assignments: {
									assignments: [
										{ id: 'c-ok', name: 'ok', type: 'boolean', value: '={{ $json.ok }}' },
										{
											id: 'c-sum',
											name: 'checksum',
											type: 'number',
											value: '={{ $json.checksum }}',
										},
									],
								},
								options: {},
							},
						},
					],
					connections: {
						Webhook: { main: [[{ node: 'Transform Payload', type: 'main', index: 0 }]] },
						'Transform Payload': { main: [[{ node: 'Stamp Output', type: 'main', index: 0 }]] },
					},
					settings: {
						executionOrder: 'v1',
						saveDataErrorExecution: 'all',
						saveDataSuccessExecution: 'all',
					},
				},
			};
		}

		case 'schedule-cron': {
			const cron = SCALE_CRON_EXPRESSIONS[index % SCALE_CRON_EXPRESSIONS.length] ?? '*/5 * * * *';
			return {
				archetype,
				isSchedule: true,
				definition: {
					name: `${prefix}: scale-cron-${padded}`,
					nodes: [
						{
							id: `sc-cron-trig-${index}`,
							name: 'Schedule Trigger',
							type: 'n8n-nodes-base.scheduleTrigger',
							typeVersion: 1.2,
							position: [0, 0],
							parameters: {
								rule: {
									interval: [{ field: 'cronExpression', expression: cron }],
								},
							},
						},
						{
							id: `sc-cron-set-${index}`,
							name: 'Record Tick',
							type: 'n8n-nodes-base.set',
							typeVersion: 3.4,
							position: [240, 0],
							parameters: {
								mode: 'manual',
								assignments: {
									assignments: [
										{ id: 'cr-expr', name: 'cron', type: 'string', value: cron },
										{ id: 'cr-idx', name: 'index', type: 'number', value: index },
									],
								},
								options: {},
							},
						},
					],
					connections: {
						'Schedule Trigger': { main: [[{ node: 'Record Tick', type: 'main', index: 0 }]] },
					},
					settings: { executionOrder: 'v1' },
				},
			};
		}

		case 'manual-pinned': {
			return {
				archetype,
				isSchedule: false,
				definition: {
					name: `${prefix}: scale-draft-${padded}`,
					nodes: [
						{
							id: `sc-man-trig-${index}`,
							name: 'Manual Trigger',
							type: 'n8n-nodes-base.manualTrigger',
							typeVersion: 1,
							position: [0, 0],
							parameters: {},
						},
						{
							id: `sc-man-set-${index}`,
							name: 'Draft Transform',
							type: 'n8n-nodes-base.set',
							typeVersion: 3.4,
							position: [240, 0],
							parameters: {
								mode: 'manual',
								assignments: {
									assignments: [
										{
											id: 'dr-val',
											name: 'draftScore',
											type: 'number',
											value: `={{ ($json.seed ?? ${index}) + 10 }}`,
										},
									],
								},
								options: {},
							},
						},
					],
					connections: {
						'Manual Trigger': { main: [[{ node: 'Draft Transform', type: 'main', index: 0 }]] },
					},
					pinData: {
						'Manual Trigger': [{ json: { seed: index, archetype: 'manual-pinned' } }],
					},
					settings: { executionOrder: 'v1' },
				},
			};
		}

		case 'webhook-transform':
		default: {
			const webhookPath = `${slug}/scale-wh-${padded}`;
			return {
				archetype: 'webhook-transform',
				webhookPath,
				isSchedule: false,
				definition: {
					name: `${prefix}: scale-wh-${padded}`,
					nodes: [
						{
							id: `sc-wh-trig-${index}`,
							name: 'Scale Webhook Trigger',
							type: 'n8n-nodes-base.webhook',
							typeVersion: 2,
							webhookId: `sc-wh-${slug}-${padded}`,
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
							id: `sc-wh-set-${index}`,
							name: 'Normalize Payload',
							type: 'n8n-nodes-base.set',
							typeVersion: 3.4,
							position: [240, 0],
							parameters: {
								mode: 'manual',
								assignments: {
									assignments: [
										{
											id: 'wh-idx',
											name: 'computed',
											type: 'number',
											value: `={{ ($json.body?.seedIndex ?? ${index}) + 1 }}`,
										},
										{
											id: 'wh-ts',
											name: 'stampedAt',
											type: 'string',
											value: '={{ $now.toISO() }}',
										},
									],
								},
								options: {},
							},
						},
					],
					connections: {
						'Scale Webhook Trigger': {
							main: [[{ node: 'Normalize Payload', type: 'main', index: 0 }]],
						},
					},
					settings: { executionOrder: 'v1' },
				},
			};
		}
	}
}
