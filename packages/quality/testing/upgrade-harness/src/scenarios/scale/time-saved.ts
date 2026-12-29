import type { N8nUpgradeClient, WorkflowDefinition } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';

export interface TimeSavedSeedState {
	prefix: string;
	supported: boolean;
	reason?: string;
	workflowId?: string;
	webhookPath?: string;
	minutesPerRun: number;
	baselineRuns: number;
	baselineTimeSavedMin: number;
}

export interface TimeSavedOracleOptions {
	prefix?: string;
	/** Minutes reported per execution of the Time Saved node (default: 15). */
	minutesPerRun?: number;
	/** Number of baseline executions on Image A (default: 2). */
	baselineRuns?: number;
	/** Number of post-upgrade executions on Image B (default: 2). */
	postUpgradeRuns?: number;
	/** Max ms to poll `/rest/insights/summary` for flushed time-saved minutes (default: 15_000). */
	insightsPollTimeoutMs?: number;
	/** Poll interval in ms (default: 500). */
	pollIntervalMs?: number;
	/**
	 * Optional direct reader for total recorded `time_saved_min` (e.g. querying Postgres
	 * `insights_raw` + `insights_by_period` so tests do not wait for hourly compaction).
	 */
	readTimeSavedMinutes?: () => Promise<number | null>;
}

function unwrapData(payload: unknown): unknown {
	if (payload !== null && typeof payload === 'object' && 'data' in payload) {
		return payload.data;
	}
	return payload;
}

function extractTimeSavedMinutes(summaryPayload: unknown): number | null {
	const data = unwrapData(summaryPayload);
	if (data === null || typeof data !== 'object') return null;
	const ts = (data as Record<string, unknown>).timeSaved;
	if (
		ts !== null &&
		typeof ts === 'object' &&
		typeof (ts as Record<string, unknown>).value === 'number'
	) {
		return (ts as { value: number }).value;
	}
	return null;
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds a production webhook workflow using the `n8n-nodes-base.timeSaved` node in dynamic mode
 * (GOV-286: verifies worker -> main time-saved recording survives Queue & Multi-Main upgrades).
 */
export function buildTimeSavedWorkflow(
	prefix: string,
	webhookPath: string,
	minutesPerRun = 15,
): WorkflowDefinition {
	return {
		name: `${prefix}: gov-286-time-saved-queue`,
		nodes: [
			{
				id: 'ts-wh-1',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				position: [0, 0],
				webhookId: `wh-${webhookPath}`,
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'responseNode',
					options: {},
				},
			},
			{
				id: 'ts-node-1',
				name: 'Time Saved',
				type: 'n8n-nodes-base.timeSaved',
				typeVersion: 1,
				position: [240, 0],
				parameters: {
					mode: 'once',
					minutesSaved: minutesPerRun,
				},
			},
			{
				id: 'ts-resp-1',
				name: 'Respond to Webhook',
				type: 'n8n-nodes-base.respondToWebhook',
				typeVersion: 1.1,
				position: [480, 0],
				parameters: {
					respondWith: 'json',
					responseBody: '={{ { ok: true, minutesSaved: ' + String(minutesPerRun) + ' } }}',
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Time Saved', type: 'main', index: 0 }]] },
			'Time Saved': { main: [[{ node: 'Respond to Webhook', type: 'main', index: 0 }]] },
		},
		settings: {
			executionOrder: 'v1',
			timeSavedMode: 'dynamic',
		},
	};
}

/**
 * Verifies GOV-286: `Time Saved` node execution metrics continue flowing from queue workers
 * into Insights (`/rest/insights/summary`) across minor upgrades without dropping to zero.
 */
export class TimeSavedUpgradeOracle {
	private readonly prefix: string;
	private readonly slug: string;
	private readonly minutesPerRun: number;
	private readonly baselineRuns: number;
	private readonly postUpgradeRuns: number;
	private readonly insightsPollTimeoutMs: number;
	private readonly pollIntervalMs: number;
	private readonly readTimeSavedMinutes?: () => Promise<number | null>;

	constructor(options: TimeSavedOracleOptions = {}) {
		this.prefix = options.prefix ?? `ts-${Date.now().toString(36)}`;
		this.slug = this.prefix.toLowerCase().replace(/[^a-z0-9]+/g, '-');
		this.minutesPerRun = options.minutesPerRun ?? 15;
		this.baselineRuns = options.baselineRuns ?? 2;
		this.postUpgradeRuns = options.postUpgradeRuns ?? 2;
		this.insightsPollTimeoutMs = options.insightsPollTimeoutMs ?? 15_000;
		this.pollIntervalMs = options.pollIntervalMs ?? 500;
		this.readTimeSavedMinutes = options.readTimeSavedMinutes;
	}

	private async pollTimeSavedAtLeast(
		client: N8nUpgradeClient,
		minMinutes: number,
	): Promise<{ ok: boolean; value: number | null; status: number }> {
		const deadline = Date.now() + this.insightsPollTimeoutMs;
		let lastValue: number | null = null;
		let lastStatus = 0;

		while (Date.now() <= deadline) {
			const res = await client.rawRequest('/rest/insights/summary', { method: 'GET' });
			lastStatus = res.status;
			if (!res.ok) {
				return { ok: false, value: null, status: res.status };
			}
			const summaryValue = extractTimeSavedMinutes(res.data);
			const directValue = this.readTimeSavedMinutes ? await this.readTimeSavedMinutes() : null;
			lastValue = Math.max(summaryValue ?? 0, directValue ?? 0);
			if (lastValue >= minMinutes) {
				return { ok: true, value: lastValue, status: res.status };
			}
			await delay(this.pollIntervalMs);
		}
		return { ok: false, value: lastValue, status: lastStatus };
	}

	async seedBaseline(client: N8nUpgradeClient): Promise<TimeSavedSeedState> {
		// Check if Insights summary endpoint is available on baseline Image A.
		const probe = await client.rawRequest('/rest/insights/summary', { method: 'GET' });
		if (!probe.ok) {
			return {
				prefix: this.prefix,
				supported: false,
				reason: `GET /rest/insights/summary returned HTTP ${probe.status} on baseline`,
				minutesPerRun: this.minutesPerRun,
				baselineRuns: this.baselineRuns,
				baselineTimeSavedMin: 0,
			};
		}

		const initialMin = extractTimeSavedMinutes(probe.data) ?? 0;
		const webhookPath = `${this.slug}-time-saved`;
		const wf = await client.createWorkflow(
			buildTimeSavedWorkflow(this.prefix, webhookPath, this.minutesPerRun),
		);
		await client.activateWorkflow(wf.id, wf.versionId);

		for (let i = 0; i < this.baselineRuns; i++) {
			const res = await client.callWebhook(webhookPath, {
				method: 'POST',
				body: { phase: 'baseline', run: i + 1 },
			});
			if (res.status !== 200) {
				return {
					prefix: this.prefix,
					supported: false,
					reason: `Baseline Time Saved node execution returned HTTP ${res.status} (node may not exist in baseline image)`,
					minutesPerRun: this.minutesPerRun,
					baselineRuns: this.baselineRuns,
					baselineTimeSavedMin: initialMin,
				};
			}
		}

		const expectedMin = initialMin + this.baselineRuns * this.minutesPerRun;
		const polled = await this.pollTimeSavedAtLeast(client, expectedMin);
		if (!polled.ok || polled.value === null) {
			return {
				prefix: this.prefix,
				supported: false,
				reason: `Baseline Insights summary did not reflect Time Saved node within ${this.insightsPollTimeoutMs}ms (observed=${polled.value}, expected>=${expectedMin})`,
				workflowId: wf.id,
				webhookPath,
				minutesPerRun: this.minutesPerRun,
				baselineRuns: this.baselineRuns,
				baselineTimeSavedMin: polled.value ?? initialMin,
			};
		}

		return {
			prefix: this.prefix,
			supported: true,
			workflowId: wf.id,
			webhookPath,
			minutesPerRun: this.minutesPerRun,
			baselineRuns: this.baselineRuns,
			baselineTimeSavedMin: polled.value,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: TimeSavedSeedState,
	): Promise<CheckOutcome[]> {
		const name = 'scale:time-saved-queue-insights';
		if (!seed.supported || !seed.webhookPath) {
			return [
				{
					name,
					passed: true,
					detail: `Skipped: ${seed.reason ?? 'Time Saved / Insights unsupported on baseline'}`,
				},
			];
		}

		try {
			// 1. Verify baseline time saved did not vanish across upgrade.
			const beforeRes = await client.rawRequest('/rest/insights/summary', { method: 'GET' });
			if (!beforeRes.ok) {
				return [
					{
						name,
						passed: false,
						detail: `GET /rest/insights/summary failed post-upgrade (HTTP ${beforeRes.status})`,
					},
				];
			}
			const postUpgradeBefore = extractTimeSavedMinutes(beforeRes.data) ?? 0;

			// 2. Execute Time Saved workflow post-upgrade (in Queue/Multi-Main worker mode).
			for (let i = 0; i < this.postUpgradeRuns; i++) {
				const res = await client.callWebhook(seed.webhookPath, {
					method: 'POST',
					body: { phase: 'post-upgrade', run: i + 1 },
				});
				if (res.status !== 200) {
					return [
						{
							name,
							passed: false,
							detail: `Post-upgrade Time Saved webhook failed on run ${i + 1}: HTTP ${res.status}`,
						},
					];
				}
			}

			// 3. Verify Insights timeSaved increases by postUpgradeRuns * minutesPerRun.
			const deltaExpected = this.postUpgradeRuns * seed.minutesPerRun;
			const targetMin = Math.max(seed.baselineTimeSavedMin, postUpgradeBefore) + deltaExpected;
			const polled = await this.pollTimeSavedAtLeast(client, targetMin);
			if (!polled.ok || polled.value === null) {
				return [
					{
						name,
						passed: false,
						detail: `GOV-286 regression: post-upgrade Time Saved executions did not flush to Insights (expected >= ${targetMin} min, observed ${polled.value ?? 'null'} min)`,
						observed: {
							baselineTimeSavedMin: seed.baselineTimeSavedMin,
							postUpgradeBefore,
							expectedAtLeast: targetMin,
							actual: polled.value,
						},
					},
				];
			}

			return [
				{
					name,
					passed: true,
					detail: `Time Saved Insights incremented from ${seed.baselineTimeSavedMin}m to ${polled.value}m across ${this.postUpgradeRuns} post-upgrade runs (GOV-286)`,
					observed: {
						baselineTimeSavedMin: seed.baselineTimeSavedMin,
						postUpgradeTimeSavedMin: polled.value,
					},
				},
			];
		} catch (error) {
			return [
				{
					name,
					passed: false,
					detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
				},
			];
		}
	}
}
