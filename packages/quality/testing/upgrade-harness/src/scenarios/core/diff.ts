export type JsonDiffKind = 'missing' | 'extra' | 'type' | 'value';

export interface JsonDiffEntry {
	path: string;
	expected: unknown;
	actual: unknown;
	kind: JsonDiffKind;
}

export interface DiffJsonOptions {
	ignoreKeys?: string[];
}

type ValueKind =
	| 'null'
	| 'array'
	| 'object'
	| 'string'
	| 'number'
	| 'boolean'
	| 'undefined'
	| 'other';

function classifyValue(value: unknown): ValueKind {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	switch (typeof value) {
		case 'object':
			return 'object';
		case 'string':
			return 'string';
		case 'number':
			return 'number';
		case 'boolean':
			return 'boolean';
		case 'undefined':
			return 'undefined';
		default:
			return 'other';
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function walkDiff(
	expected: unknown,
	actual: unknown,
	path: string,
	ignoreKeys: ReadonlySet<string>,
	diffs: JsonDiffEntry[],
): void {
	if (expected === actual) {
		return;
	}
	if (
		typeof expected === 'number' &&
		typeof actual === 'number' &&
		Number.isNaN(expected) &&
		Number.isNaN(actual)
	) {
		return;
	}

	const expectedKind = classifyValue(expected);
	const actualKind = classifyValue(actual);

	if (expectedKind !== actualKind) {
		diffs.push({
			path,
			expected,
			actual,
			kind: 'type',
		});
		return;
	}

	if (expectedKind === 'array' && Array.isArray(expected) && Array.isArray(actual)) {
		const maxLen = Math.max(expected.length, actual.length);
		for (let i = 0; i < maxLen; i += 1) {
			const childPath = `${path}[${i}]`;
			if (i >= actual.length) {
				diffs.push({
					path: childPath,
					expected: expected[i],
					actual: undefined,
					kind: 'missing',
				});
			} else if (i >= expected.length) {
				diffs.push({
					path: childPath,
					expected: undefined,
					actual: actual[i],
					kind: 'extra',
				});
			} else {
				walkDiff(expected[i], actual[i], childPath, ignoreKeys, diffs);
			}
		}
		return;
	}

	if (expectedKind === 'object' && isPlainRecord(expected) && isPlainRecord(actual)) {
		const keys = Array.from(new Set([...Object.keys(expected), ...Object.keys(actual)])).sort();
		for (const key of keys) {
			if (ignoreKeys.has(key)) {
				continue;
			}
			const childPath = `${path}.${key}`;
			const inExpected = Object.prototype.hasOwnProperty.call(expected, key);
			const inActual = Object.prototype.hasOwnProperty.call(actual, key);
			if (inExpected && !inActual) {
				diffs.push({
					path: childPath,
					expected: expected[key],
					actual: undefined,
					kind: 'missing',
				});
			} else if (!inExpected && inActual) {
				diffs.push({
					path: childPath,
					expected: undefined,
					actual: actual[key],
					kind: 'extra',
				});
			} else {
				walkDiff(expected[key], actual[key], childPath, ignoreKeys, diffs);
			}
		}
		return;
	}

	diffs.push({
		path,
		expected,
		actual,
		kind: 'value',
	});
}

/**
 * Recursively diffs two JSON-like payloads and returns exact field-level regressions,
 * catching silent semantic drift even when an endpoint still responds with HTTP 200.
 */
export function diffJson(
	expected: unknown,
	actual: unknown,
	options?: DiffJsonOptions,
): JsonDiffEntry[] {
	const ignoreKeys = new Set(options?.ignoreKeys ?? []);
	const diffs: JsonDiffEntry[] = [];
	walkDiff(expected, actual, '$', ignoreKeys, diffs);
	return diffs;
}

/**
 * Formats structured JSON diff entries into a concise single-line diagnostic summary.
 */
export function formatJsonDiff(diffs: readonly JsonDiffEntry[]): string {
	if (diffs.length === 0) {
		return 'no differences';
	}
	return diffs
		.map(
			(d) =>
				`${d.path} (${d.kind}): expected ${JSON.stringify(d.expected)}, got ${JSON.stringify(d.actual)}`,
		)
		.join('; ');
}
