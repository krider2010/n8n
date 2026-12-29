import type {
	CredentialRecord,
	ExecutionDetail,
	ExecutionSummary,
	N8nUpgradeClient,
	OwnerCredentials,
	ProjectRecord,
	UserInviteResult,
	WebhookResponse,
	WorkflowDefinition,
	WorkflowRecord,
} from './types';

function unwrapData<T>(payload: unknown): T {
	if (payload !== null && typeof payload === 'object' && 'data' in payload) {
		return (payload as { data: T }).data;
	}
	return payload as T;
}

function extractSetCookies(headers: Headers): string | undefined {
	const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
	const raw = typeof getSetCookie === 'function' ? getSetCookie.call(headers) : [];
	if (raw.length === 0) {
		const single = headers.get('set-cookie');
		if (!single) return undefined;
		return single.split(';')[0]?.trim();
	}
	return raw
		.map((entry) => entry.split(';')[0]?.trim())
		.filter((part): part is string => Boolean(part))
		.join('; ');
}

function headersToRecord(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key.toLowerCase()] = value;
	});
	return out;
}

async function parseResponseBody(response: Response): Promise<{ data: unknown; rawText: string }> {
	const rawText = await response.text();
	if (!rawText) {
		return { data: null, rawText: '' };
	}
	try {
		return { data: JSON.parse(rawText), rawText };
	} catch {
		return { data: rawText, rawText };
	}
}

/**
 * Version-agnostic REST client for n8n 2.x and 3.x instances.
 * Uses only stable editor/webhook endpoints with graceful fallbacks across minor versions
 * (e.g., `/rest/workflows/:id/activate` vs PATCH `active: true`).
 */
export class N8nHttpClient implements N8nUpgradeClient {
	readonly baseUrl: string;
	private _cookieHeader: string | undefined;

	constructor(baseUrl: string, cookieHeader?: string) {
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this._cookieHeader = cookieHeader;
	}

	get cookieHeader(): string | undefined {
		return this._cookieHeader;
	}

	withSession(cookieHeader: string): N8nUpgradeClient {
		return new N8nHttpClient(this.baseUrl, cookieHeader);
	}

	async rawRequest<T = unknown>(
		path: string,
		init: RequestInit & { json?: unknown } = {},
	): Promise<{
		status: number;
		ok: boolean;
		data: T;
		rawText: string;
		headers: Record<string, string>;
	}> {
		const { json, headers: initHeaders, ...rest } = init;
		const headers = new Headers(initHeaders);
		if (this._cookieHeader && !headers.has('cookie')) {
			headers.set('cookie', this._cookieHeader);
		}
		let body = rest.body;
		if (json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(json);
		}

		const normalizedPath = path.startsWith('/') ? path : `/${path}`;
		const response = await fetch(`${this.baseUrl}${normalizedPath}`, {
			...rest,
			headers,
			body,
		});

		const newCookie = extractSetCookies(response.headers);
		if (newCookie && (normalizedPath === '/rest/login' || normalizedPath === '/rest/owner/setup')) {
			this._cookieHeader = newCookie;
		}

		const { data, rawText } = await parseResponseBody(response);
		return {
			status: response.status,
			ok: response.ok,
			data: data as T,
			rawText,
			headers: headersToRecord(response.headers),
		};
	}

	async getHealth(): Promise<{ ok: boolean; status: number }> {
		try {
			const res = await this.rawRequest('/healthz', { method: 'GET' });
			return { ok: res.ok, status: res.status };
		} catch {
			return { ok: false, status: 0 };
		}
	}

	async getSettings(): Promise<Record<string, unknown>> {
		const res = await this.rawRequest('/rest/settings', { method: 'GET' });
		if (!res.ok) {
			throw new Error(`GET /rest/settings failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<Record<string, unknown>>(res.data);
	}

	async setupOwner(owner: OwnerCredentials): Promise<void> {
		let res = await this.rawRequest('/rest/owner/setup', {
			method: 'POST',
			json: {
				email: owner.email,
				password: owner.password,
				firstName: owner.firstName ?? 'Upgrade',
				lastName: owner.lastName ?? 'Owner',
			},
		});
		// Older 2.x images can expose /healthz/readiness slightly before REST routes finish mounting.
		for (
			let attempt = 0;
			attempt < 10 && (res.status === 404 || res.status === 502 || res.status === 503);
			attempt++
		) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			res = await this.rawRequest('/rest/owner/setup', {
				method: 'POST',
				json: {
					email: owner.email,
					password: owner.password,
					firstName: owner.firstName ?? 'Upgrade',
					lastName: owner.lastName ?? 'Owner',
				},
			});
		}
		if (!res.ok && res.status !== 400) {
			throw new Error(`POST /rest/owner/setup failed (${res.status}): ${res.rawText}`);
		}
		await this.login(owner.email, owner.password);
	}

	async login(email: string, password: string): Promise<string> {
		let res = await this.rawRequest('/rest/login', {
			method: 'POST',
			json: { emailOrLdapLoginId: email, password },
		});
		for (
			let attempt = 0;
			attempt < 10 && (res.status === 404 || res.status === 502 || res.status === 503);
			attempt++
		) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			res = await this.rawRequest('/rest/login', {
				method: 'POST',
				json: { emailOrLdapLoginId: email, password },
			});
		}
		if (!res.ok) {
			throw new Error(`POST /rest/login failed for ${email} (${res.status}): ${res.rawText}`);
		}
		if (!this._cookieHeader) {
			throw new Error(`POST /rest/login succeeded for ${email} but returned no session cookie`);
		}
		return this._cookieHeader;
	}

	async createWorkflow(workflow: WorkflowDefinition): Promise<WorkflowRecord> {
		const payload: Record<string, unknown> = {
			name: workflow.name,
			nodes: workflow.nodes,
			connections: workflow.connections,
			settings: workflow.settings ?? { executionOrder: 'v1' },
			staticData: workflow.staticData ?? null,
			active: false,
		};
		if (workflow.pinData !== undefined) payload.pinData = workflow.pinData;
		if (workflow.tags !== undefined) payload.tags = workflow.tags;
		if (workflow.parentFolderId !== undefined) payload.parentFolderId = workflow.parentFolderId;
		if (workflow.projectId !== undefined) payload.projectId = workflow.projectId;
		const res = await this.rawRequest('/rest/workflows', {
			method: 'POST',
			json: payload,
		});
		if (!res.ok) {
			throw new Error(`POST /rest/workflows failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<WorkflowRecord>(res.data);
	}

	async updateWorkflow(id: string, patch: Partial<WorkflowDefinition>): Promise<WorkflowRecord> {
		const existing = await this.getWorkflow(id);
		const payload: Record<string, unknown> = {
			name: patch.name ?? existing.name,
			nodes: patch.nodes ?? existing.nodes,
			connections: patch.connections ?? existing.connections,
			settings: patch.settings ?? existing.settings ?? { executionOrder: 'v1' },
			staticData: patch.staticData !== undefined ? patch.staticData : existing.staticData,
			versionId: existing.versionId,
		};
		if (patch.pinData !== undefined) payload.pinData = patch.pinData;
		else if (existing.pinData !== undefined) payload.pinData = existing.pinData;
		if (patch.tags !== undefined) payload.tags = patch.tags;
		if (patch.parentFolderId !== undefined) payload.parentFolderId = patch.parentFolderId;
		const res = await this.rawRequest(`/rest/workflows/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			json: payload,
		});
		if (!res.ok) {
			throw new Error(`PATCH /rest/workflows/${id} failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<WorkflowRecord>(res.data);
	}

	async getWorkflow(id: string): Promise<WorkflowRecord> {
		const res = await this.rawRequest(`/rest/workflows/${encodeURIComponent(id)}`, {
			method: 'GET',
		});
		if (!res.ok) {
			throw new Error(`GET /rest/workflows/${id} failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<WorkflowRecord>(res.data);
	}

	async activateWorkflow(id: string, versionId?: string): Promise<WorkflowRecord> {
		const current = await this.getWorkflow(id);
		const targetVersionId = versionId ?? current.versionId;

		// n8n 2.x publish-workflow endpoint takes `{ versionId }`; older builds accept PATCH `{ active: true }`.
		const activateRes = await this.rawRequest(
			`/rest/workflows/${encodeURIComponent(id)}/activate`,
			{
				method: 'POST',
				json: targetVersionId ? { versionId: targetVersionId } : {},
			},
		);
		if (activateRes.ok) {
			await this.waitForPublication(id, targetVersionId);
			return unwrapData<WorkflowRecord>(activateRes.data);
		}

		const patchRes = await this.rawRequest(`/rest/workflows/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			json: {
				active: true,
				versionId: targetVersionId,
			},
		});
		if (!patchRes.ok) {
			throw new Error(
				`Failed to activate workflow ${id}: POST /activate (${activateRes.status}: ${activateRes.rawText}), PATCH (${patchRes.status}: ${patchRes.rawText})`,
			);
		}
		return unwrapData<WorkflowRecord>(patchRes.data);
	}

	private async waitForPublication(
		id: string,
		targetVersionId?: string,
		timeoutMs = 15_000,
	): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const statusRes = await this.rawRequest<{
				data?: { status?: string; liveVersionId?: string };
				status?: string;
				liveVersionId?: string;
			}>(`/rest/workflows/${encodeURIComponent(id)}/publication-status`, { method: 'GET' });
			// Older 2.x builds without async publication-status return 404 — activation is synchronous there.
			if (statusRes.status === 404 || statusRes.status === 405) return;
			if (statusRes.ok) {
				const pub = unwrapData<{ status?: string; liveVersionId?: string }>(statusRes.data);
				if (
					pub?.status === 'published' &&
					(!targetVersionId || !pub.liveVersionId || pub.liveVersionId === targetVersionId)
				) {
					return;
				}
				if (pub?.status === 'failed') {
					throw new Error(`Workflow ${id} publication failed: ${statusRes.rawText}`);
				}
			}
			await new Promise((r) => setTimeout(r, 200));
		}
	}

	async deactivateWorkflow(id: string): Promise<WorkflowRecord> {
		const deactivateRes = await this.rawRequest(
			`/rest/workflows/${encodeURIComponent(id)}/deactivate`,
			{ method: 'POST', json: {} },
		);
		if (deactivateRes.ok) {
			return unwrapData<WorkflowRecord>(deactivateRes.data);
		}
		const patchRes = await this.rawRequest(`/rest/workflows/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			json: { active: false },
		});
		if (!patchRes.ok) {
			throw new Error(
				`Failed to deactivate workflow ${id} (${patchRes.status}): ${patchRes.rawText}`,
			);
		}
		return unwrapData<WorkflowRecord>(patchRes.data);
	}

	async runWorkflowManually(
		workflow: WorkflowRecord,
	): Promise<{ executionId?: string; status: number; body: unknown }> {
		const res = await this.rawRequest(`/rest/workflows/${encodeURIComponent(workflow.id)}/run`, {
			method: 'POST',
			json: {
				workflowData: workflow,
			},
		});
		const unwrapped = unwrapData<Record<string, unknown> | null>(res.data);
		const executionId =
			unwrapped && typeof unwrapped === 'object' && typeof unwrapped.executionId === 'string'
				? unwrapped.executionId
				: undefined;
		return { executionId, status: res.status, body: unwrapped };
	}

	async listExecutions(workflowId: string, limit = 50): Promise<ExecutionSummary[]> {
		const filter = encodeURIComponent(JSON.stringify({ workflowId }));
		const res = await this.rawRequest(`/rest/executions?filter=${filter}&limit=${limit}`, {
			method: 'GET',
		});
		if (!res.ok) {
			throw new Error(`GET /rest/executions failed (${res.status}): ${res.rawText}`);
		}
		const unwrapped = unwrapData<{ results?: ExecutionSummary[] } | ExecutionSummary[]>(res.data);
		if (Array.isArray(unwrapped)) {
			return unwrapped;
		}
		return unwrapped.results ?? [];
	}

	async getExecution(executionId: string): Promise<ExecutionDetail> {
		const res = await this.rawRequest(`/rest/executions/${encodeURIComponent(executionId)}`, {
			method: 'GET',
		});
		if (!res.ok) {
			throw new Error(`GET /rest/executions/${executionId} failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<ExecutionDetail>(res.data);
	}

	async callWebhook(
		path: string,
		options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
	): Promise<WebhookResponse> {
		const cleanPath = path.replace(/^\/+/, '');
		const res = await this.rawRequest(`/webhook/${cleanPath}`, {
			method: options.method ?? 'POST',
			headers: options.headers,
			json: options.body,
		});
		return {
			status: res.status,
			headers: res.headers,
			body: res.data,
			rawText: res.rawText,
		};
	}

	async createCredential(payload: {
		name: string;
		type: string;
		data: Record<string, unknown>;
		projectId?: string;
	}): Promise<CredentialRecord> {
		const res = await this.rawRequest('/rest/credentials', {
			method: 'POST',
			json: payload,
		});
		if (!res.ok) {
			throw new Error(`POST /rest/credentials failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<CredentialRecord>(res.data);
	}

	async createProject(name: string): Promise<ProjectRecord> {
		const res = await this.rawRequest('/rest/projects', {
			method: 'POST',
			json: { name },
		});
		if (!res.ok) {
			throw new Error(`POST /rest/projects failed (${res.status}): ${res.rawText}`);
		}
		return unwrapData<ProjectRecord>(res.data);
	}

	async inviteUsers(users: Array<{ email: string; role: string }>): Promise<UserInviteResult[]> {
		const res = await this.rawRequest('/rest/invitations', {
			method: 'POST',
			json: users,
		});
		if (!res.ok) {
			throw new Error(`POST /rest/invitations failed (${res.status}): ${res.rawText}`);
		}
		const raw = unwrapData<Array<{ user?: UserInviteResult } & Partial<UserInviteResult>>>(
			res.data,
		);
		return raw.map((entry) => ({
			id: entry.user?.id ?? entry.id ?? '',
			email: entry.user?.email ?? entry.email ?? '',
			inviteAcceptUrl: entry.user?.inviteAcceptUrl ?? entry.inviteAcceptUrl,
		}));
	}
}
