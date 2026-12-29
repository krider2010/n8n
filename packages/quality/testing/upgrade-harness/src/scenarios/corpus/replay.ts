import type { N8nUpgradeClient, WorkflowRecord } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';
import { diffJson, formatJsonDiff } from '../core/diff';
import {
	CURATED_OFFLINE_CLI_FIXTURES,
	loadOfflineWorkflowFixtures,
	type CorpusWorkflowEntry,
} from './cli-fixtures';
import { generateGrammarCorpus, type GrammarArchetypeKind } from './grammar-generator';
import {
	extractNormalizedExecutionOutput,
	type ExtractRunOutputOptions,
	type NormalizedExecutionSnapshot,
} from './normalize';

export interface SeededCorpusItem {
	id: string;
	source: CorpusWorkflowEntry['source'];
	name: string;
	workflowId: string;
	nodeTypes: string[];
	baselineSupported: boolean;
	skipReason?: string;
	baselineSnapshot?: NormalizedExecutionSnapshot;
}

export interface CorpusSeedState {
	prefix: string;
	seededAtIso: string;
	items: SeededCorpusItem[];
}

export interface CorpusReplaySuiteOptions {
	prefix?: string;
	/** Include curated offline CLI workflow fixtures from Playwright tests (default: true). */
	includeCliFixtures?: boolean;
	/** Override CLI workflows directory. */
	cliFixturesDir?: string;
	/** Override explicit CLI fixture filenames (default: `CURATED_OFFLINE_CLI_FIXTURES`). */
	cliFixtureFiles?: readonly string[];
	/** Optional extra directory of custom workflow JSON fixtures (or `UPGRADE_CORPUS_DIR` env). */
	customFixtureDir?: string;
	/** Include deterministic grammar-generated workflows (default: true). */
	includeGrammar?: boolean;
	/** Seed for deterministic grammar generator (default: 202601 or `UPGRADE_GRAMMAR_SEED`). */
	grammarSeed?: number;
	/** Number of grammar workflows to generate (default: 8 or `UPGRADE_GRAMMAR_COUNT`). */
	grammarCount?: number;
	/** Optional subset of grammar archetypes. */
	grammarKinds?: readonly GrammarArchetypeKind[];
	/** Max ms to wait for manual execution to finish (default: 15_000). */
	executionTimeoutMs?: number;
	/** Poll interval in ms (default: 200). */
	pollIntervalMs?: number;
	/** Output normalization options. */
	normalizeOptions?: ExtractRunOutputOptions;
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeAndCaptureSnapshot(
	client: N8nUpgradeClient,
	workflow: WorkflowRecord,
	timeoutMs: number,
	pollIntervalMs: number,
	normalizeOptions?: ExtractRunOutputOptions,
): Promise<{ ok: true; snapshot: NormalizedExecutionSnapshot } | { ok: false; error: string }> {
	const run = await client.runWorkflowManually(workflow);
	if (run.status < 200 || run.status >= 300) {
		return { ok: false, error: `Manual run HTTP ${run.status}` };
	}

	let executionId = run.executionId;
	const deadline = Date.now() + timeoutMs;

	while (!executionId && Date.now() <= deadline) {
		const list = await client.listExecutions(workflow.id, 5);
		if (list.length > 0 && list[0]?.id) {
			executionId = list[0].id;
			break;
		}
		await delay(pollIntervalMs);
	}

	if (!executionId) {
		return { ok: false, error: 'Manual run returned no executionId and no execution appeared' };
	}

	while (Date.now() <= deadline) {
		const detail = await client.getExecution(executionId);
		if (
			detail.finished ||
			detail.status === 'success' ||
			detail.status === 'error' ||
			detail.status === 'crashed'
		) {
			return {
				ok: true,
				snapshot: extractNormalizedExecutionOutput(detail, normalizeOptions),
			};
		}
		await delay(pollIntervalMs);
	}

	return { ok: false, error: `Execution ${executionId} did not finish within ${timeoutMs}ms` };
}

/**
 * Layer 1B/1C Broader Node & Expression Corpus Replay Suite.
 *
 * Seeds curated offline Playwright CLI workflow fixtures + deterministic grammar-generated
 * workflows (expressions, branches, switches, loops, merges, item pipelines) on Image A,
 * captures normalized per-node execution outputs, then replays every workflow after upgrade
 * and diffs outputs identically across A->A (control) and A->B (candidate).
 */
export class CorpusReplaySuite {
	private readonly prefix: string;
	private readonly options: CorpusReplaySuiteOptions;
	private readonly executionTimeoutMs: number;
	private readonly pollIntervalMs: number;

	constructor(options: CorpusReplaySuiteOptions = {}) {
		this.prefix = options.prefix ?? `corpus-${Date.now().toString(36)}`;
		this.options = options;
		this.executionTimeoutMs = options.executionTimeoutMs ?? 15_000;
		this.pollIntervalMs = options.pollIntervalMs ?? 200;
	}

	/** Builds the full ordered list of corpus entries without making any network calls. */
	buildCorpusEntries(): CorpusWorkflowEntry[] {
		const entries: CorpusWorkflowEntry[] = [];

		if (this.options.includeCliFixtures ?? true) {
			entries.push(
				...loadOfflineWorkflowFixtures({
					dir: this.options.cliFixturesDir,
					files: this.options.cliFixtureFiles ?? CURATED_OFFLINE_CLI_FIXTURES,
					prefix: this.prefix,
					source: 'cli-fixture',
				}),
			);
		}

		const customDir = this.options.customFixtureDir ?? process.env.UPGRADE_CORPUS_DIR;
		if (customDir) {
			entries.push(
				...loadOfflineWorkflowFixtures({
					dir: customDir,
					prefix: this.prefix,
					source: 'custom-fixture',
				}),
			);
		}

		if (this.options.includeGrammar ?? true) {
			const envSeed = process.env.UPGRADE_GRAMMAR_SEED
				? Number.parseInt(process.env.UPGRADE_GRAMMAR_SEED, 10)
				: undefined;
			const envCount = process.env.UPGRADE_GRAMMAR_COUNT
				? Number.parseInt(process.env.UPGRADE_GRAMMAR_COUNT, 10)
				: undefined;

			entries.push(
				...generateGrammarCorpus({
					seed: this.options.grammarSeed ?? (Number.isFinite(envSeed) ? envSeed : 202601),
					count: this.options.grammarCount ?? (Number.isFinite(envCount) ? envCount : 8),
					kinds: this.options.grammarKinds,
					prefix: this.prefix,
				}),
			);
		}

		return entries;
	}

	async seedBaseline(client: N8nUpgradeClient): Promise<CorpusSeedState> {
		const entries = this.buildCorpusEntries();
		const items: SeededCorpusItem[] = [];

		for (const entry of entries) {
			try {
				const record = await client.createWorkflow(entry.definition);
				const captured = await executeAndCaptureSnapshot(
					client,
					record,
					this.executionTimeoutMs,
					this.pollIntervalMs,
					this.options.normalizeOptions,
				);

				if (!captured.ok) {
					items.push({
						id: entry.id,
						source: entry.source,
						name: entry.name,
						workflowId: record.id,
						nodeTypes: entry.nodeTypes,
						baselineSupported: false,
						skipReason: `Baseline execution failed: ${captured.error}`,
					});
					continue;
				}

				if (captured.snapshot.status !== 'success') {
					items.push({
						id: entry.id,
						source: entry.source,
						name: entry.name,
						workflowId: record.id,
						nodeTypes: entry.nodeTypes,
						baselineSupported: false,
						skipReason: `Baseline status was "${captured.snapshot.status}"${captured.snapshot.errorMessage ? `: ${captured.snapshot.errorMessage}` : ''}`,
					});
					continue;
				}

				items.push({
					id: entry.id,
					source: entry.source,
					name: entry.name,
					workflowId: record.id,
					nodeTypes: entry.nodeTypes,
					baselineSupported: true,
					baselineSnapshot: captured.snapshot,
				});
			} catch (error) {
				items.push({
					id: entry.id,
					source: entry.source,
					name: entry.name,
					workflowId: '',
					nodeTypes: entry.nodeTypes,
					baselineSupported: false,
					skipReason: `Baseline import threw: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}

		return {
			prefix: this.prefix,
			seededAtIso: new Date().toISOString(),
			items,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: CorpusSeedState,
	): Promise<CheckOutcome[]> {
		const outcomes: CheckOutcome[] = [];

		for (const item of seed.items) {
			const checkName = `corpus:${item.id}`;
			if (!item.baselineSupported || !item.baselineSnapshot || !item.workflowId) {
				outcomes.push({
					name: checkName,
					passed: true,
					detail: `Skipped: ${item.skipReason ?? 'unsupported on baseline image'}`,
				});
				continue;
			}

			try {
				const wf = await client.getWorkflow(item.workflowId);
				const captured = await executeAndCaptureSnapshot(
					client,
					wf,
					this.executionTimeoutMs,
					this.pollIntervalMs,
					this.options.normalizeOptions,
				);

				if (!captured.ok) {
					outcomes.push({
						name: checkName,
						passed: false,
						detail: `Post-upgrade replay failed for "${item.name}": ${captured.error}`,
					});
					continue;
				}

				if (captured.snapshot.status !== 'success') {
					outcomes.push({
						name: checkName,
						passed: false,
						detail: `Post-upgrade status changed from "success" to "${captured.snapshot.status}"${captured.snapshot.errorMessage ? ` (${captured.snapshot.errorMessage})` : ''}`,
						observed: captured.snapshot,
					});
					continue;
				}

				const diffs = diffJson(item.baselineSnapshot.nodes, captured.snapshot.nodes);
				if (diffs.length > 0) {
					outcomes.push({
						name: checkName,
						passed: false,
						detail: `Output drifted on "${item.name}" (${diffs.length} diff(s)): ${formatJsonDiff(diffs)}`,
						observed: {
							baselineNodes: Object.keys(item.baselineSnapshot.nodes),
							actualNodes: Object.keys(captured.snapshot.nodes),
							diffs: diffs.slice(0, 10),
						},
					});
					continue;
				}

				outcomes.push({
					name: checkName,
					passed: true,
					detail: `"${item.name}" matched baseline across ${Object.keys(captured.snapshot.nodes).length} node(s)`,
				});
			} catch (error) {
				outcomes.push({
					name: checkName,
					passed: false,
					detail: `Post-upgrade replay threw for "${item.name}": ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}

		return outcomes;
	}
}
