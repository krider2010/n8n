import { describe, expect, it, vi } from 'vitest';

import type { N8nUpgradeClient } from '../../../client/types';
import {
	loginProvisionedIamUsers,
	parseInviteAcceptUrl,
	provisionIamRoleUsers,
} from '../provision';

function createStubClient(
	baseUrl: string,
	handlers: {
		inviteUsers?: N8nUpgradeClient['inviteUsers'];
		rawRequest?: N8nUpgradeClient['rawRequest'];
		login?: N8nUpgradeClient['login'];
	} = {},
): N8nUpgradeClient {
	const client: N8nUpgradeClient = {
		baseUrl,
		cookieHeader: undefined,
		async setupOwner() {},
		login:
			handlers.login ??
			(async (email) => {
				return `n8n-auth=${email}`;
			}),
		withSession() {
			return client;
		},
		async getHealth() {
			return { ok: true, status: 200 };
		},
		async getSettings() {
			return {};
		},
		async createWorkflow(wf) {
			return { ...wf, id: 'wf-1', active: false };
		},
		async updateWorkflow(id, patch) {
			return { id, name: patch.name ?? '', nodes: [], connections: {}, active: false };
		},
		async getWorkflow(id) {
			return { id, name: '', nodes: [], connections: {}, active: false };
		},
		async activateWorkflow(id) {
			return { id, name: '', nodes: [], connections: {}, active: true };
		},
		async deactivateWorkflow(id) {
			return { id, name: '', nodes: [], connections: {}, active: false };
		},
		async runWorkflowManually() {
			return { status: 200, body: {} };
		},
		async listExecutions() {
			return [];
		},
		async getExecution(id) {
			return { id, workflowId: '', finished: true, mode: 'manual', status: 'success' };
		},
		async callWebhook() {
			return { status: 200, headers: {}, body: {}, rawText: '{}' };
		},
		async createCredential(p) {
			return { id: 'c1', name: p.name, type: p.type };
		},
		async createProject(name) {
			return { id: 'p1', name };
		},
		inviteUsers: handlers.inviteUsers ?? (async () => []),
		rawRequest:
			handlers.rawRequest ??
			(async () => ({ status: 200, ok: true, data: {} as never, rawText: '{}', headers: {} })),
	};
	return client;
}

describe('IAM multi-user provisioning', () => {
	it('parses both modern JWT and legacy UUID inviteAcceptUrl formats', () => {
		expect(parseInviteAcceptUrl('https://n8n.test/signup?token=jwt.payload.sig')).toEqual({
			kind: 'token',
			token: 'jwt.payload.sig',
		});

		expect(
			parseInviteAcceptUrl('http://localhost:5678/signup?inviterId=owner-1&id=user-2'),
		).toEqual({
			kind: 'legacy',
			inviterId: 'owner-1',
			inviteeId: 'user-2',
		});

		expect(() => parseInviteAcceptUrl('https://n8n.test/signin')).toThrow(/neither a JWT/i);
	});

	it('invites 4 users, accepts JWT invites, logs them in, and assigns project roles', async () => {
		const ownerRequests: Array<{ path: string; body: unknown }> = [];
		const guestRequests: Array<{ path: string; body: unknown }> = [];
		const loggedInEmails: string[] = [];

		const ownerClient = createStubClient('http://n8n:5678', {
			inviteUsers: async (users) =>
				users.map((u, idx) => ({
					id: `uid-${idx + 1}`,
					email: u.email,
					inviteAcceptUrl: `http://n8n:5678/signup?token=tok-${idx + 1}`,
				})),
			rawRequest: async (path, init) => {
				ownerRequests.push({ path, body: init?.json });
				return { status: 200, ok: true, data: {} as never, rawText: '{}', headers: {} };
			},
		});

		const result = await provisionIamRoleUsers(ownerClient, {
			prefix: 'Iam Test 1',
			alphaProjectId: 'proj-alpha',
			betaProjectId: 'proj-beta',
			createClient: (url) =>
				createStubClient(url, {
					rawRequest: async (path, init) => {
						guestRequests.push({ path, body: init?.json });
						return { status: 200, ok: true, data: {} as never, rawText: '{}', headers: {} };
					},
					login: async (email) => {
						loggedInEmails.push(email);
						return `cookie-${email}`;
					},
				}),
		});

		expect(Object.keys(result.users).sort()).toEqual(['admin', 'editor', 'outsider', 'viewer']);
		expect(guestRequests).toHaveLength(4);
		expect(guestRequests.every((r) => r.path === '/rest/invitations/accept')).toBe(true);
		expect(loggedInEmails).toHaveLength(4);

		expect(ownerRequests).toEqual([
			{
				path: '/rest/projects/proj-alpha/users',
				body: {
					relations: [
						{ userId: 'uid-1', role: 'project:admin' },
						{ userId: 'uid-2', role: 'project:editor' },
						{ userId: 'uid-3', role: 'project:viewer' },
					],
				},
			},
			{
				path: '/rest/projects/proj-beta/users',
				body: {
					relations: [{ userId: 'uid-4', role: 'project:editor' }],
				},
			},
		]);
	});

	it('supports legacy inviterId+id invite acceptance URLs', async () => {
		const guestPaths: string[] = [];

		const ownerClient = createStubClient('http://n8n:5678', {
			inviteUsers: async (users) =>
				users.map((u, idx) => ({
					id: `legacy-${idx + 1}`,
					email: u.email,
					inviteAcceptUrl: `http://n8n:5678/signup?inviterId=owner-0&id=legacy-${idx + 1}`,
				})),
		});

		await provisionIamRoleUsers(ownerClient, {
			prefix: 'legacy',
			alphaProjectId: 'p-a',
			betaProjectId: 'p-b',
			createClient: (url) =>
				createStubClient(url, {
					rawRequest: async (path) => {
						guestPaths.push(path);
						return { status: 200, ok: true, data: {} as never, rawText: '{}', headers: {} };
					},
				}),
		});

		expect(guestPaths).toEqual([
			'/rest/invitations/legacy-1/accept',
			'/rest/invitations/legacy-2/accept',
			'/rest/invitations/legacy-3/accept',
			'/rest/invitations/legacy-4/accept',
		]);
	});

	it('re-authenticates provisioned users post-upgrade and reports failed logins cleanly', async () => {
		const ownerClient = createStubClient('http://n8n:5678', {
			inviteUsers: async (users) =>
				users.map((u, idx) => ({
					id: `u-${idx}`,
					email: u.email,
					inviteAcceptUrl: `http://n8n:5678/signup?token=t-${idx}`,
				})),
		});

		const { users } = await provisionIamRoleUsers(ownerClient, {
			prefix: 'relogin',
			alphaProjectId: 'p-a',
			betaProjectId: 'p-b',
			createClient: (url) => createStubClient(url),
		});

		const loginSpy = vi.fn(async (email: string) => {
			if (email.includes('viewer')) {
				throw new Error('401 Invalid credentials');
			}
			return `cookie-${email}`;
		});

		const { roleClients, loginOutcomes } = await loginProvisionedIamUsers(
			'http://n8n:5678',
			users,
			{
				createClient: (url) => createStubClient(url, { login: loginSpy }),
			},
		);

		expect(loginOutcomes).toHaveLength(4);
		expect(loginOutcomes.find((o) => o.name === 'iam:login:admin')?.passed).toBe(true);
		expect(loginOutcomes.find((o) => o.name === 'iam:login:editor')?.passed).toBe(true);
		expect(loginOutcomes.find((o) => o.name === 'iam:login:viewer')?.passed).toBe(false);
		expect(loginOutcomes.find((o) => o.name === 'iam:login:outsider')?.passed).toBe(true);
		expect(roleClients.viewer).toBeUndefined();
		expect(roleClients.admin).toBeDefined();
	});
});
