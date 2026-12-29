import { describe, expect, it } from 'vitest';

import type { N8nUpgradeClient } from '../../../client/types';
import { PublicApiUpgradeSuite } from '../oracles';

type StubRawResponse<T = unknown> = {
	status: number;
	ok: boolean;
	data: T;
	rawText: string;
	headers: Record<string, string>;
};

function makeStubClient(
	rawHandler: (path: string, init?: RequestInit & { json?: unknown }) => Partial<StubRawResponse>,
): N8nUpgradeClient {
	const client: N8nUpgradeClient = {
		baseUrl: 'http://n8n.test',
		cookieHeader: 'n8n-auth=stub',
		setupOwner: async () => {},
		login: async () => 'n8n-auth=stub',
		withSession: () => client,
		getHealth: async () => ({ ok: true, status: 200 }),
		getSettings: async () => ({}),
		createWorkflow: async (def) => ({
			id: 'wf-pub-1',
			name: def.name,
			active: false,
			versionId: 'v1',
			nodes: def.nodes,
			connections: def.connections,
			settings: def.settings,
		}),
		getWorkflow: async () => {
			throw new Error('unused');
		},
		updateWorkflow: async () => {
			throw new Error('unused');
		},
		activateWorkflow: async () => {
			throw new Error('unused');
		},
		deactivateWorkflow: async () => {
			throw new Error('unused');
		},
		runWorkflowManually: async () => ({ status: 200, body: {} }),
		callWebhook: async () => {
			throw new Error('unused');
		},
		listExecutions: async () => [],
		getExecution: async () => {
			throw new Error('unused');
		},
		createCredential: async (def) => ({ id: 'cred-pub-1', name: def.name, type: def.type }),
		createProject: async (name) => ({ id: 'proj-1', name }),
		inviteUsers: async () => [],
		rawRequest: async <T = unknown>(
			path: string,
			init?: RequestInit & { json?: unknown },
		): Promise<StubRawResponse<T>> => {
			const res = rawHandler(path, init);
			const status = res.status ?? 200;
			return {
				status,
				ok: status >= 200 && status < 300,
				data: (res.data ?? {}) as T,
				rawText: res.rawText ?? JSON.stringify(res.data ?? {}),
				headers: res.headers ?? {},
			};
		},
	};
	return client;
}

describe('PublicApiUpgradeSuite (API-347 & LIGO-701)', () => {
	it('passes all 4 Public API checks when endpoints preserve round-trip and PATCH contracts', async () => {
		const client = makeStubClient((path, init) => {
			if (path === '/rest/api-keys' && init?.method === 'POST') {
				return { status: 200, data: { data: { id: 'key-1', rawApiKey: 'n8n_api_secret_123' } } };
			}
			if (path.startsWith('/api/v1/workflows?')) {
				return { status: 200, data: { data: [{ id: 'wf-pub-1' }] } };
			}
			if (path === '/api/v1/workflows/wf-pub-1' && init?.method === 'GET') {
				return {
					status: 200,
					data: {
						id: 'wf-pub-1',
						name: 'pub: roundtrip',
						nodes: [],
						connections: {},
						settings: { executionOrder: 'v1', binaryMode: 'separate', timeSavedMode: 'fixed' },
					},
				};
			}
			if (path === '/api/v1/workflows/wf-pub-1' && init?.method === 'PUT') {
				return { status: 200, data: { id: 'wf-pub-1' } };
			}
			if (path === '/api/v1/credentials/cred-pub-1' && init?.method === 'PATCH') {
				return { status: 200, data: { id: 'cred-pub-1' } };
			}
			if (path.startsWith('/api/v1/executions')) {
				return { status: 200, data: { data: [{ id: '1' }] } };
			}
			return { status: 404, data: {} };
		});

		const suite = new PublicApiUpgradeSuite('pub-test');
		const seed = await suite.seedBaseline(client);
		expect(seed.supported).toBe(true);

		const outcomes = await suite.verifyPostUpgrade(client, seed);
		expect(outcomes).toHaveLength(4);
		expect(outcomes.every((o) => o.passed)).toBe(true);
	});

	it('detects LIGO-701 HTTP 400 on PUT workflow round-trip and API-347 HTTP 405 on PATCH credential', async () => {
		const client = makeStubClient((path, init) => {
			if (path === '/rest/api-keys' && init?.method === 'POST') {
				return { status: 200, data: { data: { id: 'key-1', rawApiKey: 'n8n_api_secret_123' } } };
			}
			if (path.startsWith('/api/v1/workflows?')) {
				return { status: 200, data: { data: [] } };
			}
			if (path === '/api/v1/workflows/wf-pub-1' && init?.method === 'GET') {
				return {
					status: 200,
					data: {
						id: 'wf-pub-1',
						name: 'pub: roundtrip',
						nodes: [],
						connections: {},
						settings: { binaryMode: 'separate', timeSavedMode: 'fixed' },
					},
				};
			}
			if (path === '/api/v1/workflows/wf-pub-1' && init?.method === 'PUT') {
				return {
					status: 400,
					data: { message: 'request/body/settings must NOT have additional properties' },
				};
			}
			if (path === '/api/v1/credentials/cred-pub-1' && init?.method === 'PATCH') {
				return { status: 405, data: { message: 'PATCH method not allowed' } };
			}
			if (path.startsWith('/api/v1/executions')) {
				return { status: 200, data: { data: [] } };
			}
			return { status: 404, data: {} };
		});

		const suite = new PublicApiUpgradeSuite('pub-reg');
		const seed = await suite.seedBaseline(client);
		const outcomes = await suite.verifyPostUpgrade(client, seed);

		const byName = new Map(outcomes.map((o) => [o.name, o]));
		expect(byName.get('public-api:key-auth-continuity')?.passed).toBe(true);
		expect(byName.get('public-api:workflow-settings-roundtrip')?.passed).toBe(false);
		expect(byName.get('public-api:workflow-settings-roundtrip')?.detail).toContain('LIGO-701');
		expect(byName.get('public-api:credential-patch')?.passed).toBe(false);
		expect(byName.get('public-api:credential-patch')?.detail).toContain('API-347');
	});
});
