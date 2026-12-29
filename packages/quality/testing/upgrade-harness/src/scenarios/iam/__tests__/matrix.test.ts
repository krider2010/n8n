import { describe, expect, it } from 'vitest';

import type { N8nUpgradeClient, WorkflowRecord } from '../../../client/types';
import {
	evaluateAccessMatrix,
	IamUpgradeSuite,
	seedIamBaseline,
	verifyEnterpriseEntitlements,
	type AccessProbeInput,
	type IamSeedState,
} from '../matrix';

interface RawRouteResponse {
	status: number;
	data?: unknown;
	rawText?: string;
}

function createStubClient(
	options: {
		settings?: Record<string, unknown>;
		settingsError?: Error;
		rawHandler?: (
			path: string,
			init?: RequestInit & { json?: unknown },
		) => Promise<RawRouteResponse> | RawRouteResponse;
		onCreateProject?: (name: string) => { id: string; name: string };
		onCreateCredential?: (payload: { name: string; type: string }) => {
			id: string;
			name: string;
			type: string;
		};
		onCreateWorkflow?: (name: string) => WorkflowRecord;
	} = {},
): N8nUpgradeClient {
	let projectSeq = 0;
	let credSeq = 0;
	let wfSeq = 0;

	const client: N8nUpgradeClient = {
		baseUrl: 'http://stub-iam.local',
		cookieHeader: 'n8n-auth=stub',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=stub',
		withSession: () => client,
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => {
			if (options.settingsError) {
				throw options.settingsError;
			}
			return options.settings ?? {};
		},
		createWorkflow: async (wf) => {
			if (options.onCreateWorkflow) {
				return options.onCreateWorkflow(wf.name);
			}
			wfSeq += 1;
			return { ...wf, id: `wf-${wfSeq}`, active: false, versionId: `v-${wfSeq}` };
		},
		updateWorkflow: async (id, patch) => ({
			id,
			name: patch.name ?? id,
			nodes: patch.nodes ?? [],
			connections: patch.connections ?? {},
			active: false,
		}),
		getWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: false,
		}),
		activateWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: true,
		}),
		deactivateWorkflow: async (id) => ({
			id,
			name: id,
			nodes: [],
			connections: {},
			active: false,
		}),
		runWorkflowManually: async () => ({ status: 200, body: {} }),
		listExecutions: async () => [],
		getExecution: async (id) => ({
			id,
			workflowId: 'wf-1',
			finished: true,
			mode: 'manual',
			status: 'success',
		}),
		callWebhook: async () => ({ status: 200, headers: {}, body: {}, rawText: '{}' }),
		createCredential: async (payload) => {
			if (options.onCreateCredential) {
				return options.onCreateCredential(payload);
			}
			credSeq += 1;
			return { id: `cred-${credSeq}`, name: payload.name, type: payload.type };
		},
		createProject: async (name) => {
			if (options.onCreateProject) {
				return options.onCreateProject(name);
			}
			projectSeq += 1;
			return { id: `proj-${projectSeq}`, name, type: 'team' };
		},
		inviteUsers: async () => [],
		rawRequest: async <T = unknown>(path: string, init?: RequestInit & { json?: unknown }) => {
			const res = options.rawHandler
				? await options.rawHandler(path, init)
				: { status: 200, data: {} };
			const rawText = res.rawText ?? JSON.stringify(res.data ?? {});
			return {
				status: res.status,
				ok: res.status >= 200 && res.status < 300,
				data: (res.data ?? {}) as T,
				rawText,
				headers: {},
			};
		},
	};

	return client;
}

function buildFullEnterpriseSettings(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		isMultiMain: false,
		enterprise: {
			sharing: true,
			externalSecrets: true,
			variables: true,
			logStreaming: true,
			advancedPermissions: true,
			projects: {
				team: {
					limit: -1,
				},
			},
			...overrides,
		},
	};
}

describe('Layer 2 IAM & Enterprise Matrix', () => {
	describe('verifyEnterpriseEntitlements', () => {
		it('passes all default enterprise checks when test-license entitlements are active', async () => {
			const client = createStubClient({
				settings: buildFullEnterpriseSettings(),
			});

			const outcomes = await verifyEnterpriseEntitlements(client);
			expect(outcomes).toHaveLength(6);
			expect(outcomes.every((item) => item.passed)).toBe(true);
			expect(outcomes.map((item) => item.name)).toEqual([
				'enterprise:sharing',
				'enterprise:projects-rbac',
				'enterprise:external-secrets',
				'enterprise:variables',
				'enterprise:log-streaming',
				'enterprise:advanced-permissions',
			]);
		});

		it('includes and validates multi-main when expectMultiMain is requested', async () => {
			const disabledClient = createStubClient({
				settings: { ...buildFullEnterpriseSettings(), isMultiMain: false },
			});
			const failedOutcomes = await verifyEnterpriseEntitlements(disabledClient, {
				expectMultiMain: true,
			});
			const multiMainFail = failedOutcomes.find((o) => o.name === 'enterprise:multi-main');
			expect(multiMainFail).toBeDefined();
			expect(multiMainFail?.passed).toBe(false);
			expect(multiMainFail?.detail).toContain('Multi-main mode');

			const enabledClient = createStubClient({
				settings: { ...buildFullEnterpriseSettings(), isMultiMain: true },
			});
			const passedOutcomes = await verifyEnterpriseEntitlements(enabledClient, {
				expectMultiMain: true,
			});
			expect(passedOutcomes.find((o) => o.name === 'enterprise:multi-main')?.passed).toBe(true);
		});

		it('fails explicitly when required enterprise entitlements are missing or disabled', async () => {
			const client = createStubClient({
				settings: buildFullEnterpriseSettings({
					sharing: false,
					logStreaming: false,
					projects: { team: { limit: 0 } },
				}),
			});

			const outcomes = await verifyEnterpriseEntitlements(client);
			const failedNames = outcomes.filter((o) => !o.passed).map((o) => o.name);
			expect(failedNames).toEqual([
				'enterprise:sharing',
				'enterprise:projects-rbac',
				'enterprise:log-streaming',
			]);
		});

		it('reports settings-fetch failure if /rest/settings throws', async () => {
			const client = createStubClient({
				settingsError: new Error('ECONNREFUSED'),
			});

			const outcomes = await verifyEnterpriseEntitlements(client);
			expect(outcomes).toEqual([
				expect.objectContaining({
					name: 'enterprise:settings-fetch',
					passed: false,
					detail: expect.stringContaining('ECONNREFUSED'),
				}),
			]);
		});
	});

	describe('evaluateAccessMatrix', () => {
		it('passes valid allow (2xx) and deny (403/404) contracts across all roles', () => {
			const probes: AccessProbeInput[] = [
				{
					role: 'owner',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'read',
					expected: 'allow',
					status: 200,
				},
				{
					role: 'project-admin',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'update',
					expected: 'allow',
					status: 200,
				},
				{
					role: 'project-editor',
					resource: 'credential',
					resourceId: 'cred-alpha',
					action: 'read',
					expected: 'allow',
					status: 200,
				},
				{
					role: 'project-viewer',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'update',
					expected: 'deny',
					status: 403,
				},
				{
					role: 'outsider',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'read',
					expected: 'deny',
					status: 404,
				},
			];

			const outcomes = evaluateAccessMatrix(probes);
			expect(outcomes).toHaveLength(5);
			expect(outcomes.every((o) => o.passed)).toBe(true);
		});

		it('catches role boundary leaks when viewer PATCH or outsider GET returns 200', () => {
			const probes: AccessProbeInput[] = [
				{
					role: 'project-viewer',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'update',
					expected: 'deny',
					status: 200,
					description: 'Viewer PATCH Team Alpha workflow',
				},
				{
					role: 'outsider',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'read',
					expected: 'deny',
					status: 200,
					description: 'Outsider GET Team Alpha workflow',
				},
			];

			const outcomes = evaluateAccessMatrix(probes);
			expect(outcomes[0]).toEqual(
				expect.objectContaining({
					name: 'iam:project-viewer:update:workflow:wf-alpha',
					passed: false,
					detail: expect.stringContaining('Role boundary leak'),
				}),
			);
			expect(outcomes[1]).toEqual(
				expect.objectContaining({
					name: 'iam:outsider:read:workflow:wf-alpha',
					passed: false,
					detail: expect.stringContaining('Role boundary leak'),
				}),
			);
		});

		it('catches permission regressions and rejects 401/500 as invalid RBAC denials', () => {
			const probes: AccessProbeInput[] = [
				{
					role: 'project-editor',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'update',
					expected: 'allow',
					status: 403,
				},
				{
					role: 'outsider',
					resource: 'credential',
					resourceId: 'cred-alpha',
					action: 'read',
					expected: 'deny',
					status: 500,
				},
				{
					role: 'project-viewer',
					resource: 'workflow',
					resourceId: 'wf-alpha',
					action: 'execute',
					expected: 'deny',
					status: 401,
				},
			];

			const outcomes = evaluateAccessMatrix(probes);
			expect(outcomes.every((o) => !o.passed)).toBe(true);
			expect(outcomes[0]?.detail).toContain('Permission regression');
			expect(outcomes[1]?.detail).toContain('Unexpected deny status');
			expect(outcomes[2]?.detail).toContain('Unexpected deny status');
		});
	});

	describe('seedIamBaseline & IamUpgradeSuite.verifyPostUpgrade', () => {
		it('seeds Team Alpha & Team Beta projects with Alpha-owned workflow and credential', async () => {
			const seenWorkflowPayloads: Array<Record<string, unknown>> = [];
			const ownerClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/workflows' && init?.method === 'POST') {
						seenWorkflowPayloads.push((init.json ?? {}) as Record<string, unknown>);
						return {
							status: 200,
							data: {
								data: {
									id: 'wf-alpha-1',
									name: 'iam-seed: team-alpha-iam-workflow',
									nodes: [],
									connections: {},
									active: false,
									versionId: 'v-alpha-1',
								},
							},
						};
					}
					return { status: 200, data: {} };
				},
			});

			const state = await seedIamBaseline(ownerClient, { prefix: 'iam-seed' });
			expect(state.projects.alpha.name).toBe('iam-seed: Team Alpha');
			expect(state.projects.beta.name).toBe('iam-seed: Team Beta');
			expect(state.workflow.id).toBe('wf-alpha-1');
			expect(state.workflow.projectId).toBe(state.projects.alpha.id);
			expect(state.credential.projectId).toBe(state.projects.alpha.id);
			expect(seenWorkflowPayloads[0]?.projectId).toBe(state.projects.alpha.id);
			expect(state.baselineExpectations.length).toBeGreaterThanOrEqual(5);
		});

		const baseState: IamSeedState = {
			prefix: 'iam-post',
			seededAtIso: '2026-12-29T12:00:00.000Z',
			projects: {
				alpha: { id: 'proj-alpha', name: 'iam-post: Team Alpha', type: 'team' },
				beta: { id: 'proj-beta', name: 'iam-post: Team Beta', type: 'team' },
			},
			workflow: {
				id: 'wf-alpha',
				name: 'iam-post: team-alpha-iam-workflow',
				projectId: 'proj-alpha',
				versionId: 'v1',
			},
			credential: {
				id: 'cred-alpha',
				name: 'iam-post: alpha-header-auth',
				type: 'httpHeaderAuth',
				projectId: 'proj-alpha',
			},
			baselineExpectations: [],
		};

		it('passes verifyPostUpgrade when projects survive and all role boundaries hold', async () => {
			const ownerClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/projects' && init?.method === 'GET') {
						return {
							status: 200,
							data: { data: [baseState.projects.alpha, baseState.projects.beta] },
						};
					}
					if (path === '/rest/workflows/wf-alpha' && init?.method === 'GET') {
						return {
							status: 200,
							data: {
								data: {
									id: 'wf-alpha',
									name: baseState.workflow.name,
									nodes: [],
									connections: {},
									versionId: 'v1',
								},
							},
						};
					}
					if (path === '/rest/workflows/wf-alpha' && init?.method === 'PATCH') {
						return { status: 200, data: { data: { id: 'wf-alpha', versionId: 'v2' } } };
					}
					if (path === '/rest/credentials/cred-alpha' && init?.method === 'GET') {
						return { status: 200, data: { data: { id: 'cred-alpha' } } };
					}
					return { status: 404, data: {} };
				},
			});

			const editorClient = createStubClient({
				rawHandler: () => ({ status: 200, data: { data: { id: 'wf-alpha', versionId: 'v3' } } }),
			});

			const viewerClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/workflows/wf-alpha' && init?.method === 'GET') {
						return { status: 200, data: { data: { id: 'wf-alpha' } } };
					}
					if (path === '/rest/credentials/cred-alpha' && init?.method === 'GET') {
						return { status: 200, data: { data: { id: 'cred-alpha' } } };
					}
					return { status: 403, data: { message: 'Forbidden' } };
				},
			});

			const outsiderClient = createStubClient({
				rawHandler: () => ({ status: 404, data: { message: 'Not found' } }),
			});

			const outcomes = await IamUpgradeSuite.verifyPostUpgrade(ownerClient, baseState, {
				editor: editorClient,
				viewer: viewerClient,
				outsider: outsiderClient,
			});

			expect(outcomes.length).toBe(2 + 3 + 3 + 5 + 4);
			expect(outcomes.every((o) => o.passed)).toBe(true);
		});

		it('catches viewer PATCH leak, outsider workflow read leak, and missing project post-upgrade', async () => {
			const ownerClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/projects' && init?.method === 'GET') {
						// Team Beta disappeared after upgrade!
						return { status: 200, data: { data: [baseState.projects.alpha] } };
					}
					return {
						status: 200,
						data: {
							data: { id: 'wf-alpha', name: baseState.workflow.name, nodes: [], connections: {} },
						},
					};
				},
			});

			const leakyViewerClient = createStubClient({
				rawHandler: (path, init) => {
					if (
						path === '/rest/workflows/wf-alpha' &&
						(init?.method === 'GET' || init?.method === 'PATCH')
					) {
						// Regression: viewer is allowed to PATCH workflow!
						return { status: 200, data: { data: { id: 'wf-alpha' } } };
					}
					if (path === '/rest/credentials/cred-alpha' && init?.method === 'GET') {
						return { status: 200, data: { data: { id: 'cred-alpha' } } };
					}
					if (path === '/rest/workflow-history/workflow/wf-alpha' && init?.method === 'GET') {
						return { status: 200, data: { data: [{ versionId: 'v1' }] } };
					}
					return { status: 403, data: {} };
				},
			});

			const leakyOutsiderClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/workflows/wf-alpha' && init?.method === 'GET') {
						// Regression: outsider can read Team Alpha workflow!
						return { status: 200, data: { data: { id: 'wf-alpha' } } };
					}
					return { status: 403, data: {} };
				},
			});

			const outcomes = await IamUpgradeSuite.verifyPostUpgrade(ownerClient, baseState, {
				viewer: leakyViewerClient,
				outsider: leakyOutsiderClient,
			});

			const failed = outcomes.filter((o) => !o.passed);
			expect(failed.map((o) => o.name)).toEqual([
				'iam:project-survives:beta',
				'iam:project-viewer:update:workflow:wf-alpha',
				'iam:outsider:read:workflow:wf-alpha',
			]);
			expect(failed[1]?.detail).toContain('Role boundary leak');
			expect(failed[2]?.detail).toContain('Role boundary leak');
		});

		it('catches IAM-597 (viewer blocked from workflow version history) and IAM-883 (custom role scopes lost)', async () => {
			const stateWithCustomRole: IamSeedState = {
				...baseState,
				customRole: {
					supported: true,
					slug: 'project:custom-auditor-1',
					displayName: 'Custom Auditor',
					scopes: ['workflow:read', 'workflow:list', 'credential:read', 'project:read'],
				},
			};

			const ownerClient = createStubClient({
				rawHandler: (path) => {
					if (path === '/rest/projects') {
						return {
							status: 200,
							data: { data: [baseState.projects.alpha, baseState.projects.beta] },
						};
					}
					if (path === '/rest/workflow-history/workflow/wf-alpha') {
						return { status: 200, data: { data: [{ versionId: 'v1' }] } };
					}
					if (path === '/rest/roles/project%3Acustom-auditor-1') {
						// IAM-883 regression: workflow:read and credential:read lost after upgrade!
						return {
							status: 200,
							data: { data: { slug: 'project:custom-auditor-1', scopes: ['project:read'] } },
						};
					}
					return {
						status: 200,
						data: {
							data: { id: 'wf-alpha', name: baseState.workflow.name, nodes: [], connections: {} },
						},
					};
				},
			});

			const blockedViewerClient = createStubClient({
				rawHandler: (path, init) => {
					if (path === '/rest/workflow-history/workflow/wf-alpha') {
						// IAM-597 regression: viewer gets 403 on version history
						return { status: 403, data: {} };
					}
					if (init?.method === 'GET') return { status: 200, data: { data: { id: 'ok' } } };
					return { status: 403, data: {} };
				},
			});

			const brokenCustomAuditorClient = createStubClient({
				rawHandler: () => ({ status: 403, data: {} }),
			});

			const outcomes = await IamUpgradeSuite.verifyPostUpgrade(ownerClient, stateWithCustomRole, {
				viewer: blockedViewerClient,
				customAuditor: brokenCustomAuditorClient,
			});

			const failedNames = outcomes.filter((o) => !o.passed).map((o) => o.name);
			expect(failedNames).toContain('iam:project-viewer:read:workflow-history:wf-alpha');
			expect(failedNames).toContain('iam:custom-role-scopes-preserved');
			expect(failedNames).toContain('iam:custom-auditor:read:workflow:wf-alpha');
			expect(failedNames).toContain('iam:custom-auditor:read:credential:cred-alpha');
		});
	});
});
