import type { ExecutionDetail } from '../../client/types';

export interface ExtractRunOutputOptions {
	/** Field names whose values are stripped/replaced during normalization. */
	volatileKeys?: readonly string[];
	/** When true, ISO-8601 date/time strings are replaced with `<ISO_DATE>`. Default: true. */
	normalizeIsoDates?: boolean;
	/** When true, UUID v4-like strings are replaced with `<UUID>`. Default: false. */
	normalizeUuids?: boolean;
}

const DEFAULT_VOLATILE_KEYS = new Set([
	'executionId',
	'pairedItem',
	'startTime',
	'executionTime',
	'executionStatus',
	'source',
	'id',
	'timestamp',
	'stampedAt',
	'createdAt',
	'updatedAt',
	'now',
	'date',
]);

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Decodes n8n's `flatted` array-encoded JSON structure (`execution.data` in newer n8n REST APIs
 * is frequently serialized as a `flatted` string or array of references).
 */
export function decodeFlattedIfNeeded(raw: unknown): unknown {
	let parsed = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return raw;
		}
	}

	if (!Array.isArray(parsed) || parsed.length === 0) {
		return parsed;
	}

	// Flatted arrays always begin with a root object/array whose string values are numeric indices
	// pointing back into the same array.
	const root = parsed[0];
	if (
		!isRecord(root) ||
		!('resultData' in root || 'executionData' in root || 'startData' in root)
	) {
		return parsed;
	}

	const cache = new Map<number, unknown>();
	const visiting = new Set<number>();

	const resolveRef = (idx: number): unknown => {
		if (idx < 0 || idx >= parsed.length) return undefined;
		if (cache.has(idx)) return cache.get(idx);
		if (visiting.has(idx)) return '[Circular]';

		const rawVal = parsed[idx];
		if (rawVal === null || typeof rawVal !== 'object') {
			cache.set(idx, rawVal);
			return rawVal;
		}

		visiting.add(idx);
		if (Array.isArray(rawVal)) {
			const arr: unknown[] = [];
			cache.set(idx, arr);
			for (const entry of rawVal) {
				arr.push(decodeValue(entry));
			}
			visiting.delete(idx);
			return arr;
		}

		const obj: Record<string, unknown> = {};
		cache.set(idx, obj);
		for (const [k, v] of Object.entries(rawVal as Record<string, unknown>)) {
			obj[k] = decodeValue(v);
		}
		visiting.delete(idx);
		return obj;
	};

	const decodeValue = (val: unknown): unknown => {
		if (typeof val === 'string' && /^\d+$/.test(val)) {
			const index = Number(val);
			if (index >= 0 && index < parsed.length) {
				return resolveRef(index);
			}
		}
		return val;
	};

	return resolveRef(0);
}

/**
 * Recursively normalizes an arbitrary JSON value for deterministic cross-version diffing.
 */
export function normalizeOutputValue(
	value: unknown,
	options: ExtractRunOutputOptions = {},
): unknown {
	const volatile = new Set<string>(options.volatileKeys ?? DEFAULT_VOLATILE_KEYS);
	const normalizeIsoDates = options.normalizeIsoDates ?? true;
	const normalizeUuids = options.normalizeUuids ?? false;

	const walk = (node: unknown): unknown => {
		if (node === null || node === undefined) return node;
		if (typeof node === 'string') {
			if (normalizeIsoDates && ISO_DATE_REGEX.test(node)) {
				return '<ISO_DATE>';
			}
			if (normalizeUuids && UUID_REGEX.test(node)) {
				return '<UUID>';
			}
			return node;
		}
		if (typeof node === 'number') {
			if (Number.isNaN(node)) return '<NaN>';
			if (!Number.isFinite(node)) return node > 0 ? '<Infinity>' : '<-Infinity>';
			return Object.is(node, -0) ? 0 : node;
		}
		if (typeof node !== 'object') return node;

		if (Array.isArray(node)) {
			return node.map(walk);
		}

		const out: Record<string, unknown> = {};
		for (const key of Object.keys(node).sort()) {
			if (volatile.has(key)) continue;
			out[key] = walk((node as Record<string, unknown>)[key]);
		}
		return out;
	};

	return walk(value);
}

export interface NormalizedExecutionSnapshot {
	status: string;
	finished: boolean;
	errorMessage?: string;
	/** Map of nodeName -> array of run-outputs -> array of output-branch item JSON payloads. */
	nodes: Record<string, unknown[][]>;
}

/**
 * Extracts a compact, deterministic per-node output snapshot from an `ExecutionDetail`
 * returned by `GET /rest/executions/:id`.
 */
export function extractNormalizedExecutionOutput(
	execution: ExecutionDetail,
	options: ExtractRunOutputOptions = {},
): NormalizedExecutionSnapshot {
	const decoded = decodeFlattedIfNeeded(execution.data);
	const nodes: Record<string, unknown[][]> = {};
	let errorMessage: string | undefined;

	if (isRecord(decoded) && isRecord(decoded.resultData)) {
		const resultData = decoded.resultData;
		if (isRecord(resultData.error) && typeof resultData.error.message === 'string') {
			errorMessage = resultData.error.message;
		}

		if (isRecord(resultData.runData)) {
			for (const nodeName of Object.keys(resultData.runData).sort()) {
				const runs = resultData.runData[nodeName];
				if (!Array.isArray(runs)) continue;

				const normalizedRuns: unknown[][] = [];
				for (const run of runs) {
					if (!isRecord(run)) continue;
					const mainBranches =
						isRecord(run.data) && Array.isArray(run.data.main) ? run.data.main : [];
					const branchOutputs: unknown[] = [];
					for (const branch of mainBranches) {
						if (!Array.isArray(branch)) {
							branchOutputs.push([]);
							continue;
						}
						const items = branch.map((item) => {
							if (!isRecord(item)) return normalizeOutputValue(item, options);
							const summary: Record<string, unknown> = {
								json: normalizeOutputValue(item.json ?? {}, options),
							};
							if (isRecord(item.binary) && Object.keys(item.binary).length > 0) {
								const binaryMeta: Record<string, unknown> = {};
								for (const [binKey, binVal] of Object.entries(item.binary)) {
									if (isRecord(binVal)) {
										binaryMeta[binKey] = {
											mimeType: binVal.mimeType ?? null,
											fileExtension: binVal.fileExtension ?? null,
											fileName: binVal.fileName ?? null,
											hasData: typeof binVal.data === 'string' && binVal.data.length > 0,
										};
									}
								}
								summary.binary = binaryMeta;
							}
							return summary;
						});
						branchOutputs.push(items);
					}
					normalizedRuns.push(branchOutputs);
				}
				nodes[nodeName] = normalizedRuns;
			}
		}
	}

	return {
		status: execution.status,
		finished: execution.finished,
		...(errorMessage ? { errorMessage } : {}),
		nodes,
	};
}
