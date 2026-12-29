import type { CompatFinding, CompatReport, CompatSeverity } from './types';
import { summarizeReport } from './types';

export interface NodeContractSnapshot {
	name: string;
	versions: number[];
	defaultVersion?: number;
	credentials: string[];
	requiredCredentials?: string[];
	propertyDefaults: Record<string, unknown>;
	outputNames?: string[];
}

export interface DiffNodeContractsOptions {
	defaultChangeSeverity?: CompatSeverity;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) {
		return true;
	}
	if (typeof a !== typeof b || a === null || b === null) {
		return false;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) {
			return false;
		}
		for (let i = 0; i < a.length; i += 1) {
			if (!deepEqual(a[i], b[i])) {
				return false;
			}
		}
		return true;
	}
	if (isPlainRecord(a) && isPlainRecord(b)) {
		const aKeys = Object.keys(a);
		const bKeys = Object.keys(b);
		if (aKeys.length !== bKeys.length) {
			return false;
		}
		for (const key of aKeys) {
			if (!Object.prototype.hasOwnProperty.call(b, key)) {
				return false;
			}
			if (!deepEqual(a[key], b[key])) {
				return false;
			}
		}
		return true;
	}
	return false;
}

function formatValue(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function uniqueSortedNumbers(values: readonly number[]): number[] {
	return Array.from(
		new Set(values.filter((v) => typeof v === 'number' && Number.isFinite(v))),
	).sort((a, b) => a - b);
}

function uniqueSortedStrings(values: readonly string[]): string[] {
	return Array.from(new Set(values)).sort();
}

function maxVersion(versions: readonly number[]): number {
	if (versions.length === 0) {
		return Number.NEGATIVE_INFINITY;
	}
	return Math.max(...versions);
}

/**
 * Extract a normalized `NodeContractSnapshot` from a live `INodeTypeDescription` (or compatible object).
 * Returns `null` if the input does not look like a valid node description.
 */
export function extractNodeContractFromDescription(desc: unknown): NodeContractSnapshot | null {
	if (!isPlainRecord(desc)) {
		return null;
	}

	const name = desc.name;
	if (typeof name !== 'string' || name.trim().length === 0) {
		return null;
	}

	const hasVersion = Object.prototype.hasOwnProperty.call(desc, 'version');
	const defaultVersion =
		typeof desc.defaultVersion === 'number' && Number.isFinite(desc.defaultVersion)
			? desc.defaultVersion
			: undefined;
	if (!hasVersion && defaultVersion === undefined) {
		return null;
	}

	let rawVersions: number[] = [];
	if (typeof desc.version === 'number') {
		rawVersions = [desc.version];
	} else if (Array.isArray(desc.version)) {
		rawVersions = desc.version.filter(
			(v): v is number => typeof v === 'number' && Number.isFinite(v),
		);
	} else if (defaultVersion !== undefined) {
		rawVersions = [defaultVersion];
	}

	const versions = uniqueSortedNumbers(rawVersions);

	const credentials: string[] = [];
	const requiredCredentials: string[] = [];
	if (Array.isArray(desc.credentials)) {
		for (const entry of desc.credentials) {
			if (!isPlainRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0) {
				continue;
			}
			credentials.push(entry.name);
			if (entry.required === true) {
				requiredCredentials.push(entry.name);
			}
		}
	}

	const propertyDefaults: Record<string, unknown> = {};
	if (Array.isArray(desc.properties)) {
		for (const prop of desc.properties) {
			if (!isPlainRecord(prop) || typeof prop.name !== 'string' || prop.name.length === 0) {
				continue;
			}
			if (
				Object.prototype.hasOwnProperty.call(prop, 'default') &&
				!Object.prototype.hasOwnProperty.call(propertyDefaults, prop.name)
			) {
				propertyDefaults[prop.name] = prop.default;
			}
		}
	}

	let outputNames: string[] | undefined;
	if (Array.isArray(desc.outputNames)) {
		const strings = desc.outputNames.filter((item): item is string => typeof item === 'string');
		if (strings.length > 0) {
			outputNames = strings;
		}
	} else if (Array.isArray(desc.outputs)) {
		const namedOutputs = desc.outputs
			.filter((item): item is Record<string, unknown> => isPlainRecord(item))
			.map((item) => item.displayName)
			.filter((item): item is string => typeof item === 'string' && item.length > 0);
		if (namedOutputs.length > 0) {
			outputNames = namedOutputs;
		}
	}

	const snapshot: NodeContractSnapshot = {
		name,
		versions,
		credentials: uniqueSortedStrings(credentials),
		requiredCredentials: uniqueSortedStrings(requiredCredentials),
		propertyDefaults,
	};

	if (defaultVersion !== undefined) {
		snapshot.defaultVersion = defaultVersion;
	}
	if (outputNames !== undefined) {
		snapshot.outputNames = outputNames;
	}

	return snapshot;
}

function groupByName(
	snapshots: readonly NodeContractSnapshot[],
): Map<string, NodeContractSnapshot[]> {
	const grouped = new Map<string, NodeContractSnapshot[]>();
	for (const snapshot of snapshots) {
		const list = grouped.get(snapshot.name) ?? [];
		list.push(snapshot);
		grouped.set(snapshot.name, list);
	}
	return grouped;
}

function findMatchingCandidate(
	base: NodeContractSnapshot,
	candidates: readonly NodeContractSnapshot[],
): NodeContractSnapshot | undefined {
	if (candidates.length === 1) {
		return candidates[0];
	}
	const baseVersionSet = new Set(base.versions);
	return candidates.find((cand) => cand.versions.some((v) => baseVersionSet.has(v)));
}

function effectiveRequiredCredentials(snapshot: NodeContractSnapshot): string[] {
	return snapshot.requiredCredentials !== undefined
		? uniqueSortedStrings(snapshot.requiredCredentials)
		: uniqueSortedStrings(snapshot.credentials);
}

/**
 * Compare a baseline vs candidate set of node contract snapshots for backwards-incompatible changes.
 */
export function diffNodeContracts(
	baseline: readonly NodeContractSnapshot[],
	candidate: readonly NodeContractSnapshot[],
	options?: DiffNodeContractsOptions,
): CompatReport {
	const defaultChangeSeverity: CompatSeverity = options?.defaultChangeSeverity ?? 'warning';
	const findings: CompatFinding[] = [];

	const baselineByName = groupByName(baseline);
	const candidateByName = groupByName(candidate);

	const sortedNames = Array.from(baselineByName.keys()).sort();

	for (const nodeName of sortedNames) {
		const baseSnapshots = baselineByName.get(nodeName) ?? [];
		const candSnapshots = candidateByName.get(nodeName);

		if (!candSnapshots || candSnapshots.length === 0) {
			findings.push({
				severity: 'error',
				rule: 'node-removed',
				file: nodeName,
				message: `Node type "${nodeName}" was removed in candidate`,
			});
			continue;
		}

		// Check removed typeVersions across all snapshots for this node
		const baseVersions = uniqueSortedNumbers(baseSnapshots.flatMap((s) => s.versions));
		const candVersionSet = new Set(candSnapshots.flatMap((s) => s.versions));
		for (const version of baseVersions) {
			if (!candVersionSet.has(version)) {
				findings.push({
					severity: 'error',
					rule: 'node-version-removed',
					file: nodeName,
					message: `Node "${nodeName}" dropped supported typeVersion ${version}`,
					detail: `Baseline versions: [${baseVersions.join(', ')}]`,
				});
			}
		}

		// Compare per-snapshot contract details
		for (const baseSnap of baseSnapshots) {
			const candSnap = findMatchingCandidate(baseSnap, candSnapshots);
			if (!candSnap) {
				continue;
			}

			const baseMax = maxVersion(baseSnap.versions);
			const candMax = maxVersion(candSnap.versions);
			const versionBumped = candMax > baseMax;

			// 1. Check newly required credentials without a typeVersion bump
			if (!versionBumped) {
				const baseReqCreds = new Set(effectiveRequiredCredentials(baseSnap));
				const candReqCreds = effectiveRequiredCredentials(candSnap);
				for (const cred of candReqCreds) {
					if (!baseReqCreds.has(cred)) {
						findings.push({
							severity: 'error',
							rule: 'credential-required-added',
							file: nodeName,
							message: `Node "${nodeName}" added required credential "${cred}" without bumping typeVersion`,
							detail: `Versions unchanged at [${candSnap.versions.join(', ')}]`,
						});
					}
				}
			}

			// 2. Check removed properties and changed default values on the same typeVersion
			if (!versionBumped) {
				const basePropNames = Object.keys(baseSnap.propertyDefaults).sort();
				for (const propName of basePropNames) {
					if (!Object.prototype.hasOwnProperty.call(candSnap.propertyDefaults, propName)) {
						findings.push({
							severity: 'error',
							rule: 'property-removed',
							file: nodeName,
							message: `Node "${nodeName}" removed property "${propName}" without bumping typeVersion`,
							detail: `Versions unchanged at [${candSnap.versions.join(', ')}]`,
						});
						continue;
					}

					const baseVal = baseSnap.propertyDefaults[propName];
					const candVal = candSnap.propertyDefaults[propName];
					if (!deepEqual(baseVal, candVal)) {
						findings.push({
							severity: defaultChangeSeverity,
							rule: 'default-value-changed',
							file: nodeName,
							message: `Node "${nodeName}" changed default value of property "${propName}" on the same typeVersion`,
							detail: `${formatValue(baseVal)} -> ${formatValue(candVal)}`,
						});
					}
				}
			}
		}
	}

	return summarizeReport('node-contract', findings);
}
