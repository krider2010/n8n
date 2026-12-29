import type { AnalyzeMigrationsOptions } from './migration-safety';
import { analyzeMigrationsDirectory } from './migration-safety';
import type { DiffNodeContractsOptions, NodeContractSnapshot } from './node-contract';
import { diffNodeContracts } from './node-contract';
import type { RouteContract } from './rbac-contract';
import { diffRbacContracts } from './rbac-contract';
import type { CompatFinding, CompatReport } from './types';
import { mergeReports } from './types';

export type { CompatFinding, CompatReport, CompatSeverity } from './types';
export { mergeReports, summarizeReport } from './types';

export type { AnalyzeMigrationsOptions } from './migration-safety';
export { analyzeMigrationsDirectory, analyzeMigrationSource } from './migration-safety';

export type { DiffNodeContractsOptions, NodeContractSnapshot } from './node-contract';
export { diffNodeContracts, extractNodeContractFromDescription } from './node-contract';

export type { HttpMethod, RouteContract } from './rbac-contract';
export {
	diffRbacContracts,
	extractRoutesFromControllerSource,
	scanControllersDirectory,
} from './rbac-contract';

export interface StaticGateOptions {
	migrations?: AnalyzeMigrationsOptions & {
		dir: string;
	};
	nodeContracts?: DiffNodeContractsOptions & {
		baseline: readonly NodeContractSnapshot[];
		candidate: readonly NodeContractSnapshot[];
	};
	rbacContracts?: {
		baseline: readonly RouteContract[];
		candidate: readonly RouteContract[];
	};
}

export interface StaticGateResult {
	passed: boolean;
	errorCount: number;
	warningCount: number;
	reports: CompatReport[];
	findings: CompatFinding[];
}

/**
 * Run all configured Layer 0 static compatibility analyzers and return individual and merged results.
 */
export function runStaticGate(options: StaticGateOptions): StaticGateResult {
	const reports: CompatReport[] = [];

	if (options.migrations) {
		reports.push(
			analyzeMigrationsDirectory(options.migrations.dir, {
				onlyFiles: options.migrations.onlyFiles,
			}),
		);
	}

	if (options.nodeContracts) {
		reports.push(
			diffNodeContracts(options.nodeContracts.baseline, options.nodeContracts.candidate, {
				defaultChangeSeverity: options.nodeContracts.defaultChangeSeverity,
			}),
		);
	}

	if (options.rbacContracts) {
		reports.push(
			diffRbacContracts(options.rbacContracts.baseline, options.rbacContracts.candidate),
		);
	}

	const summary = mergeReports('static-gate', reports);

	return {
		passed: summary.passed,
		errorCount: summary.errorCount,
		warningCount: summary.warningCount,
		reports,
		findings: summary.findings,
	};
}
