import fs from 'node:fs';
import path from 'node:path';

import type { CompatFinding, CompatReport } from './types';
import { summarizeReport } from './types';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteContract {
	method: HttpMethod;
	path: string;
	file: string;
	handler: string;
	globalScopes: string[];
	projectScopes: string[];
	licenseFlag: string | null;
	skipAuth: boolean;
}

interface ParsedDecorator {
	name: string;
	argsText: string;
}

const HTTP_DECORATORS: ReadonlyMap<string, HttpMethod> = new Map([
	['Get', 'GET'],
	['Post', 'POST'],
	['Put', 'PUT'],
	['Patch', 'PATCH'],
	['Delete', 'DELETE'],
]);

function uniqueSorted(values: readonly string[]): string[] {
	return Array.from(new Set(values)).sort();
}

/**
 * Join controller basePath and route path into a clean normalized path like `/projects/:projectId`.
 */
function joinRoutePath(basePath: string, routePath: string): string {
	const raw = `${basePath}/${routePath}`;
	const normalized = raw.replace(/\/+/g, '/');
	if (normalized.length > 1 && normalized.endsWith('/')) {
		return normalized.slice(0, -1);
	}
	return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

/**
 * Extract all string literal values inside a decorator argument text.
 */
function extractStringLiterals(argsText: string): string[] {
	const values: string[] = [];
	let i = 0;
	while (i < argsText.length) {
		const ch = argsText[i] ?? '';
		if (ch === '/' && argsText[i + 1] === '/') {
			while (i < argsText.length && argsText[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (ch === '/' && argsText[i + 1] === '*') {
			i += 2;
			while (i < argsText.length && !(argsText[i] === '*' && argsText[i + 1] === '/')) {
				i += 1;
			}
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			const quote = ch;
			i += 1;
			let value = '';
			while (i < argsText.length && argsText[i] !== quote) {
				if (argsText[i] === '\\' && i + 1 < argsText.length) {
					value += argsText[i + 1];
					i += 2;
					continue;
				}
				value += argsText[i];
				i += 1;
			}
			i += 1; // closing quote
			values.push(value);
			continue;
		}
		i += 1;
	}
	return values;
}

/**
 * Extract the first string literal argument from decorator arguments (or `null` if none).
 */
function extractFirstStringLiteral(argsText: string): string | null {
	const literals = extractStringLiterals(argsText);
	return literals[0] ?? null;
}

function isIdentStart(ch: string): boolean {
	return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
	return /[A-Za-z0-9_$]/.test(ch);
}

function skipWhitespaceAndComments(source: string, start: number): number {
	let i = start;
	const len = source.length;
	while (i < len) {
		const ch = source[i] ?? '';
		const next = source[i + 1] ?? '';
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < len && source[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
				i += 1;
			}
			i = Math.min(len, i + 2);
			continue;
		}
		break;
	}
	return i;
}

function readBalancedParens(
	source: string,
	openIndex: number,
): { content: string; endIndex: number } {
	const len = source.length;
	let depth = 0;
	let inQuote: string | null = null;
	let i = openIndex;

	while (i < len) {
		const ch = source[i] ?? '';
		const next = source[i + 1] ?? '';

		if (inQuote !== null) {
			if (ch === '\\') {
				i += 2;
				continue;
			}
			if (ch === inQuote) {
				inQuote = null;
			}
			i += 1;
			continue;
		}

		if (ch === '/' && next === '/') {
			i += 2;
			while (i < len && source[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
				i += 1;
			}
			i = Math.min(len, i + 2);
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			inQuote = ch;
			i += 1;
			continue;
		}
		if (ch === '(') {
			depth += 1;
		} else if (ch === ')') {
			depth -= 1;
			if (depth === 0) {
				return { content: source.slice(openIndex + 1, i), endIndex: i + 1 };
			}
		}
		i += 1;
	}

	return { content: source.slice(openIndex + 1), endIndex: len };
}

function readDecorator(
	source: string,
	atIndex: number,
): { decorator: ParsedDecorator; nextIndex: number } | null {
	let i = atIndex + 1;
	if (i >= source.length || !isIdentStart(source[i] ?? '')) {
		return null;
	}
	const nameStart = i;
	while (i < source.length && isIdentPart(source[i] ?? '')) {
		i += 1;
	}
	const name = source.slice(nameStart, i);

	const afterName = skipWhitespaceAndComments(source, i);
	if (source[afterName] === '(') {
		const { content, endIndex } = readBalancedParens(source, afterName);
		return { decorator: { name, argsText: content }, nextIndex: endIndex };
	}

	return { decorator: { name, argsText: '' }, nextIndex: i };
}

function buildRoutesFromDecorators(
	filePath: string,
	basePath: string,
	handler: string,
	decorators: readonly ParsedDecorator[],
): RouteContract[] {
	const httpDecorators = decorators.filter((d) => HTTP_DECORATORS.has(d.name));
	if (httpDecorators.length === 0) {
		return [];
	}

	const globalScopes: string[] = [];
	const projectScopes: string[] = [];
	let licenseFlag: string | null = null;
	let hasSkipAuthDecorator = false;

	for (const dec of decorators) {
		if (dec.name === 'GlobalScope') {
			globalScopes.push(...extractStringLiterals(dec.argsText));
		} else if (dec.name === 'ProjectScope') {
			projectScopes.push(...extractStringLiterals(dec.argsText));
		} else if (dec.name === 'Licensed') {
			const flag = extractFirstStringLiteral(dec.argsText);
			if (flag !== null) {
				licenseFlag = flag;
			}
		} else if (dec.name === 'SkipAuth') {
			hasSkipAuthDecorator = true;
		}
	}

	const routes: RouteContract[] = [];
	for (const httpDec of httpDecorators) {
		const method = HTTP_DECORATORS.get(httpDec.name);
		if (!method) {
			continue;
		}
		const routePath = extractFirstStringLiteral(httpDec.argsText) ?? '/';
		const optionsSkipAuth =
			/\bskipAuth\s*:\s*true\b/.test(httpDec.argsText) ||
			/\ballowUnauthenticated\s*:\s*true\b/.test(httpDec.argsText);

		routes.push({
			method,
			path: joinRoutePath(basePath, routePath),
			file: filePath,
			handler,
			globalScopes: uniqueSorted(globalScopes),
			projectScopes: uniqueSorted(projectScopes),
			licenseFlag,
			skipAuth: hasSkipAuthDecorator || optionsSkipAuth,
		});
	}

	return routes;
}

const METHOD_MODIFIERS = new Set([
	'public',
	'private',
	'protected',
	'async',
	'static',
	'readonly',
	'override',
]);

/**
 * Parse an n8n controller TypeScript source file and extract its HTTP route RBAC contracts.
 */
export function extractRoutesFromControllerSource(
	filePath: string,
	source: string,
): RouteContract[] {
	const routes: RouteContract[] = [];
	const len = source.length;

	let i = 0;
	let braceDepth = 0;
	let parenDepth = 0;
	let inQuote: string | null = null;

	let pendingBasePath: string | null = null;
	let activeClassDepth: number | null = null;
	let activeBasePath = '/';
	let pendingMethodDecorators: ParsedDecorator[] = [];

	while (i < len) {
		const ch = source[i] ?? '';
		const next = source[i + 1] ?? '';

		// Handle string literals
		if (inQuote !== null) {
			if (ch === '\\') {
				i += 2;
				continue;
			}
			if (ch === inQuote) {
				inQuote = null;
			}
			i += 1;
			continue;
		}

		// Skip comments
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < len && source[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
				i += 1;
			}
			i = Math.min(len, i + 2);
			continue;
		}

		// Enter string literal
		if (ch === "'" || ch === '"' || ch === '`') {
			inQuote = ch;
			i += 1;
			continue;
		}

		// Top-level decorators & class declarations
		if (braceDepth === 0 && parenDepth === 0) {
			if (ch === '@') {
				const parsed = readDecorator(source, i);
				if (parsed) {
					if (parsed.decorator.name === 'RestController') {
						pendingBasePath = extractFirstStringLiteral(parsed.decorator.argsText) ?? '/';
					}
					i = parsed.nextIndex;
					continue;
				}
			}

			if (
				ch === 'c' &&
				source.startsWith('class', i) &&
				(i === 0 || !isIdentPart(source[i - 1] ?? '')) &&
				!isIdentPart(source[i + 5] ?? '')
			) {
				// Advance to the class opening `{`
				let cursor = i + 5;
				while (cursor < len && source[cursor] !== '{') {
					cursor += 1;
				}
				if (cursor < len && source[cursor] === '{') {
					braceDepth += 1;
					activeClassDepth = braceDepth;
					activeBasePath = pendingBasePath ?? '/';
					pendingBasePath = null;
					pendingMethodDecorators = [];
					i = cursor + 1;
					continue;
				}
			}
		}

		// Inside active class body at member level
		if (activeClassDepth !== null && braceDepth === activeClassDepth && parenDepth === 0) {
			if (ch === '@') {
				const parsed = readDecorator(source, i);
				if (parsed) {
					pendingMethodDecorators.push(parsed.decorator);
					i = parsed.nextIndex;
					continue;
				}
			}

			if (pendingMethodDecorators.length > 0 && isIdentStart(ch)) {
				// Read potential method modifiers and method name
				let cursor = i;
				let lastIdent = '';
				while (cursor < len) {
					cursor = skipWhitespaceAndComments(source, cursor);
					if (cursor >= len || !isIdentStart(source[cursor] ?? '')) {
						break;
					}
					const start = cursor;
					while (cursor < len && isIdentPart(source[cursor] ?? '')) {
						cursor += 1;
					}
					const word = source.slice(start, cursor);
					if (METHOD_MODIFIERS.has(word)) {
						continue;
					}
					lastIdent = word;
					break;
				}

				const afterName = skipWhitespaceAndComments(source, cursor);
				// Handle generic methods like `foo<T>(...)` as well as normal `foo(...)`
				let paramStart = afterName;
				if (source[paramStart] === '<') {
					let angleDepth = 0;
					while (paramStart < len) {
						if (source[paramStart] === '<') angleDepth += 1;
						else if (source[paramStart] === '>') {
							angleDepth -= 1;
							if (angleDepth === 0) {
								paramStart = skipWhitespaceAndComments(source, paramStart + 1);
								break;
							}
						}
						paramStart += 1;
					}
				}

				if (lastIdent.length > 0 && source[paramStart] === '(') {
					routes.push(
						...buildRoutesFromDecorators(
							filePath,
							activeBasePath,
							lastIdent,
							pendingMethodDecorators,
						),
					);
					pendingMethodDecorators = [];
					i = paramStart;
					continue;
				}

				// Not a method (e.g. a decorated class property): clear pending decorators
				pendingMethodDecorators = [];
			}

			if (ch === ';') {
				pendingMethodDecorators = [];
			}
		}

		// Track delimiter depths
		if (ch === '{') {
			braceDepth += 1;
		} else if (ch === '}') {
			if (activeClassDepth !== null && braceDepth === activeClassDepth) {
				activeClassDepth = null;
				activeBasePath = '/';
				pendingMethodDecorators = [];
			}
			braceDepth = Math.max(0, braceDepth - 1);
		} else if (ch === '(') {
			parenDepth += 1;
		} else if (ch === ')') {
			parenDepth = Math.max(0, parenDepth - 1);
		}

		i += 1;
	}

	return routes;
}

function collectControllerFiles(dir: string): string[] {
	const files: string[] = [];
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === '__tests__' || entry.name === 'node_modules') {
				continue;
			}
			files.push(...collectControllerFiles(fullPath));
		} else if (entry.isFile()) {
			const lower = entry.name.toLowerCase();
			if (
				lower.endsWith('.ts') &&
				!lower.endsWith('.test.ts') &&
				!lower.endsWith('.spec.ts') &&
				!lower.endsWith('.d.ts')
			) {
				files.push(fullPath);
			}
		}
	}
	return files.sort();
}

/**
 * Recursively scan a directory of controller TypeScript files and extract all route RBAC contracts.
 */
export function scanControllersDirectory(dir: string): RouteContract[] {
	const files = collectControllerFiles(dir);
	const routes: RouteContract[] = [];
	for (const filePath of files) {
		const source = fs.readFileSync(filePath, 'utf8');
		routes.push(...extractRoutesFromControllerSource(filePath, source));
	}
	return routes;
}

function routeKey(route: RouteContract): string {
	return `${route.method} ${route.path}`;
}

/**
 * Compare baseline vs candidate HTTP route RBAC contracts for backwards-incompatible or security-sensitive changes.
 */
export function diffRbacContracts(
	baseline: readonly RouteContract[],
	candidate: readonly RouteContract[],
): CompatReport {
	const findings: CompatFinding[] = [];
	const candidateMap = new Map<string, RouteContract>();
	for (const route of candidate) {
		candidateMap.set(routeKey(route), route);
	}

	const sortedBaseline = [...baseline].sort((a, b) => routeKey(a).localeCompare(routeKey(b)));

	for (const base of sortedBaseline) {
		const key = routeKey(base);
		const cand = candidateMap.get(key);

		if (!cand) {
			findings.push({
				severity: 'error',
				rule: 'route-removed',
				file: base.file,
				message: `Route "${key}" (${base.handler}) was removed in candidate`,
			});
			continue;
		}

		// Auth dropped: previously authenticated route is now unauthenticated
		if (!base.skipAuth && cand.skipAuth) {
			findings.push({
				severity: 'error',
				rule: 'auth-dropped',
				file: cand.file,
				message: `Route "${key}" (${cand.handler}) newly bypasses authentication (@SkipAuth / skipAuth)`,
			});
		}

		// Global & project scopes diff
		const baseGlobal = new Set(base.globalScopes);
		const candGlobal = new Set(cand.globalScopes);
		const baseProject = new Set(base.projectScopes);
		const candProject = new Set(cand.projectScopes);

		for (const scope of cand.globalScopes) {
			if (!baseGlobal.has(scope)) {
				findings.push({
					severity: 'warning',
					rule: 'scope-tightened',
					file: cand.file,
					message: `Route "${key}" added required global scope "${scope}"`,
					detail: `Handler: ${cand.handler}`,
				});
			}
		}

		for (const scope of cand.projectScopes) {
			if (!baseProject.has(scope)) {
				findings.push({
					severity: 'warning',
					rule: 'scope-tightened',
					file: cand.file,
					message: `Route "${key}" added required project scope "${scope}"`,
					detail: `Handler: ${cand.handler}`,
				});
			}
		}

		for (const scope of base.globalScopes) {
			if (!candGlobal.has(scope)) {
				findings.push({
					severity: 'error',
					rule: 'scope-loosened',
					file: cand.file,
					message: `Route "${key}" removed required global scope "${scope}"`,
					detail: `Handler: ${cand.handler}`,
				});
			}
		}

		for (const scope of base.projectScopes) {
			if (!candProject.has(scope)) {
				findings.push({
					severity: 'error',
					rule: 'scope-loosened',
					file: cand.file,
					message: `Route "${key}" removed required project scope "${scope}"`,
					detail: `Handler: ${cand.handler}`,
				});
			}
		}

		// License gate added, changed, or removed
		if (base.licenseFlag !== cand.licenseFlag) {
			const transition = `${base.licenseFlag ?? 'none'} -> ${cand.licenseFlag ?? 'none'}`;
			findings.push({
				severity: 'warning',
				rule: 'license-gate-changed',
				file: cand.file,
				message: `Route "${key}" changed @Licensed gate (${transition})`,
				detail: `Handler: ${cand.handler}`,
			});
		}
	}

	return summarizeReport('rbac-contract', findings);
}
