import type { WorkflowDefinition } from '../client/types';

/**
 * High-frequency interval schedule workflow (fires every 3 seconds) to prove the
 * scheduler re-arms and keeps producing executions after an upgrade.
 */
export function buildIntervalScheduleWorkflow(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: liveness-interval-schedule`,
		nodes: [
			{
				id: 'schedule-interval-1',
				name: 'Every 3 Seconds',
				type: 'n8n-nodes-base.scheduleTrigger',
				typeVersion: 1.2,
				position: [0, 0],
				parameters: {
					rule: {
						interval: [{ field: 'seconds', secondsInterval: 3 }],
					},
				},
			},
			{
				id: 'set-interval-1',
				name: 'Stamp Tick',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{
								id: 'tick-kind',
								name: 'kind',
								type: 'string',
								value: 'interval-schedule',
							},
							{
								id: 'tick-ts',
								name: 'firedAt',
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
			'Every 3 Seconds': {
				main: [[{ node: 'Stamp Tick', type: 'main', index: 0 }]],
			},
		},
		settings: { executionOrder: 'v1' },
	};
}

/**
 * 5-field cron workflow (e.g. `* * * * *`) guarding against regressions like n8n 2.32.5
 * where durable scheduling broke standard 5-field cron expressions.
 */
export function buildFiveFieldCronWorkflow(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: liveness-five-field-cron`,
		nodes: [
			{
				id: 'cron-5field-1',
				name: 'Every Minute 5-Field Cron',
				type: 'n8n-nodes-base.scheduleTrigger',
				typeVersion: 1.2,
				position: [0, 0],
				parameters: {
					rule: {
						interval: [{ field: 'cronExpression', expression: '* * * * *' }],
					},
				},
			},
			{
				id: 'set-cron-1',
				name: 'Stamp Cron',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{
								id: 'cron-kind',
								name: 'kind',
								type: 'string',
								value: 'five-field-cron',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Every Minute 5-Field Cron': {
				main: [[{ node: 'Stamp Cron', type: 'main', index: 0 }]],
			},
		},
		settings: { executionOrder: 'v1' },
	};
}

/**
 * Production webhook workflow that echoes payload + static-data counter so the watchdog
 * verifies both routing registration and execution correctness post-upgrade.
 */
export function buildWebhookLivenessWorkflow(
	prefix: string,
	webhookPath: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: liveness-webhook`,
		nodes: [
			{
				id: 'webhook-live-1',
				name: 'Liveness Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `liveness-wh-${prefix}`,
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
				id: 'set-live-1',
				name: 'Echo Probe',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 'probe-ok',
								name: 'ok',
								type: 'boolean',
								value: true,
							},
							{
								id: 'probe-nonce',
								name: 'nonce',
								type: 'string',
								value: '={{ $json.body.nonce }}',
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Liveness Webhook': {
				main: [[{ node: 'Echo Probe', type: 'main', index: 0 }]],
			},
		},
		settings: { executionOrder: 'v1' },
	};
}
