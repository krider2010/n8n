import { describe, expect, it } from 'vitest';

import { runStaticGate } from '../index';
import type { NodeContractSnapshot } from '../node-contract';
import { diffNodeContracts, extractNodeContractFromDescription } from '../node-contract';

function makeSnapshot(overrides: Partial<NodeContractSnapshot> = {}): NodeContractSnapshot {
	return {
		name: 'n8n-nodes-base.set',
		versions: [3, 3.1, 3.2],
		defaultVersion: 3.2,
		credentials: [],
		requiredCredentials: [],
		propertyDefaults: {
			mode: 'manual',
			duplicateItem: false,
			duplicateCount: 0,
		},
		outputNames: ['main'],
		...overrides,
	};
}

describe('extractNodeContractFromDescription', () => {
	it('extracts normalized contract from an INodeTypeDescription-like object', () => {
		const desc = {
			displayName: 'HTTP Request',
			name: 'httpRequest',
			version: [4.2, 4, 4.1, 4.2],
			defaultVersion: 4.2,
			credentials: [
				{ name: 'httpBasicAuth', required: true },
				{ name: 'httpHeaderAuth', required: false },
				{ name: 'oAuth2Api' },
			],
			properties: [
				{ name: 'method', type: 'options', default: 'GET' },
				{ name: 'url', type: 'string', default: '' },
				{ name: 'sendHeaders', type: 'boolean', default: false },
				{ name: 'options', type: 'collection', default: {} },
				{ name: 'method', type: 'options', default: 'POST' }, // duplicate name keeps first
			],
			outputNames: ['Response'],
		};

		const snap = extractNodeContractFromDescription(desc);
		expect(snap).toEqual({
			name: 'httpRequest',
			versions: [4, 4.1, 4.2],
			defaultVersion: 4.2,
			credentials: ['httpBasicAuth', 'httpHeaderAuth', 'oAuth2Api'],
			requiredCredentials: ['httpBasicAuth'],
			propertyDefaults: {
				method: 'GET',
				url: '',
				sendHeaders: false,
				options: {},
			},
			outputNames: ['Response'],
		});
	});

	it('extracts single numeric version and named output objects', () => {
		const snap = extractNodeContractFromDescription({
			name: 'if',
			version: 2,
			outputs: [
				{ type: 'main', displayName: 'true' },
				{ type: 'main', displayName: 'false' },
			],
			properties: [],
		});

		expect(snap).toEqual({
			name: 'if',
			versions: [2],
			credentials: [],
			requiredCredentials: [],
			propertyDefaults: {},
			outputNames: ['true', 'false'],
		});
	});

	it('returns null for invalid or non-node values', () => {
		expect(extractNodeContractFromDescription(null)).toBeNull();
		expect(extractNodeContractFromDescription('set')).toBeNull();
		expect(extractNodeContractFromDescription({})).toBeNull();
		expect(extractNodeContractFromDescription({ name: '' })).toBeNull();
		expect(extractNodeContractFromDescription({ name: 'missingVersion' })).toBeNull();
	});
});

describe('diffNodeContracts', () => {
	it('passes when contracts are identical or purely additive', () => {
		const baseline = [makeSnapshot()];
		const candidate = [
			makeSnapshot({
				versions: [3, 3.1, 3.2, 3.3],
				defaultVersion: 3.3,
				propertyDefaults: {
					mode: 'manual',
					duplicateItem: false,
					duplicateCount: 0,
					includeOtherFields: false,
				},
			}),
			makeSnapshot({ name: 'n8n-nodes-base.newNode', versions: [1], defaultVersion: 1 }),
		];

		const report = diffNodeContracts(baseline, candidate);
		expect(report.passed).toBe(true);
		expect(report.findings).toHaveLength(0);
	});

	it('detects node-removed as an error', () => {
		const report = diffNodeContracts([makeSnapshot()], []);
		expect(report.passed).toBe(false);
		expect(report.findings).toHaveLength(1);
		expect(report.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'node-removed',
			file: 'n8n-nodes-base.set',
		});
	});

	it('detects node-version-removed as an error', () => {
		const baseline = [makeSnapshot({ versions: [1, 2, 3] })];
		const candidate = [makeSnapshot({ versions: [2, 3] })];

		const report = diffNodeContracts(baseline, candidate);
		expect(report.passed).toBe(false);
		expect(report.findings).toHaveLength(1);
		expect(report.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'node-version-removed',
			file: 'n8n-nodes-base.set',
		});
	});

	it('detects credential-required-added without a typeVersion bump, but allows it when version is bumped or credential is optional', () => {
		// Case 1: required credential added on same version -> error
		const reportUnbumped = diffNodeContracts(
			[makeSnapshot({ credentials: ['slackApi'], requiredCredentials: ['slackApi'] })],
			[
				makeSnapshot({
					credentials: ['slackApi', 'slackOAuth2Api'],
					requiredCredentials: ['slackApi', 'slackOAuth2Api'],
				}),
			],
		);
		expect(reportUnbumped.passed).toBe(false);
		expect(reportUnbumped.findings).toHaveLength(1);
		expect(reportUnbumped.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'credential-required-added',
		});

		// Case 2: falls back to `credentials` when `requiredCredentials` is omitted
		const reportFallback = diffNodeContracts(
			[{ name: 'custom', versions: [1], credentials: [], propertyDefaults: {} }],
			[{ name: 'custom', versions: [1], credentials: ['myApi'], propertyDefaults: {} }],
		);
		expect(reportFallback.passed).toBe(false);
		expect(reportFallback.findings[0]?.rule).toBe('credential-required-added');

		// Case 3: optional credential added (not in requiredCredentials) -> pass
		const reportOptional = diffNodeContracts(
			[makeSnapshot({ credentials: [], requiredCredentials: [] })],
			[makeSnapshot({ credentials: ['optionalApi'], requiredCredentials: [] })],
		);
		expect(reportOptional.passed).toBe(true);
		expect(reportOptional.findings).toHaveLength(0);

		// Case 4: required credential added WITH typeVersion bump -> pass
		const reportBumped = diffNodeContracts(
			[makeSnapshot({ versions: [1], credentials: [], requiredCredentials: [] })],
			[
				makeSnapshot({
					versions: [1, 2],
					credentials: ['newApi'],
					requiredCredentials: ['newApi'],
				}),
			],
		);
		expect(reportBumped.passed).toBe(true);
		expect(reportBumped.findings).toHaveLength(0);
	});

	it('detects default-value-changed on same typeVersion and ignores key-order-only object differences', () => {
		const baseline = [
			makeSnapshot({
				propertyDefaults: {
					mode: 'manual',
					options: { a: 1, b: [1, 2] },
				},
			}),
		];
		const candidate = [
			makeSnapshot({
				propertyDefaults: {
					mode: 'raw',
					options: { b: [1, 2], a: 1 },
				},
			}),
		];

		const warnReport = diffNodeContracts(baseline, candidate);
		expect(warnReport.passed).toBe(true);
		expect(warnReport.warningCount).toBe(1);
		expect(warnReport.findings[0]).toMatchObject({
			severity: 'warning',
			rule: 'default-value-changed',
		});

		const strictReport = diffNodeContracts(baseline, candidate, {
			defaultChangeSeverity: 'error',
		});
		expect(strictReport.passed).toBe(false);
		expect(strictReport.errorCount).toBe(1);
	});

	it('detects property-removed without a typeVersion bump and respects falsy defaults', () => {
		const baseline = [
			makeSnapshot({
				propertyDefaults: {
					keepEmpty: '',
					keepZero: 0,
					keepFalse: false,
					removedProp: 'abc',
				},
			}),
		];
		const candidate = [
			makeSnapshot({
				propertyDefaults: {
					keepEmpty: '',
					keepZero: 0,
					keepFalse: false,
				},
			}),
		];

		const report = diffNodeContracts(baseline, candidate);
		expect(report.passed).toBe(false);
		expect(report.findings).toHaveLength(1);
		expect(report.findings[0]).toMatchObject({
			severity: 'error',
			rule: 'property-removed',
		});
		expect(report.findings[0]?.message).toContain('removedProp');

		// Allowed when a new typeVersion is added
		const bumpedReport = diffNodeContracts(baseline, [
			makeSnapshot({
				versions: [3, 3.1, 3.2, 4],
				propertyDefaults: {
					keepEmpty: '',
					keepZero: 0,
					keepFalse: false,
				},
			}),
		]);
		expect(bumpedReport.passed).toBe(true);
	});

	it('runs end-to-end through runStaticGate', () => {
		const result = runStaticGate({
			nodeContracts: {
				baseline: [makeSnapshot()],
				candidate: [],
			},
		});
		expect(result.passed).toBe(false);
		expect(result.errorCount).toBe(1);
		expect(result.reports).toHaveLength(1);
	});
});
