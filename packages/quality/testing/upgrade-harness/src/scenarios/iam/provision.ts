import { N8nHttpClient } from '../../client/n8n-api';
import type { N8nUpgradeClient } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';
import type { IamRoleClientKey, IamRoleClients } from './matrix';

export type ProjectRoleSlug = 'project:admin' | 'project:editor' | 'project:viewer' | (string & {});

export type ParsedInviteLink =
	| { kind: 'token'; token: string }
	| { kind: 'legacy'; inviterId: string; inviteeId: string };

export interface ProvisionedIamUser {
	key: IamRoleClientKey;
	userId: string;
	email: string;
	password: string;
	firstName: string;
	lastName: string;
	projectId: string;
	projectRole: ProjectRoleSlug;
}

export interface ProvisionIamRoleUsersOptions {
	prefix: string;
	alphaProjectId: string;
	betaProjectId: string;
	/** Optional custom project role slug (IAM-883); when supplied, a 5th live user is provisioned with this role on Team Alpha. */
	customRoleSlug?: string;
	/** Password set for all invited test users (must satisfy n8n password policy). */
	password?: string;
	/** Injectable client factory for unit tests; defaults to `new N8nHttpClient(baseUrl)`. */
	createClient?: (baseUrl: string) => N8nUpgradeClient;
}

export interface ProvisionedIamUsersResult {
	users: Partial<Record<IamRoleClientKey, ProvisionedIamUser>> & {
		admin: ProvisionedIamUser;
		editor: ProvisionedIamUser;
		viewer: ProvisionedIamUser;
		outsider: ProvisionedIamUser;
	};
	roleClients: IamRoleClients;
}

export interface LoginProvisionedIamUsersResult {
	roleClients: IamRoleClients;
	loginOutcomes: CheckOutcome[];
}

const DEFAULT_IAM_USER_PASSWORD = 'UpgradeIamUserPass123!';

function sanitizeEmailSlug(prefix: string): string {
	return (
		prefix
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'iam'
	);
}

/**
 * Parses an n8n `inviteAcceptUrl` across 2.x minor versions:
 * - Modern JWT format: `https://.../signup?token=<jwt>`
 * - Legacy UUID format: `https://.../signup?inviterId=<uuid>&id=<uuid>`
 */
export function parseInviteAcceptUrl(url: string): ParsedInviteLink {
	let parsed: URL;
	try {
		parsed = new URL(url, 'http://localhost');
	} catch (error) {
		throw new Error(
			`Invalid inviteAcceptUrl "${url}": ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const token = parsed.searchParams.get('token');
	if (token && token.trim().length > 0) {
		return { kind: 'token', token: token.trim() };
	}

	const inviterId = parsed.searchParams.get('inviterId');
	const inviteeId = parsed.searchParams.get('id') ?? parsed.searchParams.get('inviteeId');
	if (inviterId && inviteeId) {
		return { kind: 'legacy', inviterId: inviterId.trim(), inviteeId: inviteeId.trim() };
	}

	throw new Error(
		`inviteAcceptUrl "${url}" contained neither a JWT "token" nor legacy "inviterId"+"id" query params`,
	);
}

async function acceptUserInvitation(
	guestClient: N8nUpgradeClient,
	inviteAcceptUrl: string,
	profile: { firstName: string; lastName: string; password: string },
): Promise<void> {
	const parsed = parseInviteAcceptUrl(inviteAcceptUrl);

	if (parsed.kind === 'token') {
		const res = await guestClient.rawRequest('/rest/invitations/accept', {
			method: 'POST',
			json: {
				token: parsed.token,
				firstName: profile.firstName,
				lastName: profile.lastName,
				password: profile.password,
			},
		});
		if (!res.ok) {
			throw new Error(
				`POST /rest/invitations/accept failed (${res.status}): ${res.rawText.slice(0, 300)}`,
			);
		}
		return;
	}

	const res = await guestClient.rawRequest(
		`/rest/invitations/${encodeURIComponent(parsed.inviteeId)}/accept`,
		{
			method: 'POST',
			json: {
				inviterId: parsed.inviterId,
				firstName: profile.firstName,
				lastName: profile.lastName,
				password: profile.password,
			},
		},
	);
	if (!res.ok) {
		throw new Error(
			`POST /rest/invitations/${parsed.inviteeId}/accept failed (${res.status}): ${res.rawText.slice(0, 300)}`,
		);
	}
}

/**
 * Provisions 4 live black-box n8n users via the REST invitation + project membership APIs:
 * - `admin`: `project:admin` on `Team Alpha`
 * - `editor`: `project:editor` on `Team Alpha`
 * - `viewer`: `project:viewer` on `Team Alpha`
 * - `outsider`: `project:editor` on `Team Beta` (no access to `Team Alpha`)
 */
export async function provisionIamRoleUsers(
	ownerClient: N8nUpgradeClient,
	options: ProvisionIamRoleUsersOptions,
): Promise<ProvisionedIamUsersResult> {
	const slug = sanitizeEmailSlug(options.prefix);
	const password = options.password ?? DEFAULT_IAM_USER_PASSWORD;
	const createClient = options.createClient ?? ((url: string) => new N8nHttpClient(url));

	const specs: Array<{
		key: IamRoleClientKey;
		email: string;
		firstName: string;
		lastName: string;
		projectId: string;
		projectRole: ProjectRoleSlug;
	}> = [
		{
			key: 'admin',
			email: `${slug}-admin@n8n.test`,
			firstName: 'Alpha',
			lastName: 'Admin',
			projectId: options.alphaProjectId,
			projectRole: 'project:admin',
		},
		{
			key: 'editor',
			email: `${slug}-editor@n8n.test`,
			firstName: 'Alpha',
			lastName: 'Editor',
			projectId: options.alphaProjectId,
			projectRole: 'project:editor',
		},
		{
			key: 'viewer',
			email: `${slug}-viewer@n8n.test`,
			firstName: 'Alpha',
			lastName: 'Viewer',
			projectId: options.alphaProjectId,
			projectRole: 'project:viewer',
		},
		{
			key: 'outsider',
			email: `${slug}-outsider@n8n.test`,
			firstName: 'Beta',
			lastName: 'Outsider',
			projectId: options.betaProjectId,
			projectRole: 'project:editor',
		},
		...(options.customRoleSlug
			? [
					{
						key: 'customAuditor' as const,
						email: `${slug}-custom-auditor@n8n.test`,
						firstName: 'Alpha',
						lastName: 'CustomAuditor',
						projectId: options.alphaProjectId,
						projectRole: options.customRoleSlug,
					},
				]
			: []),
	];

	const invites = await ownerClient.inviteUsers(
		specs.map((spec) => ({ email: spec.email, role: 'global:member' })),
	);
	const inviteByEmail = new Map(invites.map((inv) => [inv.email.toLowerCase(), inv]));

	const users = {} as ProvisionedIamUsersResult['users'];
	const roleClients: IamRoleClients = {};

	for (const spec of specs) {
		const invite = inviteByEmail.get(spec.email.toLowerCase());
		if (!invite || !invite.id) {
			throw new Error(`POST /rest/invitations did not return a user record for ${spec.email}`);
		}
		if (!invite.inviteAcceptUrl) {
			throw new Error(
				`POST /rest/invitations did not return inviteAcceptUrl for ${spec.email} (ensure SMTP is not enabled so invite links are returned in REST responses)`,
			);
		}

		const userClient = createClient(ownerClient.baseUrl);
		await acceptUserInvitation(userClient, invite.inviteAcceptUrl, {
			firstName: spec.firstName,
			lastName: spec.lastName,
			password,
		});
		await userClient.login(spec.email, password);

		users[spec.key] = {
			key: spec.key,
			userId: invite.id,
			email: spec.email,
			password,
			firstName: spec.firstName,
			lastName: spec.lastName,
			projectId: spec.projectId,
			projectRole: spec.projectRole,
		};
		roleClients[spec.key] = userClient;
	}

	// Assign Team Alpha members (admin, editor, viewer, and optional customAuditor)
	const alphaKeys: IamRoleClientKey[] = [
		'admin',
		'editor',
		'viewer',
		...(users.customAuditor ? (['customAuditor'] as const) : []),
	];
	const alphaRelations = alphaKeys.map((key) => ({
		userId: users[key]!.userId,
		role: users[key]!.projectRole,
	}));
	const alphaAssign = await ownerClient.rawRequest(
		`/rest/projects/${encodeURIComponent(options.alphaProjectId)}/users`,
		{
			method: 'POST',
			json: { relations: alphaRelations },
		},
	);
	if (!alphaAssign.ok) {
		throw new Error(
			`Failed to assign Team Alpha members (${alphaAssign.status}): ${alphaAssign.rawText.slice(0, 300)}`,
		);
	}

	// Assign Team Beta member (outsider)
	const betaAssign = await ownerClient.rawRequest(
		`/rest/projects/${encodeURIComponent(options.betaProjectId)}/users`,
		{
			method: 'POST',
			json: {
				relations: [{ userId: users.outsider.userId, role: users.outsider.projectRole }],
			},
		},
	);
	if (!betaAssign.ok) {
		throw new Error(
			`Failed to assign Team Beta member (${betaAssign.status}): ${betaAssign.rawText.slice(0, 300)}`,
		);
	}

	return { users, roleClients };
}

/**
 * Re-authenticates every provisioned IAM user after an upgrade (both Control A->A and
 * Candidate A->B) using their persisted email & password, producing per-role `CheckOutcome`s
 * so password-hash or auth regressions surface cleanly instead of aborting the suite.
 */
export async function loginProvisionedIamUsers(
	baseUrl: string,
	users: Partial<Record<IamRoleClientKey, ProvisionedIamUser>>,
	options: { createClient?: (baseUrl: string) => N8nUpgradeClient } = {},
): Promise<LoginProvisionedIamUsersResult> {
	const createClient = options.createClient ?? ((url: string) => new N8nHttpClient(url));
	const roleClients: IamRoleClients = {};
	const loginOutcomes: CheckOutcome[] = [];

	const keys: IamRoleClientKey[] = ['admin', 'editor', 'viewer', 'outsider', 'customAuditor'];
	for (const key of keys) {
		const user = users[key];
		if (!user) continue;
		const checkName = `iam:login:${key}`;
		try {
			const client = createClient(baseUrl);
			await client.login(user.email, user.password);
			roleClients[key] = client;
			loginOutcomes.push({
				name: checkName,
				passed: true,
				detail: `Provisioned IAM user "${key}" (${user.email}) logged in cleanly post-upgrade`,
				observed: { role: key, email: user.email },
			});
		} catch (error) {
			loginOutcomes.push({
				name: checkName,
				passed: false,
				detail: `Provisioned IAM user "${key}" (${user.email}) failed to log in post-upgrade: ${error instanceof Error ? error.message : String(error)}`,
				observed: { role: key, email: user.email },
			});
		}
	}

	return { roleClients, loginOutcomes };
}
