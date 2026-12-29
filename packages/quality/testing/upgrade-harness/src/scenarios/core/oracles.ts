import type { ExecutionSummary, N8nUpgradeClient } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';
import { diffJson, formatJsonDiff } from './diff';
import {
	buildCodeErrorBranchWorkflow,
	buildDurableWaitWorkflow,
	buildStaticDataCounterWorkflow,
	buildVersionSplitWorkflowV1,
	buildVersionSplitWorkflowV2,
	buildWebhookTransformWorkflow,
	DURABLE_WAIT_FINAL_MARKER,
	type DurableWaitResumeMode,
	VERSION_SPLIT_DRAFT_MARKER,
	VERSION_SPLIT_PUBLISHED_MARKER,
	WEBHOOK_TRANSFORM_EXPECTED,
	WEBHOOK_TRANSFORM_INPUT,
} from './workflows';

const STATIC_DATA_SEED_VALUE = 40;
const STATIC_DATA_BASELINE_COUNT = STATIC_DATA_SEED_VALUE + 1;
const CODE_ERROR_BRANCH_FIELDS = ['first_default', 'first_1', 'json_error', 'pass_first'] as const;

export interface SeededWorkflowInfo {
	workflowId: string;
	workflowName: string;
	webhookPath: string;
	baselineStatus: number;
	baselineBody: unknown;
	executionId?: string;
}

export interface StaticDataCounterSeedInfo extends SeededWorkflowInfo {
	seedValue: number;
	baselineCount: number;
}

export interface VersionSplitSeedInfo extends SeededWorkflowInfo {
	publishedVersionId?: string;
	draftVersionId?: string;
	publishedMarker: string;
	draftMarker: string;
	draftManualExecutionId?: string;
}

export interface DurableWaitSeedInfo extends SeededWorkflowInfo {
	resumeMode: DurableWaitResumeMode;
}

export interface HistoricalExecutionSnapshot {
	executionId: string;
	workflowId: string;
	scenario: string;
	workflowName: string;
}

export interface CoreSeedState {
	prefix: string;
	seededAtIso: string;
	webhookTransform: SeededWorkflowInfo;
	codeErrorBranch: SeededWorkflowInfo;
	staticDataCounter: StaticDataCounterSeedInfo;
	versionSplit: VersionSplitSeedInfo;
	durableWait: DurableWaitSeedInfo;
	historicalExecutions: HistoricalExecutionSnapshot[];
}

export interface CoreUpgradeSuiteOptions {
	prefix?: string;
	durableWaitMode?: DurableWaitResumeMode;
	durableWaitSeconds?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSlug(prefix: string): string {
	return prefix
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function pickLatestExecution(executions: ExecutionSummary[]): ExecutionSummary | undefined {
	if (executions.length === 0) {
		return undefined;
	}
	return [...executions].sort((a, b) => {
		const aTime = a.startedAt ? Date.parse(a.startedAt) : 0;
		const bTime = b.startedAt ? Date.parse(b.startedAt) : 0;
		if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && bTime !== aTime) {
			return bTime - aTime;
		}
		return String(b.id).localeCompare(String(a.id));
	})[0];
}

function evaluateErrorBranchBody(
	body: unknown,
	baselineBody?: unknown,
): { ok: boolean; errors: string[] } {
	if (!isRecord(body)) {
		return {
			ok: false,
			errors: [`Expected JSON object response, got ${JSON.stringify(body)}`],
		};
	}

	const errors: string[] = [];
	const baselineObj = isRecord(baselineBody) ? baselineBody : undefined;

	const fieldsToCheck: string[] = CODE_ERROR_BRANCH_FIELDS.filter(
		(field) => field in body || (baselineObj !== undefined && field in baselineObj),
	);

	if (fieldsToCheck.length === 0 && baselineObj !== undefined) {
		for (const [key, val] of Object.entries(baselineObj)) {
			if (typeof val === 'string' && val.toLowerCase().includes('boom')) {
				fieldsToCheck.push(key);
			}
		}
	}

	if (fieldsToCheck.length === 0) {
		fieldsToCheck.push(...CODE_ERROR_BRANCH_FIELDS);
	}

	for (const field of fieldsToCheck) {
		const val = body[field];
		if (typeof val !== 'string' || !val.toLowerCase().includes('boom')) {
			errors.push(
				`Field "${field}" expected error string containing "boom", got ${JSON.stringify(val)}`,
			);
		}
	}

	if ('try_catch' in body || (baselineObj !== undefined && 'try_catch' in baselineObj)) {
		if (body.try_catch !== 'OK') {
			errors.push(`Field "try_catch" expected "OK", got ${JSON.stringify(body.try_catch)}`);
		}
	}

	return { ok: errors.length === 0, errors };
}

/**
 * Layer 1 Core Upgrade Suite (Workflows, Engine & Durable State).
 *
 * Seeds high-signal 2.x regression oracles on Image A, records baseline payloads and
 * historical execution IDs, and verifies differential preservation post-upgrade:
 * - `core:webhook-transform` (exact JSON diff against baseline)
 * - `core:code-error-branch` (#44333 guard: `"boom"`, never `null`)
 * - `core:static-data-continuity` (empty call increments `41 -> 42`, never resets to `1`)
 * - `core:version-split` (production webhook serves published V1, never unpublished draft V2)
 * - `core:durable-wait` (Wait workflow continues to resume and emit final marker)
 * - `core:historical-execution-readback` (pre-upgrade executions remain readable with intact `workflowData`)
 */
export class CoreUpgradeSuite {
	private readonly prefix: string;
	private readonly slug: string;
	private readonly durableWaitMode: DurableWaitResumeMode;
	private readonly durableWaitSeconds: number;

	constructor(options: CoreUpgradeSuiteOptions = {}) {
		this.prefix = options.prefix ?? `upgrade-core-${Date.now()}`;
		this.slug = sanitizeSlug(this.prefix) || 'upgrade-core';
		this.durableWaitMode = options.durableWaitMode ?? 'timeInterval';
		this.durableWaitSeconds = options.durableWaitSeconds ?? 1;
	}

	async seedBaseline(client: N8nUpgradeClient): Promise<CoreSeedState> {
		const historicalExecutions: HistoricalExecutionSnapshot[] = [];

		// 1. Webhook transform
		const transformPath = `${this.slug}-webhook-transform`;
		const transformDef = buildWebhookTransformWorkflow(this.prefix, transformPath);
		const transformCreated = await client.createWorkflow(transformDef);
		await client.activateWorkflow(transformCreated.id, transformCreated.versionId);
		const transformRes = await client.callWebhook(transformPath, {
			method: 'POST',
			body: WEBHOOK_TRANSFORM_INPUT,
		});
		if (transformRes.status !== 200) {
			throw new Error(
				`Baseline webhook-transform failed with HTTP ${transformRes.status}: ${transformRes.rawText}`,
			);
		}
		const transformDiffs = diffJson(WEBHOOK_TRANSFORM_EXPECTED, transformRes.body);
		if (transformDiffs.length > 0) {
			throw new Error(
				`Baseline webhook-transform response mismatch: ${formatJsonDiff(transformDiffs)}`,
			);
		}
		const transformExec = pickLatestExecution(await client.listExecutions(transformCreated.id, 10));
		if (transformExec) {
			historicalExecutions.push({
				executionId: transformExec.id,
				workflowId: transformCreated.id,
				scenario: 'webhook-transform',
				workflowName: transformDef.name,
			});
		}

		// 2. Code error branch (#44333)
		const errorPath = `${this.slug}-code-error-branch`;
		const errorDef = buildCodeErrorBranchWorkflow(this.prefix, errorPath);
		const errorCreated = await client.createWorkflow(errorDef);
		await client.activateWorkflow(errorCreated.id, errorCreated.versionId);
		const errorRes = await client.callWebhook(errorPath, {
			method: 'POST',
			body: {},
		});
		if (errorRes.status !== 200) {
			throw new Error(
				`Baseline code-error-branch failed with HTTP ${errorRes.status}: ${errorRes.rawText}`,
			);
		}
		const errorCheck = evaluateErrorBranchBody(errorRes.body);
		if (!errorCheck.ok) {
			throw new Error(
				`Baseline code-error-branch failed assertion: ${errorCheck.errors.join('; ')}`,
			);
		}
		const errorExec = pickLatestExecution(await client.listExecutions(errorCreated.id, 10));
		if (errorExec) {
			historicalExecutions.push({
				executionId: errorExec.id,
				workflowId: errorCreated.id,
				scenario: 'code-error-branch',
				workflowName: errorDef.name,
			});
		}

		// 3. Static data counter (seed 40 -> baseline 41; post-upgrade empty call must return 42)
		const counterPath = `${this.slug}-static-data-counter`;
		const counterDef = buildStaticDataCounterWorkflow(this.prefix, counterPath);
		const counterCreated = await client.createWorkflow(counterDef);
		await client.activateWorkflow(counterCreated.id, counterCreated.versionId);
		const counterRes = await client.callWebhook(counterPath, {
			method: 'POST',
			body: { seed: STATIC_DATA_SEED_VALUE },
		});
		if (counterRes.status !== 200) {
			throw new Error(
				`Baseline static-data-counter failed with HTTP ${counterRes.status}: ${counterRes.rawText}`,
			);
		}
		const baselineCount = isRecord(counterRes.body) ? counterRes.body.count : undefined;
		if (baselineCount !== STATIC_DATA_BASELINE_COUNT) {
			throw new Error(
				`Baseline static-data-counter expected count=${STATIC_DATA_BASELINE_COUNT}, got ${JSON.stringify(counterRes.body)}`,
			);
		}
		const counterExec = pickLatestExecution(await client.listExecutions(counterCreated.id, 10));
		if (counterExec) {
			historicalExecutions.push({
				executionId: counterExec.id,
				workflowId: counterCreated.id,
				scenario: 'static-data-counter',
				workflowName: counterDef.name,
			});
		}

		// 4. Published V1 vs unpublished draft V2 version split
		const vsplitPath = `${this.slug}-version-split`;
		const vsplitV1Def = buildVersionSplitWorkflowV1(this.prefix, vsplitPath);
		const vsplitCreated = await client.createWorkflow(vsplitV1Def);
		const vsplitActivated = await client.activateWorkflow(
			vsplitCreated.id,
			vsplitCreated.versionId,
		);
		const publishedVersionId =
			vsplitActivated.activeVersionId ?? vsplitActivated.versionId ?? vsplitCreated.versionId;

		const vsplitProdBeforeDraft = await client.callWebhook(vsplitPath, {
			method: 'POST',
			body: {},
		});
		if (vsplitProdBeforeDraft.status !== 200) {
			throw new Error(
				`Baseline version-split V1 webhook failed with HTTP ${vsplitProdBeforeDraft.status}: ${vsplitProdBeforeDraft.rawText}`,
			);
		}
		const v1Marker = isRecord(vsplitProdBeforeDraft.body)
			? vsplitProdBeforeDraft.body.marker
			: undefined;
		if (v1Marker !== VERSION_SPLIT_PUBLISHED_MARKER) {
			throw new Error(
				`Baseline version-split V1 expected marker="${VERSION_SPLIT_PUBLISHED_MARKER}", got ${JSON.stringify(vsplitProdBeforeDraft.body)}`,
			);
		}
		const vsplitExec = pickLatestExecution(await client.listExecutions(vsplitCreated.id, 10));
		if (vsplitExec) {
			historicalExecutions.push({
				executionId: vsplitExec.id,
				workflowId: vsplitCreated.id,
				scenario: 'version-split',
				workflowName: vsplitV1Def.name,
			});
		}

		// Save unpublished draft V2 without calling activateWorkflow
		const vsplitV2Def = buildVersionSplitWorkflowV2(this.prefix, vsplitPath);
		const vsplitDraft = await client.updateWorkflow(vsplitCreated.id, {
			nodes: vsplitV2Def.nodes,
			connections: vsplitV2Def.connections,
			settings: vsplitV2Def.settings,
		});
		const draftVersionId = vsplitDraft.versionId;

		// Confirm production webhook still serves V1 after draft V2 is saved
		const vsplitProdAfterDraft = await client.callWebhook(vsplitPath, {
			method: 'POST',
			body: {},
		});
		const postDraftMarker = isRecord(vsplitProdAfterDraft.body)
			? vsplitProdAfterDraft.body.marker
			: undefined;
		if (vsplitProdAfterDraft.status !== 200 || postDraftMarker !== VERSION_SPLIT_PUBLISHED_MARKER) {
			throw new Error(
				`Baseline version-split leaked draft before upgrade: status=${vsplitProdAfterDraft.status}, body=${JSON.stringify(vsplitProdAfterDraft.body)}`,
			);
		}

		// Trigger manual execution of draft V2 on Image A
		let draftManualExecutionId: string | undefined;
		try {
			const manualRes = await client.runWorkflowManually(vsplitDraft);
			draftManualExecutionId = manualRes.executionId;
		} catch {
			// Manual run may require specific trigger payload on some builds; production split remains primary oracle.
		}

		// 5. Durable Wait
		const waitPath = `${this.slug}-durable-wait`;
		const waitDef = buildDurableWaitWorkflow(this.prefix, waitPath, {
			resumeMode: this.durableWaitMode,
			waitSeconds: this.durableWaitSeconds,
		});
		const waitCreated = await client.createWorkflow(waitDef);
		await client.activateWorkflow(waitCreated.id, waitCreated.versionId);
		const waitRes = await client.callWebhook(waitPath, {
			method: 'POST',
			body: {},
		});
		if (waitRes.status !== 200) {
			throw new Error(
				`Baseline durable-wait failed with HTTP ${waitRes.status}: ${waitRes.rawText}`,
			);
		}
		if (this.durableWaitMode === 'timeInterval') {
			const expectedWaitBody = { marker: DURABLE_WAIT_FINAL_MARKER, resumed: true };
			const waitDiffs = diffJson(expectedWaitBody, waitRes.body);
			if (waitDiffs.length > 0) {
				throw new Error(`Baseline durable-wait response mismatch: ${formatJsonDiff(waitDiffs)}`);
			}
		}
		const waitExec = pickLatestExecution(await client.listExecutions(waitCreated.id, 10));
		if (waitExec && this.durableWaitMode === 'timeInterval') {
			historicalExecutions.push({
				executionId: waitExec.id,
				workflowId: waitCreated.id,
				scenario: 'durable-wait',
				workflowName: waitDef.name,
			});
		}

		return {
			prefix: this.prefix,
			seededAtIso: new Date().toISOString(),
			webhookTransform: {
				workflowId: transformCreated.id,
				workflowName: transformDef.name,
				webhookPath: transformPath,
				baselineStatus: transformRes.status,
				baselineBody: transformRes.body,
				executionId: transformExec?.id,
			},
			codeErrorBranch: {
				workflowId: errorCreated.id,
				workflowName: errorDef.name,
				webhookPath: errorPath,
				baselineStatus: errorRes.status,
				baselineBody: errorRes.body,
				executionId: errorExec?.id,
			},
			staticDataCounter: {
				workflowId: counterCreated.id,
				workflowName: counterDef.name,
				webhookPath: counterPath,
				baselineStatus: counterRes.status,
				baselineBody: counterRes.body,
				executionId: counterExec?.id,
				seedValue: STATIC_DATA_SEED_VALUE,
				baselineCount: STATIC_DATA_BASELINE_COUNT,
			},
			versionSplit: {
				workflowId: vsplitCreated.id,
				workflowName: vsplitV1Def.name,
				webhookPath: vsplitPath,
				baselineStatus: vsplitProdAfterDraft.status,
				baselineBody: vsplitProdAfterDraft.body,
				executionId: vsplitExec?.id,
				publishedVersionId,
				draftVersionId,
				publishedMarker: VERSION_SPLIT_PUBLISHED_MARKER,
				draftMarker: VERSION_SPLIT_DRAFT_MARKER,
				draftManualExecutionId,
			},
			durableWait: {
				workflowId: waitCreated.id,
				workflowName: waitDef.name,
				webhookPath: waitPath,
				baselineStatus: waitRes.status,
				baselineBody: waitRes.body,
				executionId: waitExec?.id,
				resumeMode: this.durableWaitMode,
			},
			historicalExecutions,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome[]> {
		const outcomes: CheckOutcome[] = [];
		outcomes.push(await this.verifyWebhookTransform(client, seedState));
		outcomes.push(await this.verifyCodeErrorBranch(client, seedState));
		outcomes.push(await this.verifyStaticDataContinuity(client, seedState));
		outcomes.push(await this.verifyVersionSplit(client, seedState));
		outcomes.push(await this.verifyDurableWait(client, seedState));
		outcomes.push(await this.verifyHistoricalExecutionReadback(client, seedState));
		return outcomes;
	}

	private async verifyWebhookTransform(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:webhook-transform';
		try {
			const res = await client.callWebhook(seedState.webhookTransform.webhookPath, {
				method: 'POST',
				body: WEBHOOK_TRANSFORM_INPUT,
			});
			if (res.status !== seedState.webhookTransform.baselineStatus) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP ${seedState.webhookTransform.baselineStatus}, got ${res.status}: ${res.rawText}`,
					observed: { status: res.status, body: res.body },
				};
			}

			const diffs = diffJson(seedState.webhookTransform.baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Response drifted from baseline: ${formatJsonDiff(diffs)}`,
					observed: { status: res.status, body: res.body, diffs },
				};
			}

			return {
				name,
				passed: true,
				detail: 'Webhook transform output matches baseline exactly',
				observed: { status: res.status, body: res.body },
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Unexpected error calling webhook-transform: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyCodeErrorBranch(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:code-error-branch';
		try {
			const res = await client.callWebhook(seedState.codeErrorBranch.webhookPath, {
				method: 'POST',
				body: {},
			});
			if (res.status !== 200) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP 200 from error branch webhook, got ${res.status}: ${res.rawText}`,
					observed: { status: res.status, body: res.body },
				};
			}

			const evaluation = evaluateErrorBranchBody(res.body, seedState.codeErrorBranch.baselineBody);
			const diffs = diffJson(seedState.codeErrorBranch.baselineBody, res.body);

			if (!evaluation.ok) {
				return {
					name,
					passed: false,
					detail: `Code error-branch regression (#44333): ${evaluation.errors.join('; ')}`,
					observed: { status: res.status, body: res.body, diffs },
				};
			}

			return {
				name,
				passed: true,
				detail: 'Code node error branch preserved "boom" error string across downstream nodes',
				observed: { status: res.status, body: res.body, diffs },
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Unexpected error calling code-error-branch: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyStaticDataContinuity(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:static-data-continuity';
		const expectedCount = seedState.staticDataCounter.baselineCount + 1;
		try {
			const res = await client.callWebhook(seedState.staticDataCounter.webhookPath, {
				method: 'POST',
				body: {},
			});
			if (res.status !== 200) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP 200 from static-data-counter webhook, got ${res.status}: ${res.rawText}`,
					observed: { status: res.status, body: res.body },
				};
			}

			const observedCount = isRecord(res.body) ? res.body.count : undefined;
			if (observedCount !== expectedCount) {
				const resetHint =
					typeof observedCount === 'number' && observedCount <= 1
						? ' (workflow staticData reset after upgrade)'
						: '';
				return {
					name,
					passed: false,
					detail: `Expected persisted static data count=${expectedCount}, got ${JSON.stringify(observedCount)}${resetHint}`,
					observed: { status: res.status, body: res.body, expectedCount, observedCount },
				};
			}

			return {
				name,
				passed: true,
				detail: `Static data persisted across upgrade (${seedState.staticDataCounter.baselineCount} -> ${observedCount})`,
				observed: { status: res.status, body: res.body },
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Unexpected error calling static-data-counter: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyVersionSplit(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:version-split';
		const { workflowId, webhookPath, publishedMarker, draftMarker, publishedVersionId } =
			seedState.versionSplit;

		try {
			const res = await client.callWebhook(webhookPath, {
				method: 'POST',
				body: {},
			});
			if (res.status !== 200) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP 200 from version-split webhook, got ${res.status}: ${res.rawText}`,
					observed: { status: res.status, body: res.body },
				};
			}

			const observedMarker = isRecord(res.body) ? res.body.marker : undefined;
			if (observedMarker !== publishedMarker) {
				const leakageHint =
					observedMarker === draftMarker
						? ` (unpublished draft "${draftMarker}" leaked to production webhook)`
						: '';
				return {
					name,
					passed: false,
					detail: `Production webhook expected published marker "${publishedMarker}", got ${JSON.stringify(observedMarker)}${leakageHint}`,
					observed: { status: res.status, body: res.body, observedMarker },
				};
			}

			const workflow = await client.getWorkflow(workflowId);
			if (!workflow.active) {
				return {
					name,
					passed: false,
					detail: `Version-split workflow ${workflowId} is no longer active after upgrade`,
					observed: { active: workflow.active, activeVersionId: workflow.activeVersionId },
				};
			}
			if (
				publishedVersionId &&
				workflow.activeVersionId &&
				workflow.activeVersionId !== publishedVersionId
			) {
				return {
					name,
					passed: false,
					detail: `Published activeVersionId drifted from "${publishedVersionId}" to "${workflow.activeVersionId}"`,
					observed: {
						expectedActiveVersionId: publishedVersionId,
						actualActiveVersionId: workflow.activeVersionId,
						versionId: workflow.versionId,
					},
				};
			}

			return {
				name,
				passed: true,
				detail: `Production webhook preserved published marker "${publishedMarker}" without leaking draft "${draftMarker}"`,
				observed: {
					status: res.status,
					body: res.body,
					activeVersionId: workflow.activeVersionId,
					versionId: workflow.versionId,
				},
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Unexpected error verifying version-split: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyDurableWait(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:durable-wait';
		const { webhookPath, resumeMode, baselineBody, executionId } = seedState.durableWait;
		try {
			if (resumeMode === 'webhook' && executionId) {
				const detail = await client.getExecution(executionId);
				const survived = detail.status === 'waiting' || detail.status === 'success';
				if (!survived) {
					return {
						name,
						passed: false,
						detail: `In-flight durable wait execution ${executionId} entered unexpected status "${detail.status}" after upgrade`,
						observed: { executionId, status: detail.status },
					};
				}
				return {
					name,
					passed: true,
					detail: `In-flight durable wait execution ${executionId} survived upgrade with status "${detail.status}"`,
					observed: { executionId, status: detail.status },
				};
			}

			const res = await client.callWebhook(webhookPath, {
				method: 'POST',
				body: {},
			});
			if (res.status !== 200) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP 200 from durable-wait webhook, got ${res.status}: ${res.rawText}`,
					observed: { status: res.status, body: res.body },
				};
			}

			const diffs = diffJson(baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Durable wait output drifted from baseline: ${formatJsonDiff(diffs)}`,
					observed: { status: res.status, body: res.body, diffs },
				};
			}

			return {
				name,
				passed: true,
				detail: `Durable wait completed and returned marker "${DURABLE_WAIT_FINAL_MARKER}"`,
				observed: { status: res.status, body: res.body },
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Unexpected error verifying durable-wait: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyHistoricalExecutionReadback(
		client: N8nUpgradeClient,
		seedState: CoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:historical-execution-readback';
		if (seedState.historicalExecutions.length === 0) {
			return {
				name,
				passed: false,
				detail: 'No pre-upgrade historical execution IDs were recorded during baseline seeding',
			};
		}

		const failures: string[] = [];
		const verifiedIds: string[] = [];

		for (const snapshot of seedState.historicalExecutions) {
			try {
				const detail = await client.getExecution(snapshot.executionId);
				if (String(detail.id) !== String(snapshot.executionId)) {
					failures.push(
						`${snapshot.scenario} (${snapshot.executionId}): returned mismatched id=${detail.id}`,
					);
					continue;
				}
				if (detail.workflowId !== snapshot.workflowId) {
					failures.push(
						`${snapshot.scenario} (${snapshot.executionId}): workflowId drifted (${detail.workflowId} !== ${snapshot.workflowId})`,
					);
					continue;
				}
				if (detail.status !== 'success') {
					failures.push(
						`${snapshot.scenario} (${snapshot.executionId}): expected status="success", got "${detail.status}"`,
					);
					continue;
				}
				if (
					!detail.workflowData ||
					!Array.isArray(detail.workflowData.nodes) ||
					detail.workflowData.nodes.length === 0
				) {
					failures.push(
						`${snapshot.scenario} (${snapshot.executionId}): missing or empty workflowData snapshot`,
					);
					continue;
				}
				if (snapshot.workflowName && detail.workflowData.name !== snapshot.workflowName) {
					failures.push(
						`${snapshot.scenario} (${snapshot.executionId}): workflowData.name drifted (${JSON.stringify(detail.workflowData.name)} !== ${JSON.stringify(snapshot.workflowName)})`,
					);
					continue;
				}
				verifiedIds.push(snapshot.executionId);
			} catch (error) {
				failures.push(
					`${snapshot.scenario} (${snapshot.executionId}): readback failed (${error instanceof Error ? error.message : String(error)})`,
				);
			}
		}

		if (failures.length > 0) {
			return {
				name,
				passed: false,
				detail: `Historical execution readback failures: ${failures.join('; ')}`,
				observed: { verifiedIds, failures },
			};
		}

		return {
			name,
			passed: true,
			detail: `Verified ${verifiedIds.length} pre-upgrade execution(s) with status="success" and intact workflowData`,
			observed: { verifiedIds },
		};
	}
}
