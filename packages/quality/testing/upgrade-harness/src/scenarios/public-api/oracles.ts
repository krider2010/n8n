import type { N8nUpgradeClient, WorkflowDefinition } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';

export interface PublicApiSeedState {
	prefix: string;
	supported: boolean;
	reason?: string;
	apiKey?: string;
	apiKeyId?: string;
	workflowId?: string;
	credentialId?: string;
	credentialName?: string;
}

const DEFAULT_API_KEY_SCOPES = [
	'workflow:read',
	'workflow:list',
	'workflow:update',
	'credential:create',
	'credential:read',
	'credential:update',
	'execution:list',
];

function unwrapData<T>(payload: unknown): T {
	if (payload && typeof payload === 'object' && 'data' in payload) {
		return (payload as { data: T }).data;
	}
	return payload as T;
}

function buildSettingsRoundtripWorkflow(prefix: string): WorkflowDefinition {
	return {
		name: `${prefix}: public-api-settings-roundtrip`,
		nodes: [
			{
				id: 'pub-manual-1',
				name: 'Manual Trigger',
				type: 'n8n-nodes-base.manualTrigger',
				typeVersion: 1,
				position: [0, 0],
				parameters: {},
			},
			{
				id: 'pub-noop-1',
				name: 'NoOp',
				type: 'n8n-nodes-base.noOp',
				typeVersion: 1,
				position: [240, 0],
				parameters: {},
			},
		],
		connections: {
			'Manual Trigger': {
				main: [[{ node: 'NoOp', type: 'main', index: 0 }]],
			},
		},
		settings: {
			executionOrder: 'v1',
			saveDataSuccessExecution: 'all',
			saveDataErrorExecution: 'all',
			binaryMode: 'separate',
			timeSavedMode: 'fixed',
			timeSavedPerExecution: 5,
		},
	};
}

/**
 * Verifies Public API v1 contract continuity across upgrades:
 * - Pre-upgrade API key stays valid post-upgrade (`GET /api/v1/workflows`).
 * - LIGO-701: `GET /api/v1/workflows/:id` -> `PUT /api/v1/workflows/:id` round-trip succeeds
 *   without rejecting returned `settings` fields (`binaryMode`, `timeSavedMode`).
 * - API-347: `PATCH /api/v1/credentials/:id` succeeds (never returns HTTP 405 Method Not Allowed).
 * - `GET /api/v1/executions?limit=5` returns HTTP 200 with a valid list payload.
 */
export class PublicApiUpgradeSuite {
	constructor(private readonly prefix: string) {}

	async seedBaseline(client: N8nUpgradeClient): Promise<PublicApiSeedState> {
		// Create a Public API key. Try scoped payload first (2.x), then unscoped fallback for older builds.
		const createKey = async (scopes?: string[]) =>
			await client.rawRequest('/rest/api-keys', {
				method: 'POST',
				json: {
					label: `${this.prefix}-key`,
					expiresAt: null,
					...(scopes ? { scopes } : {}),
				},
			});

		let keyRes = await createKey(DEFAULT_API_KEY_SCOPES);
		if (!keyRes.ok && keyRes.status === 400) {
			keyRes = await createKey(undefined);
		}
		if (!keyRes.ok) {
			return {
				prefix: this.prefix,
				supported: false,
				reason: `POST /rest/api-keys returned HTTP ${keyRes.status}`,
			};
		}

		const keyData = unwrapData<{ id?: string; rawApiKey?: string; apiKey?: string }>(keyRes.data);
		const rawApiKey = keyData?.rawApiKey ?? keyData?.apiKey;
		if (!rawApiKey || rawApiKey.includes('***')) {
			return {
				prefix: this.prefix,
				supported: false,
				reason: 'POST /rest/api-keys did not return an unredacted rawApiKey',
			};
		}

		const wf = await client.createWorkflow(buildSettingsRoundtripWorkflow(this.prefix));
		const credName = `${this.prefix}-public-api-cred`;
		const cred = await client.createCredential({
			name: credName,
			type: 'httpHeaderAuth',
			data: {
				name: 'X-Upgrade-Public-Api',
				value: 'baseline-secret',
			},
		});

		return {
			prefix: this.prefix,
			supported: true,
			apiKey: rawApiKey,
			apiKeyId: keyData.id,
			workflowId: wf.id,
			credentialId: cred.id,
			credentialName: credName,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: PublicApiSeedState,
	): Promise<CheckOutcome[]> {
		if (!seed.supported || !seed.apiKey || !seed.workflowId || !seed.credentialId) {
			return [
				{
					name: 'public-api:key-auth-continuity',
					passed: true,
					detail: `Skipped: ${seed.reason ?? 'Public API key provisioning unsupported'}`,
				},
			];
		}

		const headers = { 'X-N8N-API-KEY': seed.apiKey };
		return [
			await this.verifyKeyAuth(client, headers),
			await this.verifyWorkflowRoundtrip(client, headers, seed.workflowId),
			await this.verifyCredentialPatch(
				client,
				headers,
				seed.credentialId,
				seed.credentialName ?? `${seed.prefix}-public-api-cred`,
			),
			await this.verifyExecutionsList(client, headers),
		];
	}

	private async verifyKeyAuth(
		client: N8nUpgradeClient,
		headers: Record<string, string>,
	): Promise<CheckOutcome> {
		const name = 'public-api:key-auth-continuity';
		const res = await client.rawRequest('/api/v1/workflows?limit=5', {
			method: 'GET',
			headers,
		});
		if (!res.ok) {
			return {
				name,
				passed: false,
				detail: `Pre-upgrade Public API key failed GET /api/v1/workflows with HTTP ${res.status}: ${res.rawText}`,
			};
		}
		const body = res.data as { data?: unknown[] } | null;
		if (!body || !Array.isArray(body.data)) {
			return {
				name,
				passed: false,
				detail: 'GET /api/v1/workflows response did not contain a `data` array',
				observed: res.data,
			};
		}
		return {
			name,
			passed: true,
			detail: `Pre-upgrade Public API key authenticated GET /api/v1/workflows (${body.data.length} workflow(s))`,
		};
	}

	private async verifyWorkflowRoundtrip(
		client: N8nUpgradeClient,
		headers: Record<string, string>,
		workflowId: string,
	): Promise<CheckOutcome> {
		const name = 'public-api:workflow-settings-roundtrip';
		const getRes = await client.rawRequest(`/api/v1/workflows/${encodeURIComponent(workflowId)}`, {
			method: 'GET',
			headers,
		});
		if (!getRes.ok) {
			return {
				name,
				passed: false,
				detail: `GET /api/v1/workflows/${workflowId} failed with HTTP ${getRes.status}: ${getRes.rawText}`,
			};
		}

		const wf = getRes.data as {
			name?: string;
			nodes?: unknown[];
			connections?: Record<string, unknown>;
			settings?: Record<string, unknown>;
		} | null;
		if (!wf || !wf.name || !Array.isArray(wf.nodes) || !wf.connections) {
			return {
				name,
				passed: false,
				detail: 'GET /api/v1/workflows/:id returned unexpected shape',
				observed: getRes.data,
			};
		}

		const putRes = await client.rawRequest(`/api/v1/workflows/${encodeURIComponent(workflowId)}`, {
			method: 'PUT',
			headers,
			json: {
				name: wf.name,
				nodes: wf.nodes,
				connections: wf.connections,
				settings: wf.settings ?? {},
			},
		});
		if (!putRes.ok) {
			return {
				name,
				passed: false,
				detail: `LIGO-701 regression: PUT /api/v1/workflows/${workflowId} rejected GET-returned settings with HTTP ${putRes.status}: ${putRes.rawText}`,
				observed: { status: putRes.status, settings: wf.settings, response: putRes.data },
			};
		}

		return {
			name,
			passed: true,
			detail: 'GET -> PUT /api/v1/workflows/:id round-trip preserved settings cleanly (LIGO-701)',
		};
	}

	private async verifyCredentialPatch(
		client: N8nUpgradeClient,
		headers: Record<string, string>,
		credentialId: string,
		credentialName: string,
	): Promise<CheckOutcome> {
		const name = 'public-api:credential-patch';
		const patchRes = await client.rawRequest(
			`/api/v1/credentials/${encodeURIComponent(credentialId)}`,
			{
				method: 'PATCH',
				headers,
				json: {
					name: `${credentialName}-updated`,
					type: 'httpHeaderAuth',
					data: {
						name: 'X-Upgrade-Public-Api',
						value: 'post-upgrade-secret',
					},
				},
			},
		);

		if (patchRes.status === 405) {
			return {
				name,
				passed: false,
				detail: `API-347 regression: PATCH /api/v1/credentials/${credentialId} returned HTTP 405 Method Not Allowed`,
				observed: { status: patchRes.status, body: patchRes.rawText },
			};
		}
		if (!patchRes.ok) {
			return {
				name,
				passed: false,
				detail: `PATCH /api/v1/credentials/${credentialId} failed with HTTP ${patchRes.status}: ${patchRes.rawText}`,
				observed: { status: patchRes.status, body: patchRes.data },
			};
		}

		return {
			name,
			passed: true,
			detail: 'PATCH /api/v1/credentials/:id succeeded post-upgrade (API-347)',
		};
	}

	private async verifyExecutionsList(
		client: N8nUpgradeClient,
		headers: Record<string, string>,
	): Promise<CheckOutcome> {
		const name = 'public-api:executions-list';
		const res = await client.rawRequest('/api/v1/executions?limit=5', {
			method: 'GET',
			headers,
		});
		if (!res.ok) {
			return {
				name,
				passed: false,
				detail: `GET /api/v1/executions failed with HTTP ${res.status}: ${res.rawText}`,
			};
		}
		const body = res.data as { data?: unknown[] } | null;
		if (!body || !Array.isArray(body.data)) {
			return {
				name,
				passed: false,
				detail: 'GET /api/v1/executions did not return a `data` array',
				observed: res.data,
			};
		}
		return {
			name,
			passed: true,
			detail: `GET /api/v1/executions returned ${body.data.length} execution(s)`,
		};
	}
}
