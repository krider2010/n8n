export type TwinWorldVerdict = 'PASS' | 'UPGRADE_REGRESSION' | 'BASELINE_FLAKE' | 'BOTH_FAILED';

export interface CheckOutcome {
	name: string;
	passed: boolean;
	detail?: string;
	observed?: unknown;
}

export interface TwinWorldComparison {
	name: string;
	verdict: TwinWorldVerdict;
	control: CheckOutcome;
	candidate: CheckOutcome;
}

export interface TwinWorldReport {
	fromImage: string;
	toImage: string;
	overallVerdict: TwinWorldVerdict;
	comparisons: TwinWorldComparison[];
	regressions: TwinWorldComparison[];
	baselineFlakes: TwinWorldComparison[];
}

/**
 * Compare control (A -> A restart) outcomes against candidate (A -> B upgrade) outcomes.
 *
 * - Control passed & Candidate passed -> PASS
 * - Control passed & Candidate failed -> UPGRADE_REGRESSION (real regression introduced by B)
 * - Control failed & Candidate passed -> BASELINE_FLAKE (A restart was unstable; B succeeded)
 * - Control failed & Candidate failed -> BOTH_FAILED (restart/fixture problem, not specific to B)
 */
export function evaluateTwinWorld(
	fromImage: string,
	toImage: string,
	controlOutcomes: CheckOutcome[],
	candidateOutcomes: CheckOutcome[],
): TwinWorldReport {
	const candidateByName = new Map(candidateOutcomes.map((item) => [item.name, item]));
	const seen = new Set<string>();
	const comparisons: TwinWorldComparison[] = [];

	for (const control of controlOutcomes) {
		seen.add(control.name);
		const candidate = candidateByName.get(control.name) ?? {
			name: control.name,
			passed: false,
			detail: 'Check was not executed on candidate branch',
		};
		comparisons.push({
			name: control.name,
			verdict: classifyPair(control.passed, candidate.passed),
			control,
			candidate,
		});
	}

	for (const candidate of candidateOutcomes) {
		if (seen.has(candidate.name)) continue;
		const control: CheckOutcome = {
			name: candidate.name,
			passed: false,
			detail: 'Check was not executed on control branch',
		};
		comparisons.push({
			name: candidate.name,
			verdict: classifyPair(control.passed, candidate.passed),
			control,
			candidate,
		});
	}

	const regressions = comparisons.filter((c) => c.verdict === 'UPGRADE_REGRESSION');
	const baselineFlakes = comparisons.filter(
		(c) => c.verdict === 'BASELINE_FLAKE' || c.verdict === 'BOTH_FAILED',
	);

	let overallVerdict: TwinWorldVerdict = 'PASS';
	if (regressions.length > 0) {
		overallVerdict = 'UPGRADE_REGRESSION';
	} else if (comparisons.some((c) => c.verdict === 'BOTH_FAILED')) {
		overallVerdict = 'BOTH_FAILED';
	} else if (baselineFlakes.length > 0) {
		overallVerdict = 'BASELINE_FLAKE';
	}

	return {
		fromImage,
		toImage,
		overallVerdict,
		comparisons,
		regressions,
		baselineFlakes,
	};
}

function classifyPair(controlPassed: boolean, candidatePassed: boolean): TwinWorldVerdict {
	if (controlPassed && candidatePassed) return 'PASS';
	if (controlPassed && !candidatePassed) return 'UPGRADE_REGRESSION';
	if (!controlPassed && candidatePassed) return 'BASELINE_FLAKE';
	return 'BOTH_FAILED';
}
