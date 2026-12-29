import type {
	CredentialRecord,
	N8nUpgradeClient,
	ProjectRecord,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';

export type IamRole =
	| 'owner'
	| 'project-admin'
	| 'project-editor'
	| 'project-viewer'
	| 'custom-auditor'
	| 'outsider';

export type IamRoleClientKey = 'admin' | 'editor' | 'viewer' | 'outsider' | 'customAuditor';

export type IamRoleClients = Partial<Record<IamRoleClientKey, N8nUpgradeClient>>;

export type IamAction = 'read' | 'update' | 'execute' | 'delete';

export type IamResourceKind =
	| 'project'
	| 'workflow'
	| 'workflow-history'
	| 'credential'
	| 'execution';

export interface AccessProbeExpectation {
	role: IamRole;
	resource: IamResourceKind;
	resourceId: string;
	action: IamAction;
	expected: 'allow' | 'deny';
	/** HTTP status codes considered valid denials (defaults to `[403, 404]`). */
	allowedDenyStatuses?: readonly number[];
	/** Human-readable context for diagnostics (e.g. "Team Alpha workflow"). */
	description?: string;
}

export interface AccessProbeInput extends AccessProbeExpectation {
	status: number;
	detail?: string;
}

export interface EnterpriseFeatureCheck {
	/** Logical identifier used in CheckOutcome name (`enterprise:${id}`). */
	id: string;
	/** Dot-separated path inside `/rest/settings` (e.g. `enterprise.sharing`). */
	path: string;
	/** Human-readable feature description. */
	label: string;
	/** Predicate evaluating whether the resolved settings value indicates an active entitlement. */
	isEnabled: (value: unknown) => boolean;
	/** Optional checks (such as multi-main) only fail when explicitly required or enabled. */
	optional?: boolean;
}

export interface VerifyEnterpriseEntitlementsOptions {
	/** Require `isMultiMain === true` in `/rest/settings` (for multi-main upgrade topologies). */
	expectMultiMain?: boolean;
	/** Override the default enterprise feature check list. */
	checks?: readonly EnterpriseFeatureCheck[];
}

export interface SeedIamBaselineOptions {
	prefix?: string;
}

export interface IamSeedState {
	prefix: string;
	seededAtIso: string;
	projects: {
		alpha: ProjectRecord;
		beta: ProjectRecord;
	};
	workflow: {
		id: string;
		name: string;
		projectId: string;
		versionId?: string;
	};
	credential: {
		id: string;
		name: string;
		type: string;
		projectId: string;
	};
	customRole?:
		| {
				supported: true;
				slug: string;
				displayName: string;
				scopes: string[];
		  }
		| { supported: false; reason: string };
	baselineExpectations: AccessProbeExpectation[];
}

const DEFAULT_DENY_STATUSES: readonly number[] = [403, 404];

export const DEFAULT_ENTERPRISE_FEATURE_CHECKS: readonly EnterpriseFeatureCheck[] = [
	{
		id: 'sharing',
		path: 'enterprise.sharing',
		label: 'Workflow & credential sharing',
		isEnabled: (value) => value === true,
	},
	{
		id: 'projects-rbac',
		path: 'enterprise.projects.team.limit',
		label: 'Team projects & RBAC',
		isEnabled: (value) => typeof value === 'number' && (value === -1 || value > 0),
	},
	{
		id: 'multi-main',
		path: 'isMultiMain',
		label: 'Multi-main mode',
		isEnabled: (value) => value === true,
		optional: true,
	},
	{
		id: 'external-secrets',
		path: 'enterprise.externalSecrets',
		label: 'External secrets',
		isEnabled: (value) => value === true,
	},
	{
		id: 'variables',
		path: 'enterprise.variables',
		label: 'Environment variables',
		isEnabled: (value) => value === true,
	},
	{
		id: 'log-streaming',
		path: 'enterprise.logStreaming',
		label: 'Log streaming',
		isEnabled: (value) => value === true,
	},
	{
		id: 'advanced-permissions',
		path: 'enterprise.advancedPermissions',
		label: 'Advanced permissions',
		isEnabled: (value) => value === true,
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapData(payload: unknown): unknown {
	if (isRecord(payload) && 'data' in payload) {
		return payload.data;
	}
	return payload;
}

function readSettingsPath(settings: Record<string, unknown>, dotPath: string): unknown {
	let current: unknown = settings;
	for (const segment of dotPath.split('.')) {
		if (!isRecord(current) || !(segment in current)) {
			return undefined;
		}
		current = current[segment];
	}
	return current;
}

function isWorkflowRecord(value: unknown): value is WorkflowRecord {
	return isRecord(value) && typeof value.id === 'string' && value.id.length > 0;
}

function extractProjectList(payload: unknown): ProjectRecord[] {
	const unwrapped = unwrapData(payload);
	const rawList = Array.isArray(unwrapped)
		? unwrapped
		: isRecord(unwrapped) && Array.isArray(unwrapped.results)
			? unwrapped.results
			: [];
	const projects: ProjectRecord[] = [];
	for (const entry of rawList) {
		if (isRecord(entry) && typeof entry.id === 'string' && typeof entry.name === 'string') {
			projects.push({
				id: entry.id,
				name: entry.name,
				type: typeof entry.type === 'string' ? entry.type : undefined,
			});
		}
	}
	return projects;
}

function buildTeamAlphaWorkflowDefinition(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: team-alpha-iam-workflow`,
		nodes: [
			{
				id: 'iam-manual-1',
				name: 'Manual Trigger',
				type: 'n8n-nodes-base.manualTrigger',
				typeVersion: 1,
				position: [0, 0],
				parameters: {},
			},
			{
				id: 'iam-set-1',
				name: 'Team Alpha Marker',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [240, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{
								id: 'marker-project',
								name: 'project',
								type: 'string',
								value: 'team-alpha',
							},
							{
								id: 'marker-prefix',
								name: 'prefix',
								type: 'string',
								value: prefix,
							},
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Manual Trigger': {
				main: [[{ node: 'Team Alpha Marker', type: 'main', index: 0 }]],
			},
		},
		settings: { executionOrder: 'v1' },
	};
}

function buildBaselineExpectations(
	alphaProjectId: string,
	betaProjectId: string,
	workflowId: string,
	credentialId: string,
): AccessProbeExpectation[] {
	return [
		{
			role: 'owner',
			resource: 'project',
			resourceId: alphaProjectId,
			action: 'read',
			expected: 'allow',
			description: 'Owner reads Team Alpha project',
		},
		{
			role: 'owner',
			resource: 'project',
			resourceId: betaProjectId,
			action: 'read',
			expected: 'allow',
			description: 'Owner reads Team Beta project',
		},
		{
			role: 'owner',
			resource: 'workflow',
			resourceId: workflowId,
			action: 'read',
			expected: 'allow',
			description: 'Owner reads Team Alpha workflow',
		},
		{
			role: 'owner',
			resource: 'workflow',
			resourceId: workflowId,
			action: 'update',
			expected: 'allow',
			description: 'Owner updates Team Alpha workflow',
		},
		{
			role: 'owner',
			resource: 'credential',
			resourceId: credentialId,
			action: 'read',
			expected: 'allow',
			description: 'Owner reads Team Alpha credential',
		},
	];
}

/**
 * Inspects `/rest/settings` to assert Enterprise modules gated by the test-license shim
 * remain active post-upgrade (sharing, projects/RBAC, multi-main if enabled, external
 * secrets, variables, log streaming, advanced permissions).
 */
export async function verifyEnterpriseEntitlements(
	client: N8nUpgradeClient,
	options: VerifyEnterpriseEntitlementsOptions = {},
): Promise<CheckOutcome[]> {
	let settings: Record<string, unknown>;
	try {
		settings = await client.getSettings();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return [
			{
				name: 'enterprise:settings-fetch',
				passed: false,
				detail: `Failed to fetch /rest/settings to verify enterprise entitlements: ${message}`,
			},
		];
	}

	const checks = options.checks ?? DEFAULT_ENTERPRISE_FEATURE_CHECKS;
	const outcomes: CheckOutcome[] = [];

	for (const check of checks) {
		const rawValue = readSettingsPath(settings, check.path);
		const enabled = check.isEnabled(rawValue);

		if (check.optional) {
			const mustAssert = check.id === 'multi-main' ? options.expectMultiMain === true : false;
			if (!mustAssert && !enabled) {
				continue;
			}
		}

		outcomes.push({
			name: `enterprise:${check.id}`,
			passed: enabled,
			detail: enabled
				? `${check.label} is active (${check.path}=${JSON.stringify(rawValue)})`
				: `Enterprise entitlement missing or disabled: ${check.label} (${check.path}=${JSON.stringify(rawValue)})`,
			observed: {
				featureId: check.id,
				path: check.path,
				value: rawValue,
			},
		});
	}

	return outcomes;
}

/**
 * Seeds Layer 2 IAM baseline artifacts on Version A:
 * - Two team projects (`Team Alpha`, `Team Beta`)
 * - A credential owned by Team Alpha
 * - A workflow owned by Team Alpha
 * - Baseline owner access expectations for post-upgrade verification
 */
export async function seedIamBaseline(
	ownerClient: N8nUpgradeClient,
	options: SeedIamBaselineOptions = {},
): Promise<IamSeedState> {
	const prefix = options.prefix ?? `iam-${Date.now()}`;
	const alpha = await ownerClient.createProject(`${prefix}: Team Alpha`);
	const beta = await ownerClient.createProject(`${prefix}: Team Beta`);

	const credential: CredentialRecord = await ownerClient.createCredential({
		name: `${prefix}: alpha-header-auth`,
		type: 'httpHeaderAuth',
		data: {
			name: 'X-Upgrade-Harness-Iam',
			value: `iam-secret-${prefix}`,
		},
		projectId: alpha.id,
	});

	const workflowDef = buildTeamAlphaWorkflowDefinition(prefix);
	let workflow: WorkflowRecord;

	// Prefer creating directly inside Team Alpha via `projectId`; fall back to `createWorkflow`
	// plus optional transfer when running against minimal stubs or older REST shapes.
	const directCreate = await ownerClient.rawRequest('/rest/workflows', {
		method: 'POST',
		json: {
			name: workflowDef.name,
			nodes: workflowDef.nodes,
			connections: workflowDef.connections,
			settings: workflowDef.settings ?? { executionOrder: 'v1' },
			staticData: workflowDef.staticData ?? null,
			active: false,
			projectId: alpha.id,
		},
	});

	const unwrappedWorkflow = directCreate.ok ? unwrapData(directCreate.data) : null;
	if (isWorkflowRecord(unwrappedWorkflow)) {
		workflow = unwrappedWorkflow;
	} else {
		workflow = await ownerClient.createWorkflow(workflowDef);
		await ownerClient.rawRequest(`/rest/workflows/${encodeURIComponent(workflow.id)}/transfer`, {
			method: 'PUT',
			json: { destinationProjectId: alpha.id },
		});
	}

	// Attempt to seed a custom project role (IAM-883: custom role scopes preserved across upgrades).
	const customRoleScopes = [
		'workflow:read',
		'workflow:list',
		'credential:read',
		'credential:list',
		'project:read',
	];
	const customRoleDisplayName = `${prefix} Custom Auditor`.slice(0, 96);
	let customRole: IamSeedState['customRole'];
	try {
		const roleRes = await ownerClient.rawRequest('/rest/roles', {
			method: 'POST',
			json: {
				displayName: customRoleDisplayName,
				description: 'Upgrade harness custom project role (IAM-883)',
				roleType: 'project',
				scopes: customRoleScopes,
			},
		});
		const unwrappedRole = roleRes.ok ? unwrapData(roleRes.data) : null;
		const slug =
			isRecord(unwrappedRole) && typeof unwrappedRole.slug === 'string'
				? unwrappedRole.slug
				: undefined;
		if (roleRes.ok && slug) {
			customRole = {
				supported: true,
				slug,
				displayName: customRoleDisplayName,
				scopes: customRoleScopes,
			};
		} else {
			customRole = {
				supported: false,
				reason: `POST /rest/roles returned HTTP ${roleRes.status}`,
			};
		}
	} catch (error) {
		customRole = {
			supported: false,
			reason: error instanceof Error ? error.message : String(error),
		};
	}

	return {
		prefix,
		seededAtIso: new Date().toISOString(),
		projects: { alpha, beta },
		workflow: {
			id: workflow.id,
			name: workflow.name,
			projectId: alpha.id,
			versionId: workflow.versionId,
		},
		credential: {
			id: credential.id,
			name: credential.name,
			type: credential.type,
			projectId: alpha.id,
		},
		customRole,
		baselineExpectations: buildBaselineExpectations(alpha.id, beta.id, workflow.id, credential.id),
	};
}

/**
 * Pure, testable evaluator that checks observed HTTP status codes against expected
 * allow (`2xx`) vs deny (`403`/`404`) contracts across roles so unauthorized reads,
 * writes, executions, or permission regressions fail with explicit role + resource + action details.
 */
export function evaluateAccessMatrix(probes: readonly AccessProbeInput[]): CheckOutcome[] {
	return probes.map((probe) => {
		const name = `iam:${probe.role}:${probe.action}:${probe.resource}:${probe.resourceId}`;
		const contextSuffix = probe.description ? ` [${probe.description}]` : '';
		const detailSuffix = probe.detail ? ` (${probe.detail})` : '';

		if (probe.expected === 'allow') {
			const passed = probe.status >= 200 && probe.status < 300;
			return {
				name,
				passed,
				detail: passed
					? `Allowed as expected: role=${probe.role} ${probe.action} ${probe.resource} (${probe.resourceId}) -> HTTP ${probe.status}${contextSuffix}`
					: `Permission regression: role=${probe.role} denied ${probe.action} on ${probe.resource} (${probe.resourceId}); expected 2xx allow, got HTTP ${probe.status}${contextSuffix}${detailSuffix}`,
				observed: {
					role: probe.role,
					resource: probe.resource,
					resourceId: probe.resourceId,
					action: probe.action,
					expected: probe.expected,
					status: probe.status,
				},
			};
		}

		const denyStatuses = probe.allowedDenyStatuses ?? DEFAULT_DENY_STATUSES;
		const passed = denyStatuses.includes(probe.status);
		const isLeak = probe.status >= 200 && probe.status < 300;

		let detail: string;
		if (passed) {
			detail = `Denied as expected: role=${probe.role} ${probe.action} ${probe.resource} (${probe.resourceId}) -> HTTP ${probe.status}${contextSuffix}`;
		} else if (isLeak) {
			detail = `Role boundary leak: role=${probe.role} was unexpectedly allowed to ${probe.action} ${probe.resource} (${probe.resourceId}) with HTTP ${probe.status}; expected deny (${denyStatuses.join('/')})${contextSuffix}${detailSuffix}`;
		} else {
			detail = `Unexpected deny status: role=${probe.role} ${probe.action} on ${probe.resource} (${probe.resourceId}) returned HTTP ${probe.status}; expected deny (${denyStatuses.join('/')})${contextSuffix}${detailSuffix}`;
		}

		return {
			name,
			passed,
			detail,
			observed: {
				role: probe.role,
				resource: probe.resource,
				resourceId: probe.resourceId,
				action: probe.action,
				expected: probe.expected,
				status: probe.status,
			},
		};
	});
}

async function safeRequestStatus(
	client: N8nUpgradeClient,
	path: string,
	init: RequestInit & { json?: unknown },
): Promise<{ status: number; data: unknown; detail?: string }> {
	try {
		const res = await client.rawRequest(path, init);
		return {
			status: res.status,
			data: res.data,
			detail: res.ok ? undefined : res.rawText.slice(0, 200) || undefined,
		};
	} catch (error) {
		return {
			status: 0,
			data: null,
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

interface RoleProbeSpec {
	key: IamRoleClientKey;
	role: IamRole;
	expectations: Array<{
		resource: 'workflow' | 'credential';
		action: 'read' | 'update' | 'execute';
		expected: 'allow' | 'deny';
		description: string;
	}>;
}

const ROLE_PROBE_SPECS: readonly RoleProbeSpec[] = [
	{
		key: 'admin',
		role: 'project-admin',
		expectations: [
			{
				resource: 'workflow',
				action: 'read',
				expected: 'allow',
				description: 'Project Admin reads Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'update',
				expected: 'allow',
				description: 'Project Admin updates Team Alpha workflow',
			},
			{
				resource: 'credential',
				action: 'read',
				expected: 'allow',
				description: 'Project Admin reads Team Alpha credential',
			},
		],
	},
	{
		key: 'editor',
		role: 'project-editor',
		expectations: [
			{
				resource: 'workflow',
				action: 'read',
				expected: 'allow',
				description: 'Project Editor reads Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'update',
				expected: 'allow',
				description: 'Project Editor updates Team Alpha workflow',
			},
			{
				resource: 'credential',
				action: 'read',
				expected: 'allow',
				description: 'Project Editor reads Team Alpha credential',
			},
		],
	},
	{
		key: 'viewer',
		role: 'project-viewer',
		expectations: [
			{
				resource: 'workflow',
				action: 'read',
				expected: 'allow',
				description: 'Project Viewer reads Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'update',
				expected: 'deny',
				description: 'Project Viewer cannot PATCH Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'execute',
				expected: 'deny',
				description: 'Project Viewer cannot execute Team Alpha workflow',
			},
			{
				resource: 'credential',
				action: 'read',
				expected: 'allow',
				description: 'Project Viewer can read Team Alpha credential metadata',
			},
			{
				resource: 'credential',
				action: 'update',
				expected: 'deny',
				description: 'Project Viewer cannot modify Team Alpha credential',
			},
		],
	},
	{
		key: 'outsider',
		role: 'outsider',
		expectations: [
			{
				resource: 'workflow',
				action: 'read',
				expected: 'deny',
				description: 'Unrelated member cannot read Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'update',
				expected: 'deny',
				description: 'Unrelated member cannot PATCH Team Alpha workflow',
			},
			{
				resource: 'workflow',
				action: 'execute',
				expected: 'deny',
				description: 'Unrelated member cannot execute Team Alpha workflow',
			},
			{
				resource: 'credential',
				action: 'read',
				expected: 'deny',
				description: 'Unrelated member cannot read Team Alpha credential',
			},
		],
	},
	{
		key: 'customAuditor',
		role: 'custom-auditor',
		expectations: [
			{
				resource: 'workflow',
				action: 'read',
				expected: 'allow',
				description: 'Custom Auditor reads Team Alpha workflow (IAM-883)',
			},
			{
				resource: 'workflow',
				action: 'update',
				expected: 'deny',
				description: 'Custom Auditor cannot PATCH Team Alpha workflow (IAM-883)',
			},
			{
				resource: 'credential',
				action: 'read',
				expected: 'allow',
				description: 'Custom Auditor reads Team Alpha credential metadata (IAM-883)',
			},
			{
				resource: 'credential',
				action: 'update',
				expected: 'deny',
				description: 'Custom Auditor cannot modify Team Alpha credential (IAM-883)',
			},
		],
	},
];

/**
 * Verifies post-upgrade IAM survival and access matrix boundaries:
 * 1. Team Alpha & Team Beta projects survive upgrade.
 * 2. Owner retains read/update access to Team Alpha workflow and read access to Team Alpha credential.
 * 3. Supplied role clients (`admin`, `editor`, `viewer`, `outsider`) obey positive and negative
 *    RBAC contracts without permission regressions or cross-project boundary leaks.
 */
export async function verifyPostUpgrade(
	ownerClient: N8nUpgradeClient,
	state: IamSeedState,
	roleClients: IamRoleClients = {},
): Promise<CheckOutcome[]> {
	const outcomes: CheckOutcome[] = [];
	const workflowPath = `/rest/workflows/${encodeURIComponent(state.workflow.id)}`;
	const credentialPath = `/rest/credentials/${encodeURIComponent(state.credential.id)}`;

	// 1. Verify team projects survived the upgrade.
	const projectsRes = await safeRequestStatus(ownerClient, '/rest/projects', { method: 'GET' });
	const survivingProjects =
		projectsRes.status >= 200 && projectsRes.status < 300
			? extractProjectList(projectsRes.data)
			: [];
	const survivingIds = new Set(survivingProjects.map((project) => project.id));

	for (const [label, project] of [
		['alpha', state.projects.alpha],
		['beta', state.projects.beta],
	] as const) {
		const survived =
			projectsRes.status >= 200 && projectsRes.status < 300 && survivingIds.has(project.id);
		outcomes.push({
			name: `iam:project-survives:${label}`,
			passed: survived,
			detail: survived
				? `Project "${project.name}" (${project.id}) survived upgrade`
				: projectsRes.status < 200 || projectsRes.status >= 300
					? `Failed to list /rest/projects (HTTP ${projectsRes.status}): ${projectsRes.detail ?? 'unknown error'}`
					: `Project "${project.name}" (${project.id}) is missing after upgrade`,
			observed: {
				projectId: project.id,
				projectName: project.name,
				listStatus: projectsRes.status,
				survivingProjectCount: survivingProjects.length,
			},
		});
	}

	// 2. Probe owner baseline access and capture current workflow payload for non-destructive PATCH probes.
	const probes: AccessProbeInput[] = [];
	const ownerWfGet = await safeRequestStatus(ownerClient, workflowPath, { method: 'GET' });
	probes.push({
		role: 'owner',
		resource: 'workflow',
		resourceId: state.workflow.id,
		action: 'read',
		expected: 'allow',
		status: ownerWfGet.status,
		detail: ownerWfGet.detail,
		description: 'Owner reads Team Alpha workflow post-upgrade',
	});

	const ownerWfData = unwrapData(ownerWfGet.data);
	let currentVersionId = isWorkflowRecord(ownerWfData)
		? (ownerWfData.versionId ?? state.workflow.versionId)
		: state.workflow.versionId;

	const buildPatchBody = (): Record<string, unknown> => {
		if (isWorkflowRecord(ownerWfData)) {
			return {
				name: ownerWfData.name,
				nodes: ownerWfData.nodes,
				connections: ownerWfData.connections,
				settings: ownerWfData.settings ?? { executionOrder: 'v1' },
				versionId: currentVersionId,
			};
		}
		return {
			name: state.workflow.name,
			versionId: currentVersionId,
		};
	};

	const ownerWfPatch = await safeRequestStatus(ownerClient, workflowPath, {
		method: 'PATCH',
		json: buildPatchBody(),
	});
	if (ownerWfPatch.status >= 200 && ownerWfPatch.status < 300) {
		const updated = unwrapData(ownerWfPatch.data);
		if (isWorkflowRecord(updated) && updated.versionId) {
			currentVersionId = updated.versionId;
		}
	}
	probes.push({
		role: 'owner',
		resource: 'workflow',
		resourceId: state.workflow.id,
		action: 'update',
		expected: 'allow',
		status: ownerWfPatch.status,
		detail: ownerWfPatch.detail,
		description: 'Owner updates Team Alpha workflow post-upgrade',
	});

	const ownerCredGet = await safeRequestStatus(ownerClient, credentialPath, { method: 'GET' });
	probes.push({
		role: 'owner',
		resource: 'credential',
		resourceId: state.credential.id,
		action: 'read',
		expected: 'allow',
		status: ownerCredGet.status,
		detail: ownerCredGet.detail,
		description: 'Owner reads Team Alpha credential post-upgrade',
	});

	// 3. Execute role matrix probes for each supplied role client.
	const runPayload = isWorkflowRecord(ownerWfData)
		? { workflowData: ownerWfData }
		: {
				workflowData: {
					id: state.workflow.id,
					name: state.workflow.name,
					nodes: [],
					connections: {},
				},
			};

	for (const spec of ROLE_PROBE_SPECS) {
		const roleClient = roleClients[spec.key];
		if (!roleClient) continue;

		for (const expectation of spec.expectations) {
			if (expectation.resource === 'workflow' && expectation.action === 'read') {
				const res = await safeRequestStatus(roleClient, workflowPath, { method: 'GET' });
				probes.push({
					role: spec.role,
					resource: 'workflow',
					resourceId: state.workflow.id,
					action: 'read',
					expected: expectation.expected,
					status: res.status,
					detail: res.detail,
					description: expectation.description,
				});
			} else if (expectation.resource === 'workflow' && expectation.action === 'update') {
				const res = await safeRequestStatus(roleClient, workflowPath, {
					method: 'PATCH',
					json: buildPatchBody(),
				});
				if (res.status >= 200 && res.status < 300) {
					const updated = unwrapData(res.data);
					if (isWorkflowRecord(updated) && updated.versionId) {
						currentVersionId = updated.versionId;
					}
				}
				probes.push({
					role: spec.role,
					resource: 'workflow',
					resourceId: state.workflow.id,
					action: 'update',
					expected: expectation.expected,
					status: res.status,
					detail: res.detail,
					description: expectation.description,
				});
			} else if (expectation.resource === 'workflow' && expectation.action === 'execute') {
				const res = await safeRequestStatus(roleClient, `${workflowPath}/run`, {
					method: 'POST',
					json: runPayload,
				});
				probes.push({
					role: spec.role,
					resource: 'workflow',
					resourceId: state.workflow.id,
					action: 'execute',
					expected: expectation.expected,
					status: res.status,
					detail: res.detail,
					description: expectation.description,
				});
			} else if (expectation.resource === 'credential' && expectation.action === 'read') {
				const res = await safeRequestStatus(roleClient, credentialPath, { method: 'GET' });
				probes.push({
					role: spec.role,
					resource: 'credential',
					resourceId: state.credential.id,
					action: 'read',
					expected: expectation.expected,
					status: res.status,
					detail: res.detail,
					description: expectation.description,
				});
			} else if (expectation.resource === 'credential' && expectation.action === 'update') {
				const res = await safeRequestStatus(roleClient, credentialPath, {
					method: 'PATCH',
					json: { name: `${state.credential.name}-mutated` },
				});
				probes.push({
					role: spec.role,
					resource: 'credential',
					resourceId: state.credential.id,
					action: 'update',
					expected: expectation.expected,
					status: res.status,
					detail: res.detail,
					description: expectation.description,
				});
			}
		}
	}

	// 4. Workflow Version History RBAC probes (IAM-597): verify viewer/editor/admin retain read access
	//    and outsider remains denied whenever workflow history is enabled on this n8n version.
	const historyPath = `/rest/workflow-history/workflow/${encodeURIComponent(state.workflow.id)}`;
	const ownerHistoryRes = await safeRequestStatus(ownerClient, historyPath, { method: 'GET' });
	if (ownerHistoryRes.status >= 200 && ownerHistoryRes.status < 300) {
		probes.push({
			role: 'owner',
			resource: 'workflow-history',
			resourceId: state.workflow.id,
			action: 'read',
			expected: 'allow',
			status: ownerHistoryRes.status,
			detail: ownerHistoryRes.detail,
			description: 'Owner reads Team Alpha workflow version history (IAM-597)',
		});

		const historyRoles: Array<{
			key: IamRoleClientKey;
			role: IamRole;
			expected: 'allow' | 'deny';
			description: string;
		}> = [
			{
				key: 'admin',
				role: 'project-admin',
				expected: 'allow',
				description: 'Project Admin reads Team Alpha workflow version history (IAM-597)',
			},
			{
				key: 'editor',
				role: 'project-editor',
				expected: 'allow',
				description: 'Project Editor reads Team Alpha workflow version history (IAM-597)',
			},
			{
				key: 'viewer',
				role: 'project-viewer',
				expected: 'allow',
				description: 'Project Viewer reads Team Alpha workflow version history (IAM-597)',
			},
			{
				key: 'outsider',
				role: 'outsider',
				expected: 'deny',
				description: 'Outsider cannot read Team Alpha workflow version history (IAM-597)',
			},
		];

		for (const hr of historyRoles) {
			const roleClient = roleClients[hr.key];
			if (!roleClient) continue;
			const res = await safeRequestStatus(roleClient, historyPath, { method: 'GET' });
			probes.push({
				role: hr.role,
				resource: 'workflow-history',
				resourceId: state.workflow.id,
				action: 'read',
				expected: hr.expected,
				status: res.status,
				detail: res.detail,
				description: hr.description,
			});
		}
	}

	// 5. Custom project role definition & scope preservation check (IAM-883).
	if (state.customRole?.supported) {
		const roleSlug = state.customRole.slug;
		const roleRes = await safeRequestStatus(
			ownerClient,
			`/rest/roles/${encodeURIComponent(roleSlug)}`,
			{ method: 'GET' },
		);
		const unwrapped =
			roleRes.status >= 200 && roleRes.status < 300 ? unwrapData(roleRes.data) : null;
		const actualScopes =
			isRecord(unwrapped) && Array.isArray(unwrapped.scopes)
				? unwrapped.scopes.filter((s): s is string => typeof s === 'string')
				: [];
		const missingScopes = state.customRole.scopes.filter((s) => !actualScopes.includes(s));
		const roleOk = roleRes.status >= 200 && roleRes.status < 300 && missingScopes.length === 0;
		outcomes.push({
			name: 'iam:custom-role-scopes-preserved',
			passed: roleOk,
			detail: roleOk
				? `Custom role "${roleSlug}" survived with all ${state.customRole.scopes.length} scopes intact (IAM-883)`
				: roleRes.status < 200 || roleRes.status >= 300
					? `Custom role "${roleSlug}" disappeared or failed GET /rest/roles/:slug (HTTP ${roleRes.status})`
					: `IAM-883 regression: custom role "${roleSlug}" lost scopes after upgrade: ${missingScopes.join(', ')}`,
			observed: {
				slug: roleSlug,
				status: roleRes.status,
				expectedScopes: state.customRole.scopes,
				actualScopes,
				missingScopes,
			},
		});
	}

	outcomes.push(...evaluateAccessMatrix(probes));
	return outcomes;
}

/**
 * Layer 2 IAM & Enterprise upgrade verification suite.
 * Exposes both static helpers and stateful instance convenience methods.
 */
export class IamUpgradeSuite {
	private readonly prefix: string;

	constructor(prefix = `iam-${Date.now()}`) {
		this.prefix = prefix;
	}

	static async verifyEnterpriseEntitlements(
		client: N8nUpgradeClient,
		options?: VerifyEnterpriseEntitlementsOptions,
	): Promise<CheckOutcome[]> {
		return await verifyEnterpriseEntitlements(client, options);
	}

	static async seedIamBaseline(
		ownerClient: N8nUpgradeClient,
		options?: SeedIamBaselineOptions,
	): Promise<IamSeedState> {
		return await seedIamBaseline(ownerClient, options);
	}

	static evaluateAccessMatrix(probes: readonly AccessProbeInput[]): CheckOutcome[] {
		return evaluateAccessMatrix(probes);
	}

	static async verifyPostUpgrade(
		ownerClient: N8nUpgradeClient,
		state: IamSeedState,
		roleClients?: IamRoleClients,
	): Promise<CheckOutcome[]> {
		return await verifyPostUpgrade(ownerClient, state, roleClients);
	}

	async verifyEnterpriseEntitlements(
		client: N8nUpgradeClient,
		options?: VerifyEnterpriseEntitlementsOptions,
	): Promise<CheckOutcome[]> {
		return await verifyEnterpriseEntitlements(client, options);
	}

	async seedIamBaseline(
		ownerClient: N8nUpgradeClient,
		options: SeedIamBaselineOptions = {},
	): Promise<IamSeedState> {
		return await seedIamBaseline(ownerClient, { prefix: options.prefix ?? this.prefix });
	}

	evaluateAccessMatrix(probes: readonly AccessProbeInput[]): CheckOutcome[] {
		return evaluateAccessMatrix(probes);
	}

	async verifyPostUpgrade(
		ownerClient: N8nUpgradeClient,
		state: IamSeedState,
		roleClients?: IamRoleClients,
	): Promise<CheckOutcome[]> {
		return await verifyPostUpgrade(ownerClient, state, roleClients);
	}
}
