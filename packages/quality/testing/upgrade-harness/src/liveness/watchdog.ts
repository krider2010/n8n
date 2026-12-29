import type { ExecutionSummary, N8nUpgradeClient } from '../client/types';
import type { CheckOutcome } from '../runner/twin-world';
import {
	buildFiveFieldCronWorkflow,
	buildIntervalScheduleWorkflow,
	buildWebhookLivenessWorkflow,
} from './workflows';

export interface WatchdogWatermark {
	capturedAtIso: string;
	workflowId: string;
	workflowName: string;
	kind: 'interval-schedule' | 'five-field-cron' | 'webhook';
	seenExecutionIds: string[];
	webhookPath?: string;
}

export interface WatchdogSeedState {
	prefix: string;
	watermarks: WatchdogWatermark[];
}

export interface WatchdogVerifyOptions {
	/** Max wait time for interval schedule to produce a fresh post-upgrade execution. */
	intervalTimeoutMs?: number;
	/** Whether to wait up to 70s for the 1-minute 5-field cron to actually fire post-upgrade. */
	waitForFiveFieldCron?: boolean;
	/** Poll interval for execution checks. */
	pollIntervalMs?: number;
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

export function findNewSuccessfulExecutions(
	executions: ExecutionSummary[],
	seenExecutionIds: ReadonlySet<string>,
	notBeforeIso: string,
): ExecutionSummary[] {
	const cutoffMs = Date.parse(notBeforeIso);
	return executions.filter((ex) => {
		if (seenExecutionIds.has(ex.id)) return false;
		if (ex.status !== 'success' && !ex.finished) return false;
		if (ex.status === 'error' || ex.status === 'crashed') return false;
		if (ex.startedAt) {
			const startedMs = Date.parse(ex.startedAt);
			if (!Number.isNaN(startedMs) && !Number.isNaN(cutoffMs) && startedMs < cutoffMs - 2_000) {
				return false;
			}
		}
		return true;
	});
}

/**
 * Trigger Liveness Watchdog.
 *
 * Customers frequently report workflows silently stopping after minor upgrades even though
 * `workflow_entity.active` remains `true`. This watchdog proves real post-upgrade firing by:
 * 1. Seeding and activating interval, 5-field cron, and webhook workflows on Image A.
 * 2. Verifying baseline firing before cutover and recording an execution watermark.
 * 3. After upgrade, asserting fresh post-cutover executions actually arrive and succeed.
 */
export class TriggerLivenessWatchdog {
	private readonly prefix: string;

	constructor(prefix = `wd-${Date.now()}`) {
		this.prefix = prefix;
	}

	async seedAndVerifyBaseline(
		client: N8nUpgradeClient,
		options: { intervalTimeoutMs?: number; pollIntervalMs?: number } = {},
	): Promise<WatchdogSeedState> {
		const intervalTimeoutMs = options.intervalTimeoutMs ?? 20_000;
		const pollIntervalMs = options.pollIntervalMs ?? 500;
		const webhookPath = `${this.prefix}/live-probe`;

		const intervalWf = await client.createWorkflow(buildIntervalScheduleWorkflow(this.prefix));
		await client.activateWorkflow(intervalWf.id, intervalWf.versionId);

		const cronWf = await client.createWorkflow(buildFiveFieldCronWorkflow(this.prefix));
		await client.activateWorkflow(cronWf.id, cronWf.versionId);

		const webhookWf = await client.createWorkflow(
			buildWebhookLivenessWorkflow(this.prefix, webhookPath),
		);
		await client.activateWorkflow(webhookWf.id, webhookWf.versionId);

		// Confirm baseline webhook responds with exact echo.
		const baselineNonce = `baseline-${this.prefix}`;
		const whRes = await client.callWebhook(webhookPath, {
			method: 'POST',
			body: { nonce: baselineNonce },
		});
		if (
			whRes.status !== 200 ||
			(whRes.body as { nonce?: string } | null)?.nonce !== baselineNonce
		) {
			throw new Error(
				`Baseline webhook liveness check failed (status=${whRes.status}, body=${whRes.rawText})`,
			);
		}

		// Confirm baseline interval schedule actually fires at least once on Image A.
		const intervalDeadline = Date.now() + intervalTimeoutMs;
		let intervalExecs: ExecutionSummary[] = [];
		while (Date.now() < intervalDeadline) {
			intervalExecs = await client.listExecutions(intervalWf.id, 20);
			if (intervalExecs.some((ex) => ex.status === 'success' || ex.finished)) {
				break;
			}
			await delay(pollIntervalMs);
		}
		if (!intervalExecs.some((ex) => ex.status === 'success' || ex.finished)) {
			throw new Error(
				`Baseline interval schedule (${intervalWf.id}) did not fire within ${intervalTimeoutMs}ms`,
			);
		}

		return await this.captureWatermarks(client, {
			intervalWfId: intervalWf.id,
			intervalWfName: intervalWf.name,
			cronWfId: cronWf.id,
			cronWfName: cronWf.name,
			webhookWfId: webhookWf.id,
			webhookWfName: webhookWf.name,
			webhookPath,
		});
	}

	async captureWatermarks(
		client: N8nUpgradeClient,
		refs: {
			intervalWfId: string;
			intervalWfName: string;
			cronWfId: string;
			cronWfName: string;
			webhookWfId: string;
			webhookWfName: string;
			webhookPath: string;
		},
	): Promise<WatchdogSeedState> {
		const capturedAtIso = new Date().toISOString();
		const [intervalExecs, cronExecs, webhookExecs] = await Promise.all([
			client.listExecutions(refs.intervalWfId, 50),
			client.listExecutions(refs.cronWfId, 50),
			client.listExecutions(refs.webhookWfId, 50),
		]);

		return {
			prefix: this.prefix,
			watermarks: [
				{
					capturedAtIso,
					workflowId: refs.intervalWfId,
					workflowName: refs.intervalWfName,
					kind: 'interval-schedule',
					seenExecutionIds: intervalExecs.map((e) => e.id),
				},
				{
					capturedAtIso,
					workflowId: refs.cronWfId,
					workflowName: refs.cronWfName,
					kind: 'five-field-cron',
					seenExecutionIds: cronExecs.map((e) => e.id),
				},
				{
					capturedAtIso,
					workflowId: refs.webhookWfId,
					workflowName: refs.webhookWfName,
					kind: 'webhook',
					seenExecutionIds: webhookExecs.map((e) => e.id),
					webhookPath: refs.webhookPath,
				},
			],
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seedState: WatchdogSeedState,
		options: WatchdogVerifyOptions = {},
	): Promise<CheckOutcome[]> {
		const intervalTimeoutMs = options.intervalTimeoutMs ?? 30_000;
		const pollIntervalMs = options.pollIntervalMs ?? 500;
		const waitForFiveFieldCron = options.waitForFiveFieldCron ?? false;
		const outcomes: CheckOutcome[] = [];

		for (const wm of seedState.watermarks) {
			const wf = await client.getWorkflow(wm.workflowId);
			if (!wf.active) {
				outcomes.push({
					name: `liveness:${wm.kind}`,
					passed: false,
					detail: `Workflow ${wm.workflowId} silently became inactive after upgrade`,
				});
				continue;
			}

			if (wm.kind === 'webhook') {
				outcomes.push(await this.verifyWebhookLiveness(client, wm));
			} else if (wm.kind === 'interval-schedule') {
				outcomes.push(
					await this.verifyScheduledLiveness(client, wm, intervalTimeoutMs, pollIntervalMs),
				);
			} else if (wm.kind === 'five-field-cron') {
				if (waitForFiveFieldCron) {
					outcomes.push(await this.verifyScheduledLiveness(client, wm, 75_000, 1_000));
				} else {
					outcomes.push({
						name: 'liveness:five-field-cron:active',
						passed: wf.active,
						detail:
							'Workflow remained active with 5-field cron registered (set waitForFiveFieldCron=true for full 1-minute firing wait)',
					});
				}
			}
		}

		return outcomes;
	}

	private async verifyWebhookLiveness(
		client: N8nUpgradeClient,
		wm: WatchdogWatermark,
	): Promise<CheckOutcome> {
		if (!wm.webhookPath) {
			return {
				name: 'liveness:webhook',
				passed: false,
				detail: 'Missing webhookPath in watermark',
			};
		}
		const nonce = `post-upgrade-${Date.now()}`;
		const res = await client.callWebhook(wm.webhookPath, {
			method: 'POST',
			body: { nonce },
		});
		const body = res.body as { ok?: boolean; nonce?: string } | null;
		const passed = res.status === 200 && body?.ok === true && body?.nonce === nonce;
		return {
			name: 'liveness:webhook',
			passed,
			detail: passed
				? `Webhook responded 200 with echoed nonce ${nonce}`
				: `Expected 200 with nonce=${nonce}, got status=${res.status} body=${res.rawText}`,
			observed: { status: res.status, body },
		};
	}

	private async verifyScheduledLiveness(
		client: N8nUpgradeClient,
		wm: WatchdogWatermark,
		timeoutMs: number,
		pollIntervalMs: number,
	): Promise<CheckOutcome> {
		const seen = new Set(wm.seenExecutionIds);
		const deadline = Date.now() + timeoutMs;
		let fresh: ExecutionSummary[] = [];

		while (Date.now() < deadline) {
			const executions = await client.listExecutions(wm.workflowId, 50);
			fresh = findNewSuccessfulExecutions(executions, seen, wm.capturedAtIso);
			if (fresh.length > 0) {
				break;
			}
			await delay(pollIntervalMs);
		}

		if (fresh.length === 0) {
			return {
				name: `liveness:${wm.kind}`,
				passed: false,
				detail: `Silent stoppage: workflow ${wm.workflowId} stayed active=true but produced 0 new executions within ${timeoutMs}ms after upgrade`,
			};
		}

		return {
			name: `liveness:${wm.kind}`,
			passed: true,
			detail: `Produced ${fresh.length} fresh successful execution(s) after upgrade (first id=${fresh[0]?.id})`,
			observed: { freshExecutionIds: fresh.map((e) => e.id) },
		};
	}
}
