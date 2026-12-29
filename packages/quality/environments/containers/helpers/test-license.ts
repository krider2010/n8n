import type { FileToMount } from '../services/types';

export type TestLicensePlan = 'enterprise' | 'pro' | 'community';

export interface TestLicenseConfig {
	plan?: TestLicensePlan;
	features?: Record<string, boolean>;
	quotas?: Record<string, number>;
	planName?: string;
}

export interface ResolvedTestLicenseConfig {
	plan: TestLicensePlan;
	planName: string;
	features: Record<string, boolean>;
	quotas: Record<string, number>;
}

export interface TestLicenseMountAndEnv {
	file: FileToMount;
	env: Record<string, string>;
	resolved: ResolvedTestLicenseConfig;
}

/** In-container path for the CJS preload hook that stubs `@n8n_io/license-sdk`. */
export const TEST_LICENSE_PRELOAD_CONTAINER_PATH = '/tmp/n8n-test-license-preload.cjs';

/** Env var carrying the serialized `ResolvedTestLicenseConfig` JSON into n8n containers. */
export const TEST_LICENSE_CONFIG_ENV_VAR = 'N8N_TEST_LICENSE_CONFIG';

const UNLIMITED_QUOTA = -1;

const DEFAULT_PLAN_NAMES: Record<TestLicensePlan, string> = {
	enterprise: 'Enterprise',
	pro: 'Pro',
	community: 'Community',
};

const ENTERPRISE_NEGATIVE_FEATURES: Record<string, boolean> = {
	'feat:apiDisabled': false,
	'feat:showNonProdBanner': false,
};

const ENTERPRISE_DEFAULT_QUOTAS: Record<string, number> = {
	'quota:users': UNLIMITED_QUOTA,
	'quota:activeWorkflows': UNLIMITED_QUOTA,
	'quota:maxVariables': UNLIMITED_QUOTA,
	'quota:maxTeamProjects': UNLIMITED_QUOTA,
	'quota:workflowHistoryPrune': UNLIMITED_QUOTA,
	'quota:workflowHistory:prune': UNLIMITED_QUOTA,
	'quota:aiCredits': UNLIMITED_QUOTA,
	'quota:aiGatewayBudget': UNLIMITED_QUOTA,
	'quota:insights:maxHistoryDays': UNLIMITED_QUOTA,
	'quota:insights:retention:maxAgeDays': UNLIMITED_QUOTA,
	'quota:insights:retention:pruneIntervalDays': UNLIMITED_QUOTA,
	'quota:evaluations:maxWorkflows': UNLIMITED_QUOTA,
	'quota:evaluations:concurrencyLimit': UNLIMITED_QUOTA,
};

const PRO_DEFAULT_FEATURES: Record<string, boolean> = {
	'feat:sharing': true,
	'feat:variables': true,
	'feat:debugInEditor': true,
	'feat:executionLimits': true,
	'feat:advancedExecutionFilters': true,
	'feat:folders': true,
	'feat:insights:viewSummary': true,
	'feat:insights:viewDashboard': true,
	'feat:insights:viewHourlyData': true,
	'feat:projectRole:admin': true,
	'feat:projectRole:editor': true,
	'feat:projectRole:viewer': true,
	'feat:namedVersions': true,
	'feat:workflowDiffs': true,
	'feat:apiDisabled': false,
	'feat:showNonProdBanner': false,
};

const PRO_DEFAULT_QUOTAS: Record<string, number> = {
	'quota:users': UNLIMITED_QUOTA,
	'quota:activeWorkflows': UNLIMITED_QUOTA,
	'quota:maxVariables': UNLIMITED_QUOTA,
	'quota:maxTeamProjects': 3,
	'quota:workflowHistoryPrune': 168,
	'quota:workflowHistory:prune': 168,
	'quota:insights:maxHistoryDays': 30,
};

/**
 * Normalize `StackConfig.testLicense` into a concrete configuration, or return `undefined` when off.
 * Passing `true` or `{}` defaults to the `'enterprise'` plan.
 */
export function resolveTestLicenseConfig(
	config: boolean | TestLicenseConfig | undefined,
): ResolvedTestLicenseConfig | undefined {
	if (!config) return undefined;

	const raw: TestLicenseConfig = config === true ? {} : config;
	const plan: TestLicensePlan = raw.plan ?? 'enterprise';
	const planName = raw.planName ?? DEFAULT_PLAN_NAMES[plan];

	if (plan === 'enterprise') {
		return {
			plan,
			planName,
			features: {
				...ENTERPRISE_NEGATIVE_FEATURES,
				...raw.features,
			},
			quotas: {
				...ENTERPRISE_DEFAULT_QUOTAS,
				...raw.quotas,
			},
		};
	}

	if (plan === 'pro') {
		return {
			plan,
			planName,
			features: {
				...PRO_DEFAULT_FEATURES,
				...raw.features,
			},
			quotas: {
				...PRO_DEFAULT_QUOTAS,
				...raw.quotas,
			},
		};
	}

	return {
		plan: 'community',
		planName,
		features: {
			...raw.features,
		},
		quotas: {
			...raw.quotas,
		},
	};
}

/**
 * Safely append `--require <requirePath>` to an existing `NODE_OPTIONS` string without duplicating it.
 */
export function appendNodeOptionsRequire(
	existingNodeOptions: string | undefined,
	requirePath: string = TEST_LICENSE_PRELOAD_CONTAINER_PATH,
): string {
	const flag = `--require ${requirePath}`;
	const trimmed = existingNodeOptions?.trim() ?? '';
	if (!trimmed) return flag;

	const tokens = trimmed.split(/\s+/);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if ((token === '--require' || token === '-r') && tokens[i + 1] === requirePath) {
			return trimmed;
		}
		if (token === `--require=${requirePath}`) {
			return trimmed;
		}
	}

	return `${trimmed} ${flag}`;
}

/**
 * Build a self-contained CommonJS preload script (Node built-ins only) that intercepts
 * `@n8n_io/license-sdk` via `Module._load` and patches `LicenseManager.prototype` with
 * deterministic offline license responses.
 */
export function buildTestLicensePreloadScript(config?: ResolvedTestLicenseConfig): string {
	const embeddedConfig = config ?? resolveTestLicenseConfig(true)!;
	const serializedDefault = JSON.stringify(embeddedConfig);

	return `'use strict';
(function () {
	const Module = require('module');

	const DEFAULT_CONFIG = ${serializedDefault};
	const CONSUMER_ID = 'test-license-consumer';
	const DEVICE_FINGERPRINT = 'test-license-device-fingerprint-00000000';
	const VALID_TO_ISO = '2099-01-01T00:00:00.000Z';
	const UNLIMITED_QUOTA = -1;

	function loadConfig() {
		const raw = process.env.${TEST_LICENSE_CONFIG_ENV_VAR};
		if (!raw) return DEFAULT_CONFIG;
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') {
				const plan = parsed.plan || DEFAULT_CONFIG.plan || 'enterprise';
				const defaultPlanName =
					plan === 'enterprise' ? 'Enterprise' : plan === 'pro' ? 'Pro' : 'Community';
				return {
					plan,
					planName: typeof parsed.planName === 'string' ? parsed.planName : defaultPlanName,
					features: parsed.features && typeof parsed.features === 'object' ? parsed.features : {},
					quotas: parsed.quotas && typeof parsed.quotas === 'object' ? parsed.quotas : {},
				};
			}
		} catch {
			// Fall back to embedded config when env JSON is malformed.
		}
		return DEFAULT_CONFIG;
	}

	function hasOwn(obj, key) {
		return Object.prototype.hasOwnProperty.call(obj, key);
	}

	function isLicenseValid(cfg) {
		if (cfg.plan === 'enterprise' || cfg.plan === 'pro') return true;
		return Object.values(cfg.features).some((value) => value === true);
	}

	function hasFeatureEnabled(cfg, feature) {
		if (typeof feature !== 'string') return false;
		if (hasOwn(cfg.features, feature)) {
			return Boolean(cfg.features[feature]);
		}
		if (cfg.plan === 'enterprise' && feature.startsWith('feat:')) {
			if (feature === 'feat:apiDisabled' || feature === 'feat:showNonProdBanner') {
				return false;
			}
			return true;
		}
		return false;
	}

	function getFeatureValue(cfg, feature) {
		if (feature === 'planName') {
			return cfg.planName;
		}
		if (hasOwn(cfg.quotas, feature)) {
			return cfg.quotas[feature];
		}
		if (hasOwn(cfg.features, feature)) {
			return cfg.features[feature];
		}
		if (typeof feature === 'string' && feature.startsWith('quota:')) {
			if (cfg.plan === 'enterprise') {
				return UNLIMITED_QUOTA;
			}
			return undefined;
		}
		if (typeof feature === 'string' && feature.startsWith('feat:')) {
			return hasFeatureEnabled(cfg, feature);
		}
		return undefined;
	}

	function buildEntitlementFeatures(cfg) {
		return {
			...cfg.quotas,
			...cfg.features,
			planName: cfg.planName,
		};
	}

	const patchedPrototypes = new WeakSet();

	function patchLicenseManagerPrototype(proto) {
		if (!proto || patchedPrototypes.has(proto)) return;
		patchedPrototypes.add(proto);

		Object.defineProperty(proto, 'isInitialized', {
			get() {
				return true;
			},
			configurable: true,
		});

		proto.initialize = async function initialize() {};
		proto.shutdown = async function shutdown() {};
		proto.reload = async function reload() {};
		proto.reloadStoredCert = async function reloadStoredCert() {};
		proto.activate = async function activate() {};
		proto.renew = async function renew() {};
		proto.renewIfDue = async function renewIfDue() {};
		proto.clear = async function clear() {};
		proto.reset = async function reset() {};
		proto.enableAutoRenewals = function enableAutoRenewals() {};
		proto.disableAutoRenewals = function disableAutoRenewals() {};

		proto.hasFeatureEnabled = function patchedHasFeatureEnabled(feature) {
			return hasFeatureEnabled(loadConfig(), feature);
		};

		proto.getFeatureValue = function patchedGetFeatureValue(feature) {
			return getFeatureValue(loadConfig(), feature);
		};

		proto.getValue = function patchedGetValue(feature) {
			return getFeatureValue(loadConfig(), feature);
		};

		proto.hasFeatureDefined = function patchedHasFeatureDefined(feature) {
			return getFeatureValue(loadConfig(), feature) !== undefined;
		};

		proto.hasQuotaLeft = function patchedHasQuotaLeft(quotaFeatureName, currentConsumption) {
			const limit = getFeatureValue(loadConfig(), quotaFeatureName);
			if (limit === UNLIMITED_QUOTA) return true;
			if (typeof limit === 'number') return currentConsumption < limit;
			return false;
		};

		proto.getFeatures = function patchedGetFeatures() {
			return buildEntitlementFeatures(loadConfig());
		};

		proto.isValid = function patchedIsValid() {
			return isLicenseValid(loadConfig());
		};

		proto.getInvalidReasons = function patchedGetInvalidReasons() {
			return [];
		};

		proto.getCurrentEntitlements = function patchedGetCurrentEntitlements() {
			const cfg = loadConfig();
			if (!isLicenseValid(cfg)) {
				return [];
			}
			return [
				{
					id: 'test-license-' + cfg.plan,
					productId: 'test-license-' + cfg.plan,
					productMetadata: {
						terms: { isMainPlan: true },
					},
					validFrom: new Date(0),
					validTo: new Date(VALID_TO_ISO),
					features: buildEntitlementFeatures(cfg),
					featureOverrides: {},
					isFloatable: false,
				},
			];
		};

		proto.getConsumerId = function patchedGetConsumerId() {
			return CONSUMER_ID;
		};

		proto.isEphemeral = function patchedIsEphemeral() {
			return false;
		};

		proto.getDeviceFingerprint = function patchedGetDeviceFingerprint() {
			return DEVICE_FINGERPRINT;
		};

		proto.computeDeviceFingerprint = async function patchedComputeDeviceFingerprint() {
			return DEVICE_FINGERPRINT;
		};

		proto.getManagementJwt = function patchedGetManagementJwt() {
			return '';
		};

		proto.isRenewalDue = function patchedIsRenewalDue() {
			return false;
		};

		proto.isTerminated = function patchedIsTerminated() {
			return false;
		};

		proto.getExpiryDate = function patchedGetExpiryDate() {
			return isLicenseValid(loadConfig()) ? new Date(VALID_TO_ISO) : null;
		};

		proto.getTerminationDate = function patchedGetTerminationDate() {
			return isLicenseValid(loadConfig()) ? new Date(VALID_TO_ISO) : null;
		};

		proto.toString = function patchedToString() {
			const cfg = loadConfig();
			return 'TestLicense(' + cfg.planName + ')';
		};
	}

	function patchModuleExports(exportsObj) {
		if (!exportsObj) return;
		if (typeof exportsObj === 'function' && exportsObj.name === 'LicenseManager') {
			patchLicenseManagerPrototype(exportsObj.prototype);
			return;
		}
		if (typeof exportsObj === 'object') {
			if (typeof exportsObj.LicenseManager === 'function') {
				patchLicenseManagerPrototype(exportsObj.LicenseManager.prototype);
			}
			if (exportsObj.default && typeof exportsObj.default.LicenseManager === 'function') {
				patchLicenseManagerPrototype(exportsObj.default.LicenseManager.prototype);
			}
		}
	}

	function isLicenseSdkRequest(request, parent) {
		if (typeof request !== 'string') return false;
		const normalized = request.replace(/\\\\/g, '/');
		if (
			normalized === '@n8n_io/license-sdk' ||
			normalized.startsWith('@n8n_io/license-sdk/') ||
			normalized.includes('license-sdk')
		) {
			return true;
		}
		if (parent && typeof parent.filename === 'string') {
			if (parent.filename.replace(/\\\\/g, '/').includes('license-sdk')) {
				return true;
			}
		}
		return false;
	}

	const originalLoad = Module._load;
	Module._load = function patchedLoad(request, parent, isMain) {
		const loaded = originalLoad.apply(this, arguments);
		if (isLicenseSdkRequest(request, parent)) {
			patchModuleExports(loaded);
		}
		return loaded;
	};
})();
`;
}

/**
 * Create the mounted preload file and environment variables (`NODE_OPTIONS` + `N8N_TEST_LICENSE_CONFIG`)
 * needed to activate a deterministic test license inside n8n containers.
 */
export function createTestLicenseMountAndEnv(
	config: boolean | TestLicenseConfig | undefined,
	existingNodeOptions?: string,
): TestLicenseMountAndEnv | undefined {
	const resolved = resolveTestLicenseConfig(config);
	if (!resolved) return undefined;

	return {
		file: {
			target: TEST_LICENSE_PRELOAD_CONTAINER_PATH,
			content: buildTestLicensePreloadScript(resolved),
		},
		env: {
			NODE_OPTIONS: appendNodeOptionsRequire(
				existingNodeOptions,
				TEST_LICENSE_PRELOAD_CONTAINER_PATH,
			),
			[TEST_LICENSE_CONFIG_ENV_VAR]: JSON.stringify(resolved),
		},
		resolved,
	};
}
