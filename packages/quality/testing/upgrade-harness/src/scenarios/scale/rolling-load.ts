import { performance } from 'node:perf_hooks';

import type { N8nUpgradeClient } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';

export interface RollingLoadConfig {
	webhookPath: string;
	concurrency: number;
	intervalMs: number;
	maxErrorRate: number;
	maxP95LatencyMs: number;
	/** HTTP method used for webhook requests (defaults to `'POST'`). */
	method?: string;
	/** Optional headers sent with every probe request. */
	headers?: Record<string, string>;
	/** Optional request payload factory per sequence number & rolling phase. */
	buildBody?: (seq: number, phase: string) => unknown;
}

export interface RollingLoadSample {
	seq: number;
	phase: string;
	startedAtMs: number;
	latencyMs: number;
	status: number;
	ok: boolean;
	error?: string;
}

export interface RollingLoadPhaseStats {
	phase: string;
	totalRequests: number;
	successCount: number;
	failureCount: number;
	errorRate: number;
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
	statusCounts: Record<string, number>;
}

export interface RollingLoadSummary {
	webhookPath: string;
	startedAtIso: string;
	stoppedAtIso: string;
	durationMs: number;
	totalRequests: number;
	successCount: number;
	failureCount: number;
	errorRate: number;
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
	statusCounts: Record<string, number>;
	phases: Record<string, RollingLoadPhaseStats>;
}

export interface RollingLoadThresholds {
	maxErrorRate: number;
	maxP95LatencyMs: number;
	/** Minimum requests required for a valid load evaluation (default: 1). */
	minRequests?: number;
}

/**
 * Nearest-rank percentile calculator (`p` in `[0, 100]`).
 * Returns `0` for an empty series and clamps out-of-range percentiles safely.
 */
export function computePercentile(values: readonly number[], percentile: number): number {
	if (values.length === 0) {
		return 0;
	}
	const sorted = [...values].sort((a, b) => a - b);
	const clamped = Math.max(0, Math.min(100, percentile));
	if (clamped === 0) {
		return sorted[0] ?? 0;
	}
	const rank = Math.ceil((clamped / 100) * sorted.length) - 1;
	const index = Math.max(0, Math.min(sorted.length - 1, rank));
	return sorted[index] ?? 0;
}

function roundMs(value: number): number {
	return Math.round(value * 100) / 100;
}

function buildBucketStats(
	phase: string,
	samples: readonly RollingLoadSample[],
): RollingLoadPhaseStats {
	const totalRequests = samples.length;
	let successCount = 0;
	let failureCount = 0;
	const statusCounts: Record<string, number> = {};
	const latencies: number[] = [];

	for (const sample of samples) {
		if (sample.ok) {
			successCount += 1;
		} else {
			failureCount += 1;
		}
		const statusKey = sample.status > 0 ? String(sample.status) : 'network_error';
		statusCounts[statusKey] = (statusCounts[statusKey] ?? 0) + 1;
		latencies.push(sample.latencyMs);
	}

	const errorRate = totalRequests > 0 ? failureCount / totalRequests : 0;

	return {
		phase,
		totalRequests,
		successCount,
		failureCount,
		errorRate,
		p50Ms: roundMs(computePercentile(latencies, 50)),
		p95Ms: roundMs(computePercentile(latencies, 95)),
		p99Ms: roundMs(computePercentile(latencies, 99)),
		statusCounts,
	};
}

/**
 * Pure aggregator that computes overall and per-phase latency percentiles, status histograms,
 * and error rates from raw `RollingLoadSample` records.
 */
export function summarizeRollingLoadSamples(
	webhookPath: string,
	samples: readonly RollingLoadSample[],
	window: { startedAtMs: number; stoppedAtMs: number },
): RollingLoadSummary {
	const overall = buildBucketStats('overall', samples);
	const byPhase = new Map<string, RollingLoadSample[]>();
	for (const sample of samples) {
		const bucket = byPhase.get(sample.phase);
		if (bucket) {
			bucket.push(sample);
		} else {
			byPhase.set(sample.phase, [sample]);
		}
	}

	const phases: Record<string, RollingLoadPhaseStats> = {};
	for (const [phaseName, phaseSamples] of byPhase.entries()) {
		phases[phaseName] = buildBucketStats(phaseName, phaseSamples);
	}

	return {
		webhookPath,
		startedAtIso: new Date(window.startedAtMs).toISOString(),
		stoppedAtIso: new Date(window.stoppedAtMs).toISOString(),
		durationMs: Math.max(0, window.stoppedAtMs - window.startedAtMs),
		totalRequests: overall.totalRequests,
		successCount: overall.successCount,
		failureCount: overall.failureCount,
		errorRate: overall.errorRate,
		p50Ms: overall.p50Ms,
		p95Ms: overall.p95Ms,
		p99Ms: overall.p99Ms,
		statusCounts: overall.statusCounts,
		phases,
	};
}

/**
 * Evaluates a `RollingLoadSummary` against error-rate and p95 latency SLO thresholds,
 * returning structured `CheckOutcome` records compatible with `evaluateTwinWorld`.
 */
export function evaluateRollingLoad(
	summary: RollingLoadSummary,
	thresholds: RollingLoadThresholds,
): CheckOutcome[] {
	const minRequests = thresholds.minRequests ?? 1;
	const hasEnoughTraffic = summary.totalRequests >= minRequests;
	const errorRatePct = (summary.errorRate * 100).toFixed(2);
	const maxErrorRatePct = (thresholds.maxErrorRate * 100).toFixed(2);

	const trafficOutcome: CheckOutcome = {
		name: 'rolling-load:traffic-observed',
		passed: hasEnoughTraffic,
		detail: hasEnoughTraffic
			? `Observed ${summary.totalRequests} webhook requests across ${Object.keys(summary.phases).length} phase(s) in ${summary.durationMs}ms`
			: `Insufficient rolling-load traffic: observed ${summary.totalRequests} request(s), expected at least ${minRequests}`,
		observed: {
			totalRequests: summary.totalRequests,
			minRequests,
			durationMs: summary.durationMs,
		},
	};

	const errorRatePassed = hasEnoughTraffic && summary.errorRate <= thresholds.maxErrorRate;
	const errorRateOutcome: CheckOutcome = {
		name: 'rolling-load:error-rate',
		passed: errorRatePassed,
		detail: !hasEnoughTraffic
			? `Cannot pass error-rate check with ${summary.totalRequests} requests (min ${minRequests})`
			: errorRatePassed
				? `Rolling-load error rate ${errorRatePct}% (${summary.failureCount}/${summary.totalRequests}) is within threshold <= ${maxErrorRatePct}%`
				: `Rolling-load error rate ${errorRatePct}% (${summary.failureCount}/${summary.totalRequests}) exceeded threshold <= ${maxErrorRatePct}%`,
		observed: {
			errorRate: summary.errorRate,
			maxErrorRate: thresholds.maxErrorRate,
			failureCount: summary.failureCount,
			totalRequests: summary.totalRequests,
			statusCounts: summary.statusCounts,
		},
	};

	const p95Passed = hasEnoughTraffic && summary.p95Ms <= thresholds.maxP95LatencyMs;
	const p95Outcome: CheckOutcome = {
		name: 'rolling-load:p95-latency',
		passed: p95Passed,
		detail: !hasEnoughTraffic
			? `Cannot pass p95-latency check with ${summary.totalRequests} requests (min ${minRequests})`
			: p95Passed
				? `Rolling-load p95 latency ${summary.p95Ms}ms (p50=${summary.p50Ms}ms, p99=${summary.p99Ms}ms) is within threshold <= ${thresholds.maxP95LatencyMs}ms`
				: `Rolling-load p95 latency ${summary.p95Ms}ms (p50=${summary.p50Ms}ms, p99=${summary.p99Ms}ms) exceeded threshold <= ${thresholds.maxP95LatencyMs}ms`,
		observed: {
			p50Ms: summary.p50Ms,
			p95Ms: summary.p95Ms,
			p99Ms: summary.p99Ms,
			maxP95LatencyMs: thresholds.maxP95LatencyMs,
		},
	};

	return [trafficOutcome, errorRateOutcome, p95Outcome];
}

/**
 * Continuous background webhook traffic generator designed to run concurrently while
 * `stack.upgradeCluster({ strategy: 'rolling' })` swaps mains and workers behind Caddy.
 */
export class RollingLoadDriver {
	private readonly config: RollingLoadConfig;
	private running = false;
	private stopRequested = false;
	private currentPhase = 'running';
	private seq = 0;
	private startedAtMs = 0;
	private samples: RollingLoadSample[] = [];
	private workers: Array<Promise<void>> = [];
	private sleepCancelers = new Set<() => void>();

	constructor(config: RollingLoadConfig) {
		this.config = {
			...config,
			concurrency: Math.max(1, Math.floor(config.concurrency)),
			intervalMs: Math.max(0, Math.floor(config.intervalMs)),
		};
	}

	isRunning(): boolean {
		return this.running;
	}

	/**
	 * Annotate subsequent samples with a named phase (e.g. `'pre-upgrade'`, `'rolling-main'`,
	 * `'rolling-worker'`, `'post-upgrade'`) for per-phase latency and error attribution.
	 */
	setPhase(phase: string): void {
		this.currentPhase = phase;
	}

	getSamples(): readonly RollingLoadSample[] {
		return this.samples;
	}

	start(client: N8nUpgradeClient, initialPhase = 'running'): void {
		if (this.running) {
			throw new Error('RollingLoadDriver is already running');
		}
		this.running = true;
		this.stopRequested = false;
		this.currentPhase = initialPhase;
		this.seq = 0;
		this.samples = [];
		this.startedAtMs = Date.now();
		this.workers = [];

		for (let workerId = 0; workerId < this.config.concurrency; workerId++) {
			this.workers.push(this.runWorkerLoop(client));
		}
	}

	async stop(): Promise<RollingLoadSummary> {
		if (!this.running && this.workers.length === 0) {
			const now = Date.now();
			return summarizeRollingLoadSamples(this.config.webhookPath, this.samples, {
				startedAtMs: this.startedAtMs || now,
				stoppedAtMs: now,
			});
		}

		this.stopRequested = true;
		for (const cancel of this.sleepCancelers) {
			cancel();
		}
		this.sleepCancelers.clear();

		await Promise.all(this.workers);
		this.workers = [];
		this.running = false;

		const stoppedAtMs = Date.now();
		return summarizeRollingLoadSamples(this.config.webhookPath, this.samples, {
			startedAtMs: this.startedAtMs,
			stoppedAtMs,
		});
	}

	evaluate(summary: RollingLoadSummary): CheckOutcome[] {
		return evaluateRollingLoad(summary, {
			maxErrorRate: this.config.maxErrorRate,
			maxP95LatencyMs: this.config.maxP95LatencyMs,
		});
	}

	private async cancellableSleep(ms: number): Promise<void> {
		if (ms <= 0 || this.stopRequested) {
			return;
		}
		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.sleepCancelers.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, ms);
			this.sleepCancelers.add(finish);
		});
	}

	private async runWorkerLoop(client: N8nUpgradeClient): Promise<void> {
		while (!this.stopRequested) {
			const seq = ++this.seq;
			const phase = this.currentPhase;
			const startedAtMs = Date.now();
			const startPerf = performance.now();
			const body = this.config.buildBody
				? this.config.buildBody(seq, phase)
				: { seq, phase, sentAt: new Date(startedAtMs).toISOString() };

			try {
				const response = await client.callWebhook(this.config.webhookPath, {
					method: this.config.method ?? 'POST',
					headers: this.config.headers,
					body,
				});
				const latencyMs = roundMs(performance.now() - startPerf);
				const ok = response.status >= 200 && response.status < 300;
				this.samples.push({
					seq,
					phase,
					startedAtMs,
					latencyMs,
					status: response.status,
					ok,
					error: ok ? undefined : `HTTP ${response.status}`,
				});
			} catch (error) {
				const latencyMs = roundMs(performance.now() - startPerf);
				this.samples.push({
					seq,
					phase,
					startedAtMs,
					latencyMs,
					status: 0,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}

			if (!this.stopRequested && this.config.intervalMs > 0) {
				await this.cancellableSleep(this.config.intervalMs);
			}
		}
	}
}
