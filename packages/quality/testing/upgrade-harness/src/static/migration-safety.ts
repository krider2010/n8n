import fs from 'node:fs';
import path from 'node:path';

import type { CompatFinding, CompatReport } from './types';
import { summarizeReport } from './types';

export interface AnalyzeMigrationsOptions {
	onlyFiles?: string[];
}

const UPGRADE_SAFE_PATTERN = /(?:\/\/|\/\*|--)\s*upgrade-safe\s*:/i;

const SKIPPED_FILENAMES = new Set(['index.ts', 'migration-types.ts']);

interface StatementChunk {
	text: string;
	startOffset: number;
}

/**
 * Collect 1-based line numbers containing an `upgrade-safe:` opt-out annotation.
 */
function collectOptOutLines(source: string): Set<number> {
	const optOutLines = new Set<number>();
	const lines = source.split('\n');
	for (let i = 0; i < lines.length; i += 1) {
		if (UPGRADE_SAFE_PATTERN.test(lines[i] ?? '')) {
			optOutLines.add(i + 1);
		}
	}
	return optOutLines;
}

/**
 * Convert a 0-based character offset to a 1-based line number.
 */
function offsetToLine(source: string, offset: number): number {
	let line = 1;
	const limit = Math.min(offset, source.length);
	for (let i = 0; i < limit; i += 1) {
		if (source.charCodeAt(i) === 10) {
			line += 1;
		}
	}
	return line;
}

/**
 * Check whether an offending line is covered by an `upgrade-safe:` annotation
 * on the same line, the immediately preceding line, or (for multi-line query calls)
 * the line immediately preceding the statement start.
 */
function isOptedOut(
	optOutLines: Set<number>,
	matchLine: number,
	statementStartLine: number,
	lines: string[],
): boolean {
	if (optOutLines.has(matchLine) || optOutLines.has(matchLine - 1)) {
		return true;
	}
	if (statementStartLine < matchLine && optOutLines.has(statementStartLine - 1)) {
		return true;
	}
	// Support comment placed directly above a query wrapper line like `await runQuery(\n ...`
	if (matchLine >= 3 && optOutLines.has(matchLine - 2)) {
		const prevLine = (lines[matchLine - 2] ?? '').trim();
		if (prevLine.endsWith('(') || prevLine.endsWith('`') || prevLine === '') {
			return true;
		}
	}
	return false;
}

/**
 * Mask a character range with spaces while preserving newline characters so line numbers remain exact.
 */
function maskRange(chars: string[], start: number, end: number): void {
	const limit = Math.min(end, chars.length);
	for (let i = Math.max(0, start); i < limit; i += 1) {
		if (chars[i] !== '\n') {
			chars[i] = ' ';
		}
	}
}

/**
 * Mask comments (outside quoted strings) and TypeORM `down()` method bodies
 * while preserving exact line numbers.
 */
function sanitizeMigrationSource(source: string, isSqlOnly: boolean): string {
	const chars = Array.from(source);
	const len = source.length;

	// First pass: mask comments outside string literals
	let i = 0;
	let inQuote: string | null = null;
	while (i < len) {
		const ch = source[i] ?? '';
		const next = source[i + 1] ?? '';

		if (inQuote !== null) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === inQuote) {
				inQuote = null;
			}
			i += 1;
			continue;
		}

		if (ch === "'" || ch === '"' || (!isSqlOnly && ch === '`')) {
			inQuote = ch;
			i += 1;
			continue;
		}

		if (!isSqlOnly && ch === '/' && next === '/') {
			const start = i;
			i += 2;
			while (i < len && source[i] !== '\n') {
				i += 1;
			}
			maskRange(chars, start, i);
			continue;
		}

		if (isSqlOnly && ch === '-' && next === '-') {
			const start = i;
			i += 2;
			while (i < len && source[i] !== '\n') {
				i += 1;
			}
			maskRange(chars, start, i);
			continue;
		}

		if (ch === '/' && next === '*') {
			const start = i;
			i += 2;
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
				i += 1;
			}
			i = Math.min(len, i + 2);
			maskRange(chars, start, i);
			continue;
		}

		i += 1;
	}

	const noComments = chars.join('');
	if (isSqlOnly) {
		return noComments;
	}

	// Second pass: mask TypeORM `down(...) { ... }` rollback method bodies so
	// standard reversible migrations that drop newly-created objects in `down()` do not false-positive.
	const downRegex =
		/(?:^|[\n\r;{}])\s*(?:public\s+|protected\s+|private\s+)?(?:async\s+)?down\s*\(/g;
	let match: RegExpExecArray | null;
	while ((match = downRegex.exec(noComments)) !== null) {
		const openParenIndex = match.index + match[0].length - 1;
		const closeParenIndex = findMatchingDelimiter(noComments, openParenIndex, '(', ')');
		if (closeParenIndex === -1) {
			continue;
		}

		// Advance past optional return type annotation to the opening `{`
		let cursor = closeParenIndex + 1;
		while (cursor < len && noComments[cursor] !== '{' && noComments[cursor] !== ';') {
			cursor += 1;
		}
		if (cursor >= len || noComments[cursor] !== '{') {
			continue;
		}

		const closeBraceIndex = findMatchingDelimiter(noComments, cursor, '{', '}');
		if (closeBraceIndex === -1) {
			continue;
		}

		maskRange(chars, cursor, closeBraceIndex + 1);
	}

	// Third pass: join JS/TS string concatenations like `` `ALTER TABLE x ` +\n `ADD COLUMN y NOT NULL` ``
	// while preserving newlines so multi-line concatenated SQL queries are scanned as one statement.
	const afterDownMask = chars.join('');
	const joined = Array.from(afterDownMask);
	const concatRegex = /(['"`])[ \t]*(?:\r?\n[ \t]*)?\+[ \t]*(?:\r?\n[ \t]*)?(['"`])/g;
	while ((match = concatRegex.exec(afterDownMask)) !== null) {
		maskRange(joined, match.index, match.index + match[0].length);
	}

	return joined.join('');
}

function findMatchingDelimiter(
	source: string,
	openIndex: number,
	openChar: string,
	closeChar: string,
): number {
	let depth = 0;
	let inQuote: string | null = null;
	for (let i = openIndex; i < source.length; i += 1) {
		const ch = source[i] ?? '';
		if (inQuote !== null) {
			if (ch === '\\') {
				i += 1;
				continue;
			}
			if (ch === inQuote) {
				inQuote = null;
			}
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			inQuote = ch;
			continue;
		}
		if (ch === openChar) {
			depth += 1;
		} else if (ch === closeChar) {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return -1;
}

/**
 * Split sanitized text into statement chunks separated by `;` so checks like
 * `ADD COLUMN ... NOT NULL` without `DEFAULT` do not bleed across adjacent queries.
 */
function splitStatements(sanitized: string): StatementChunk[] {
	const chunks: StatementChunk[] = [];
	let start = 0;
	const pushChunk = (rawStart: number, end: number): void => {
		let firstNonWs = rawStart;
		while (firstNonWs < end && /\s/.test(sanitized[firstNonWs] ?? '')) {
			firstNonWs += 1;
		}
		if (firstNonWs < end) {
			chunks.push({ text: sanitized.slice(firstNonWs, end), startOffset: firstNonWs });
		}
	};

	for (let i = 0; i < sanitized.length; i += 1) {
		if (sanitized[i] === ';') {
			pushChunk(start, i);
			start = i + 1;
		}
	}
	pushChunk(start, sanitized.length);
	return chunks;
}

function formatSnippet(text: string): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > 140 ? `${collapsed.slice(0, 137)}...` : collapsed;
}

interface RuleCheck {
	rule: string;
	severity: 'error' | 'warning';
	pattern: RegExp;
	message: string;
	filter?: (match: RegExpExecArray, statement: string) => boolean;
}

const MIGRATION_RULES: readonly RuleCheck[] = [
	{
		rule: 'drop-table',
		severity: 'error',
		pattern: /\bDROP\s+TABLE\b|\bdropTable\s*\(/gi,
		message: 'Dropping a table breaks rolling upgrades and older minor releases still querying it',
	},
	{
		rule: 'drop-column',
		severity: 'error',
		pattern: /\bDROP\s+COLUMN\b|\bdropColumns?\s*\(/gi,
		message:
			'Dropping a column breaks mixed-version mains/workers still reading or writing it during rolling upgrades',
	},
	{
		rule: 'rename-column',
		severity: 'error',
		pattern: /\bRENAME\s+COLUMN\b|\brenameColumn\s*\(/gi,
		message:
			'Renaming a column breaks older instances referencing the previous column name during rolling upgrades',
	},
	{
		rule: 'alter-column-type',
		severity: 'error',
		pattern:
			/\bALTER\s+COLUMN\b(?:(?!\bALTER\s+COLUMN\b|['"`]\s*\))[\s\S])*?\b(?:SET\s+DATA\s+)?TYPE\b|\bMODIFY\s+COLUMN\b/gi,
		message: 'Altering a column type can acquire an exclusive table lock or break older readers',
	},
	{
		rule: 'not-null-without-default',
		severity: 'error',
		pattern:
			/\bADD\s+COLUMN\b(?:(?!\bADD\s+COLUMN\b|['"`]\s*\))[\s\S])*?(?<!\bIS\s+)\bNOT\s+NULL\b/gi,
		message:
			'Adding a NOT NULL column without a DEFAULT breaks existing rows and older writers during rolling upgrades',
		filter: (match, statement) => {
			// Examine only the current ADD COLUMN clause (up to next ADD COLUMN or end of query call)
			const colOffset = match[0].search(/\bCOLUMN\b/i);
			const afterAdd = statement.slice(match.index + (colOffset === -1 ? 0 : colOffset + 6));
			const nextClause = afterAdd.search(/\bADD\s+COLUMN\b|['"`]\s*\)/i);
			const clause = nextClause === -1 ? afterAdd : afterAdd.slice(0, nextClause);
			return !/\bDEFAULT\b/i.test(clause);
		},
	},
	{
		rule: 'drop-constraint-or-index-risk',
		severity: 'warning',
		pattern: /\bCREATE\s+UNIQUE\s+INDEX\b(?!\s+CONCURRENTLY\b)/gi,
		message: 'CREATE UNIQUE INDEX without CONCURRENTLY locks writes on large lived-in tables',
	},
];

/**
 * Analyze a single TypeORM migration file or raw SQL source for unsafe minor-release schema changes.
 */
export function analyzeMigrationSource(filePath: string, source: string): CompatFinding[] {
	const isSqlOnly = filePath.toLowerCase().endsWith('.sql');
	const optOutLines = collectOptOutLines(source);
	const lines = source.split('\n');
	const sanitized = sanitizeMigrationSource(source, isSqlOnly);
	const statements = splitStatements(sanitized);
	const findings: CompatFinding[] = [];

	for (const statement of statements) {
		const statementStartLine = offsetToLine(source, statement.startOffset);

		for (const rule of MIGRATION_RULES) {
			const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
			let match: RegExpExecArray | null;
			while ((match = regex.exec(statement.text)) !== null) {
				if (rule.filter && !rule.filter(match, statement.text)) {
					continue;
				}

				const absoluteOffset = statement.startOffset + match.index;
				const matchLine = offsetToLine(source, absoluteOffset);

				if (isOptedOut(optOutLines, matchLine, statementStartLine, lines)) {
					continue;
				}

				findings.push({
					severity: rule.severity,
					rule: rule.rule,
					file: filePath,
					message: `${rule.message} (line ${matchLine})`,
					detail: formatSnippet(match[0]),
				});
			}
		}
	}

	return findings;
}

function collectMigrationFiles(dir: string): string[] {
	const collected: string[] = [];
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === '__tests__' || entry.name === 'node_modules') {
				continue;
			}
			collected.push(...collectMigrationFiles(fullPath));
		} else if (entry.isFile()) {
			const lower = entry.name.toLowerCase();
			if (
				SKIPPED_FILENAMES.has(entry.name) ||
				lower.endsWith('.test.ts') ||
				lower.endsWith('.spec.ts') ||
				lower.endsWith('.d.ts')
			) {
				continue;
			}
			if (lower.endsWith('.ts') || lower.endsWith('.sql')) {
				collected.push(fullPath);
			}
		}
	}
	return collected.sort();
}

function matchesOnlyFiles(
	filePath: string,
	rootDir: string,
	onlyFiles: readonly string[],
): boolean {
	const resolvedFile = path.resolve(filePath);
	const relativeFile = path.relative(rootDir, filePath);
	const baseName = path.basename(filePath);

	return onlyFiles.some((filter) => {
		if (filter === baseName || filter === relativeFile || filter === filePath) {
			return true;
		}
		return path.resolve(filter) === resolvedFile || path.resolve(rootDir, filter) === resolvedFile;
	});
}

/**
 * Scan a directory of TypeORM migration files and return an aggregated compatibility report.
 */
export function analyzeMigrationsDirectory(
	dir: string,
	options?: AnalyzeMigrationsOptions,
): CompatReport {
	const allFiles = collectMigrationFiles(dir);
	const files =
		options?.onlyFiles !== undefined
			? allFiles.filter((file) => matchesOnlyFiles(file, dir, options.onlyFiles ?? []))
			: allFiles;

	const findings: CompatFinding[] = [];
	for (const filePath of files) {
		const source = fs.readFileSync(filePath, 'utf8');
		findings.push(...analyzeMigrationSource(filePath, source));
	}

	return summarizeReport('migration-safety', findings);
}
