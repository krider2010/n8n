export type CompatSeverity = 'error' | 'warning';

export interface CompatFinding {
	severity: CompatSeverity;
	rule: string;
	file: string;
	message: string;
	detail?: string;
}

export interface CompatReport {
	analyzer: string;
	passed: boolean;
	errorCount: number;
	warningCount: number;
	findings: CompatFinding[];
}

export function summarizeReport(analyzer: string, findings: CompatFinding[]): CompatReport {
	let errorCount = 0;
	let warningCount = 0;

	for (const finding of findings) {
		if (finding.severity === 'error') {
			errorCount += 1;
		} else {
			warningCount += 1;
		}
	}

	return {
		analyzer,
		passed: errorCount === 0,
		errorCount,
		warningCount,
		findings,
	};
}

export function mergeReports(analyzer: string, reports: CompatReport[]): CompatReport {
	const findings: CompatFinding[] = [];
	for (const report of reports) {
		findings.push(...report.findings);
	}
	return summarizeReport(analyzer, findings);
}
