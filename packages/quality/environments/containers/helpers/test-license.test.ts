import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import {
	appendNodeOptionsRequire,
	buildTestLicensePreloadScript,
	createTestLicenseMountAndEnv,
	resolveTestLicenseConfig,
	TEST_LICENSE_CONFIG_ENV_VAR,
	TEST_LICENSE_PRELOAD_CONTAINER_PATH,
	type TestLicenseConfig,
} from './test-license';

interface ProbeResult {
	initialized: boolean;
	shutDown: boolean;
	isInitialized: boolean;
	isValid: boolean;
	invalidReasons: string[];
	consumerId: string;
	isEphemeral: boolean;
	deviceFingerprint: string;
	planName: unknown;
	planNameViaGetValue: unknown;
	features: Record<string, boolean>;
	quotas: Record<string, unknown>;
	quotasViaGetValue: Record<string, unknown>;
	entitlements: Array<{
		id: string;
		isMainPlan: unknown;
		validFromMs: number;
		validToIso: string;
		planName: unknown;
	}>;
}

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createMockSdkWorkspace(preloadScript: string) {
	const dir = mkdtempSync(join(tmpdir(), 'n8n-test-license-'));
	tempDirs.push(dir);

	const sdkDistDir = join(dir, 'node_modules', '@n8n_io', 'license-sdk', 'dist');
	mkdirSync(sdkDistDir, { recursive: true });

	writeFileSync(
		join(dir, 'node_modules', '@n8n_io', 'license-sdk', 'package.json'),
		JSON.stringify({
			name: '@n8n_io/license-sdk',
			version: '2.23.0',
			main: 'dist/LicenseManager.js',
		}),
	);

	// Intentionally throw on every real SDK method to prove the preload intercepts them all.
	writeFileSync(
		join(sdkDistDir, 'LicenseManager.js'),
		`'use strict';
class LicenseManager {
	constructor(config) {
		this.config = config;
	}
	get isInitialized() {
		return false;
	}
	async initialize() {
		throw new Error('real LicenseManager.initialize must not run');
	}
	async shutdown() {
		throw new Error('real LicenseManager.shutdown must not run');
	}
	hasFeatureEnabled() {
		throw new Error('real LicenseManager.hasFeatureEnabled must not run');
	}
	getFeatureValue() {
		throw new Error('real LicenseManager.getFeatureValue must not run');
	}
	isValid() {
		throw new Error('real LicenseManager.isValid must not run');
	}
	getInvalidReasons() {
		throw new Error('real LicenseManager.getInvalidReasons must not run');
	}
	getCurrentEntitlements() {
		throw new Error('real LicenseManager.getCurrentEntitlements must not run');
	}
	getConsumerId() {
		throw new Error('real LicenseManager.getConsumerId must not run');
	}
	isEphemeral() {
		throw new Error('real LicenseManager.isEphemeral must not run');
	}
	getDeviceFingerprint() {
		throw new Error('real LicenseManager.getDeviceFingerprint must not run');
	}
}
module.exports = { LicenseManager };
`,
	);

	const preloadPath = join(dir, 'n8n-test-license-preload.cjs');
	writeFileSync(preloadPath, preloadScript);

	return { dir, preloadPath };
}

function runSubprocessProbe(options: {
	config: boolean | TestLicenseConfig;
	requireSpec?: string;
	passEnvConfig?: boolean;
	featuresToCheck: string[];
	quotasToCheck: string[];
}): ProbeResult {
	const resolved = resolveTestLicenseConfig(options.config)!;
	const preloadScript = buildTestLicensePreloadScript(resolved);
	const { dir, preloadPath } = createMockSdkWorkspace(preloadScript);

	const probeScriptPath = join(dir, 'probe.cjs');
	const requireSpec = options.requireSpec ?? '@n8n_io/license-sdk';
	writeFileSync(
		probeScriptPath,
		`'use strict';
(async () => {
	const { LicenseManager } = require(${JSON.stringify(requireSpec)});
	const manager = new LicenseManager({ server: 'https://unreachable.invalid' });
	await manager.initialize();

	const features = {};
	for (const key of ${JSON.stringify(options.featuresToCheck)}) {
		features[key] = manager.hasFeatureEnabled(key);
	}

	const quotas = {};
	const quotasViaGetValue = {};
	for (const key of ${JSON.stringify(options.quotasToCheck)}) {
		quotas[key] = manager.getFeatureValue(key);
		quotasViaGetValue[key] = manager.getValue(key);
	}

	const entitlements = manager.getCurrentEntitlements().map((entitlement) => ({
		id: entitlement.id,
		isMainPlan: entitlement.productMetadata?.terms?.isMainPlan,
		validFromMs: entitlement.validFrom.getTime(),
		validToIso: entitlement.validTo.toISOString(),
		planName: entitlement.features?.planName,
	}));

	const result = {
		initialized: true,
		isInitialized: manager.isInitialized,
		isValid: manager.isValid(),
		invalidReasons: manager.getInvalidReasons(),
		consumerId: manager.getConsumerId(),
		isEphemeral: manager.isEphemeral(),
		deviceFingerprint: manager.getDeviceFingerprint(),
		planName: manager.getFeatureValue('planName'),
		planNameViaGetValue: manager.getValue('planName'),
		features,
		quotas,
		quotasViaGetValue,
		entitlements,
		shutDown: false,
	};

	await manager.shutdown();
	result.shutDown = true;

	process.stdout.write(JSON.stringify(result));
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
`,
	);

	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env[TEST_LICENSE_CONFIG_ENV_VAR];
	if (options.passEnvConfig) {
		env[TEST_LICENSE_CONFIG_ENV_VAR] = JSON.stringify(resolved);
	}

	const stdout = execFileSync(process.execPath, ['--require', preloadPath, probeScriptPath], {
		cwd: dir,
		env,
		encoding: 'utf8',
	});

	return JSON.parse(stdout) as ProbeResult;
}

describe('test-license preload helper', () => {
	test('resolveTestLicenseConfig returns undefined when disabled and defaults to enterprise when true', () => {
		expect(resolveTestLicenseConfig(undefined)).toBeUndefined();
		expect(resolveTestLicenseConfig(false)).toBeUndefined();

		const resolved = resolveTestLicenseConfig(true);
		expect(resolved).toMatchObject({
			plan: 'enterprise',
			planName: 'Enterprise',
			features: {
				'feat:apiDisabled': false,
				'feat:showNonProdBanner': false,
			},
			quotas: {
				'quota:users': -1,
				'quota:activeWorkflows': -1,
				'quota:maxTeamProjects': -1,
			},
		});
	});

	test('appendNodeOptionsRequire appends safely without duplicating existing --require flags', () => {
		expect(appendNodeOptionsRequire(undefined)).toBe(
			`--require ${TEST_LICENSE_PRELOAD_CONTAINER_PATH}`,
		);
		expect(appendNodeOptionsRequire('--expose-gc')).toBe(
			`--expose-gc --require ${TEST_LICENSE_PRELOAD_CONTAINER_PATH}`,
		);
		expect(
			appendNodeOptionsRequire(`--expose-gc --require ${TEST_LICENSE_PRELOAD_CONTAINER_PATH}`),
		).toBe(`--expose-gc --require ${TEST_LICENSE_PRELOAD_CONTAINER_PATH}`);
		expect(
			appendNodeOptionsRequire(`--require=${TEST_LICENSE_PRELOAD_CONTAINER_PATH} --expose-gc`),
		).toBe(`--require=${TEST_LICENSE_PRELOAD_CONTAINER_PATH} --expose-gc`);
	});

	test('createTestLicenseMountAndEnv builds mount file and NODE_OPTIONS + config env', () => {
		const built = createTestLicenseMountAndEnv({ plan: 'pro' }, '--expose-gc');
		expect(built).toBeDefined();
		expect(built!.file.target).toBe(TEST_LICENSE_PRELOAD_CONTAINER_PATH);
		expect(built!.file.content).toContain('Module._load');
		expect(built!.env.NODE_OPTIONS).toBe(
			`--expose-gc --require ${TEST_LICENSE_PRELOAD_CONTAINER_PATH}`,
		);
		expect(JSON.parse(built!.env[TEST_LICENSE_CONFIG_ENV_VAR])).toMatchObject({
			plan: 'pro',
			planName: 'Pro',
		});
	});

	test('patches LicenseManager accurately for enterprise plan via node --require', () => {
		const probe = runSubprocessProbe({
			config: true,
			featuresToCheck: [
				'feat:multipleMainInstances',
				'feat:saml',
				'feat:sourceControl',
				'feat:futureUnknownFeature',
				'feat:apiDisabled',
				'feat:showNonProdBanner',
			],
			quotasToCheck: [
				'quota:users',
				'quota:activeWorkflows',
				'quota:maxTeamProjects',
				'quota:workflowHistory:prune',
				'quota:workflowHistoryPrune',
				'quota:insights:maxHistoryDays',
				'quota:futureUnknownQuota',
			],
		});

		expect(probe.initialized).toBe(true);
		expect(probe.shutDown).toBe(true);
		expect(probe.isInitialized).toBe(true);
		expect(probe.isValid).toBe(true);
		expect(probe.invalidReasons).toEqual([]);
		expect(probe.consumerId).toBe('test-license-consumer');
		expect(probe.isEphemeral).toBe(false);
		expect(probe.deviceFingerprint).toBe('test-license-device-fingerprint-00000000');
		expect(probe.planName).toBe('Enterprise');
		expect(probe.planNameViaGetValue).toBe('Enterprise');

		expect(probe.features).toEqual({
			'feat:multipleMainInstances': true,
			'feat:saml': true,
			'feat:sourceControl': true,
			'feat:futureUnknownFeature': true,
			'feat:apiDisabled': false,
			'feat:showNonProdBanner': false,
		});

		for (const value of Object.values(probe.quotas)) {
			expect(value).toBe(-1);
		}
		expect(probe.quotasViaGetValue).toEqual(probe.quotas);

		expect(probe.entitlements).toEqual([
			{
				id: 'test-license-enterprise',
				isMainPlan: true,
				validFromMs: 0,
				validToIso: '2099-01-01T00:00:00.000Z',
				planName: 'Enterprise',
			},
		]);
	});

	test('patches LicenseManager accurately for pro plan via node --require', () => {
		const probe = runSubprocessProbe({
			config: { plan: 'pro' },
			passEnvConfig: true,
			featuresToCheck: [
				'feat:sharing',
				'feat:variables',
				'feat:multipleMainInstances',
				'feat:saml',
				'feat:apiDisabled',
			],
			quotasToCheck: ['quota:users', 'quota:maxTeamProjects', 'quota:insights:maxHistoryDays'],
		});

		expect(probe.isValid).toBe(true);
		expect(probe.invalidReasons).toEqual([]);
		expect(probe.planName).toBe('Pro');
		expect(probe.features).toEqual({
			'feat:sharing': true,
			'feat:variables': true,
			'feat:multipleMainInstances': false,
			'feat:saml': false,
			'feat:apiDisabled': false,
		});
		expect(probe.quotas).toEqual({
			'quota:users': -1,
			'quota:maxTeamProjects': 3,
			'quota:insights:maxHistoryDays': 30,
		});
		expect(probe.entitlements).toEqual([
			{
				id: 'test-license-pro',
				isMainPlan: true,
				validFromMs: 0,
				validToIso: '2099-01-01T00:00:00.000Z',
				planName: 'Pro',
			},
		]);
	});

	test('patches LicenseManager accurately for community plan with no features', () => {
		const probe = runSubprocessProbe({
			config: { plan: 'community' },
			featuresToCheck: ['feat:sharing', 'feat:multipleMainInstances', 'feat:apiDisabled'],
			quotasToCheck: ['quota:users', 'quota:maxTeamProjects'],
		});

		expect(probe.isValid).toBe(false);
		expect(probe.invalidReasons).toEqual([]);
		expect(probe.planName).toBe('Community');
		expect(probe.features).toEqual({
			'feat:sharing': false,
			'feat:multipleMainInstances': false,
			'feat:apiDisabled': false,
		});
		expect(probe.quotas).toEqual({});
		expect(probe.entitlements).toEqual([]);
	});

	test('applies explicit feature, quota, and planName overrides over plan defaults and patches deep dist paths', () => {
		const probe = runSubprocessProbe({
			config: {
				plan: 'enterprise',
				planName: 'Enterprise QA Override',
				features: {
					'feat:saml': false,
					'feat:showNonProdBanner': true,
				},
				quotas: {
					'quota:users': 25,
				},
			},
			requireSpec: '@n8n_io/license-sdk/dist/LicenseManager.js',
			passEnvConfig: true,
			featuresToCheck: [
				'feat:saml',
				'feat:showNonProdBanner',
				'feat:apiDisabled',
				'feat:multipleMainInstances',
			],
			quotasToCheck: ['quota:users', 'quota:activeWorkflows'],
		});

		expect(probe.isValid).toBe(true);
		expect(probe.planName).toBe('Enterprise QA Override');
		expect(probe.features).toEqual({
			'feat:saml': false,
			'feat:showNonProdBanner': true,
			'feat:apiDisabled': false,
			'feat:multipleMainInstances': true,
		});
		expect(probe.quotas).toEqual({
			'quota:users': 25,
			'quota:activeWorkflows': -1,
		});
		expect(probe.entitlements[0]?.planName).toBe('Enterprise QA Override');
	});
});
