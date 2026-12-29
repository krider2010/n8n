import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { WorkflowDefinition } from '../../client/types';

export interface CorpusWorkflowEntry {
	id: string;
	source: 'cli-fixture' | 'custom-fixture' | 'grammar';
	name: string;
	nodeTypes: string[];
	definition: WorkflowDefinition;
}

export interface FixtureClassification {
	offlineSafe: boolean;
	reasons: string[];
	nodeTypes: string[];
	hasCredentials: boolean;
}

/**
 * Curated offline-safe workflow fixtures from
 * `packages/quality/testing/playwright/tests/cli-workflows/workflows/`.
 *
 * These 11 battle-tested fixtures require zero credentials, zero external network access,
 * and zero host filesystem paths, covering 119 nodes across RenameKeys, Merge (37 nodes),
 * SpreadsheetFile, Code (JSON/binary/staticData), Sort, Date&Time, IF (24 nodes),
 * XML, Set, and Crypto (19 nodes).
 */
export const CURATED_OFFLINE_CLI_FIXTURES = [
	'90.json', // Date&Time:formatDate (8 nodes)
	'92.json', // IF exhaustive operators (24 nodes)
	'94.json', // XML:toJSON:toXML (5 nodes)
	'95.json', // Set (3 nodes)
	'97.json', // Crypto exhaustive (19 nodes)
	'101.json', // RenameKeys (4 nodes)
	'108.json', // Merge exhaustive modes (37 nodes)
	'111.json', // Spreadsheet File (6 nodes)
	'216.json', // Code: JSON, binary, and static data (4 nodes)
	'267.json', // Sort (6 nodes)
	'268.json', // Sort Node Code Sorting Type (3 nodes)
] as const;

const UNSAFE_OR_ONLINE_NODE_SHORT_NAMES = new Set([
	'httpRequest',
	'graphql',
	'rssFeedRead',
	'openThesaurus',
	'discord',
	'hackerNews',
	'coinGecko',
	'executeCommand',
	'readWriteFile',
	'readBinaryFile',
	'writeBinaryFile',
	'ftp',
	'ssh',
	'postgres',
	'mysql',
	'mongoDb',
	'redis',
	'emailSend',
	'emailReadImap',
	'awsS3',
	's3',
	'kafka',
	'kafkaTrigger',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Classifies whether a parsed workflow JSON object is safe for offline, credential-free replay.
 */
export function classifyWorkflowFixture(rawWorkflow: unknown): FixtureClassification {
	const reasons: string[] = [];
	if (!isRecord(rawWorkflow)) {
		return {
			offlineSafe: false,
			reasons: ['Fixture is not a JSON object'],
			nodeTypes: [],
			hasCredentials: false,
		};
	}

	const nodes = Array.isArray(rawWorkflow.nodes) ? rawWorkflow.nodes : [];
	if (nodes.length === 0) {
		return {
			offlineSafe: false,
			reasons: ['Workflow has no nodes'],
			nodeTypes: [],
			hasCredentials: false,
		};
	}

	const nodeTypesSet = new Set<string>();
	let hasCredentials = false;

	for (const node of nodes) {
		if (!isRecord(node)) continue;
		const type = typeof node.type === 'string' ? node.type : 'unknown';
		nodeTypesSet.add(type);

		if (isRecord(node.credentials) && Object.keys(node.credentials).length > 0) {
			hasCredentials = true;
		}

		const shortName = type.replace(/^n8n-nodes-base\./, '');
		if (UNSAFE_OR_ONLINE_NODE_SHORT_NAMES.has(shortName)) {
			reasons.push(`Contains network/host-dependent node "${type}"`);
		}
	}

	if (hasCredentials) {
		reasons.push('Requires external credentials');
	}

	return {
		offlineSafe: reasons.length === 0,
		reasons,
		nodeTypes: Array.from(nodeTypesSet).sort(),
		hasCredentials,
	};
}

/**
 * Resolves the default `cli-workflows/workflows` directory relative to this package.
 */
export function resolveDefaultCliWorkflowsDir(): string {
	return resolve(__dirname, '../../../../playwright/tests/cli-workflows/workflows');
}

export interface LoadCliFixturesOptions {
	/** Directory containing workflow JSON files (default: Playwright `cli-workflows/workflows`). */
	dir?: string;
	/** Explicit filename allowlist (default: `CURATED_OFFLINE_CLI_FIXTURES` when using default dir). */
	files?: readonly string[];
	/** Prefix added to imported workflow names. */
	prefix?: string;
	/** Source tag for reporting. */
	source?: 'cli-fixture' | 'custom-fixture';
	/** Maximum number of fixtures to load. */
	limit?: number;
}

/**
 * Loads offline-safe workflow JSON fixtures from disk and converts them into clean
 * `WorkflowDefinition` objects ready for `client.createWorkflow(...)`.
 */
export function loadOfflineWorkflowFixtures(
	options: LoadCliFixturesOptions = {},
): CorpusWorkflowEntry[] {
	const dir = options.dir ?? resolveDefaultCliWorkflowsDir();
	if (!existsSync(dir)) {
		return [];
	}

	const prefix = options.prefix ?? 'corpus';
	const source = options.source ?? 'cli-fixture';
	const candidateFiles = options.files
		? [...options.files]
		: readdirSync(dir)
				.filter((name) => name.endsWith('.json'))
				.sort();

	const entries: CorpusWorkflowEntry[] = [];
	const limit = options.limit ?? Number.POSITIVE_INFINITY;

	for (const fileName of candidateFiles) {
		if (entries.length >= limit) break;
		const fullPath = join(dir, fileName);
		if (!existsSync(fullPath)) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
		} catch {
			continue;
		}

		const classification = classifyWorkflowFixture(parsed);
		if (!classification.offlineSafe) {
			continue;
		}

		const raw = parsed as Record<string, unknown>;
		const rawName =
			typeof raw.name === 'string' && raw.name.trim().length > 0
				? raw.name.trim()
				: basename(fileName, '.json');
		const slug = basename(fileName, '.json');

		const definition: WorkflowDefinition = {
			name: `${prefix}: ${source}:${slug} (${rawName.slice(0, 64)})`,
			nodes: Array.isArray(raw.nodes) ? (raw.nodes as Array<Record<string, unknown>>) : [],
			connections: isRecord(raw.connections) ? raw.connections : {},
			settings: {
				executionOrder: 'v1',
				...(isRecord(raw.settings) ? raw.settings : {}),
				saveManualExecutions: true,
				saveDataSuccessExecution: 'all',
				saveDataErrorExecution: 'all',
			},
			...(isRecord(raw.pinData) ? { pinData: raw.pinData } : {}),
		};

		entries.push({
			id: `${source}:${fileName}`,
			source,
			name: rawName,
			nodeTypes: classification.nodeTypes,
			definition,
		});
	}

	return entries;
}
