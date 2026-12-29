import { afterEach, describe, expect, it } from 'vitest';

import type {
	CredentialRecord,
	N8nUpgradeClient,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../../client/types';
import { UpgradeMockHttpServer } from '../../../helpers/mock-http-server';
import {
	buildHttpBasicAuthWorkflow,
	buildHttpHeaderAuthWorkflow,
	buildHttpQueryAuthWorkflow,
	buildPostgresCredentialWorkflow,
	CredentialUpgradeSuite,
} from '../index';

interface StoredCredential {
	record: CredentialRecord;
	data: Record<string, unknown>;
}

function createCredentialSimClient(
	options: {
		corruptHeaderSecret?: boolean;
		failPostgres?: boolean;
	} = {},
): N8nUpgradeClient {
	let seq = 1;
	const creds = new Map<string, StoredCredential>();
	const workflows = new Map<string, WorkflowRecord>();
	const webhookRoutes = new Map<string, WorkflowRecord>();

	const client: N8nUpgradeClient = {
		baseUrl: 'http://localhost:5678',
		cookieHeader: 'n8n-auth=test',
		async setupOwner() {},
		async login() {
			return 'n8n-auth=test';
		},
		withSession() {
			return client;
		},
		async getHealth() {
			return { ok: true, status: 200 };
		},
		async getSettings() {
			return {};
		},
		async createCredential(payload) {
			const record: CredentialRecord = {
				id: `cred-${seq++}`,
				name: payload.name,
				type: payload.type,
			};
			creds.set(record.id, { record, data: payload.data });
			return record;
		},
		async createWorkflow(wf: WorkflowDefinition) {
			const record: WorkflowRecord = {
				...wf,
				id: `wf-${seq++}`,
				active: false,
				versionId: `ver-${seq}`,
			};
			workflows.set(record.id, record);
			return record;
		},
		async updateWorkflow(id, patch) {
			const existing = workflows.get(id)!;
			const updated = { ...existing, ...patch };
			workflows.set(id, updated);
			return updated;
		},
		async getWorkflow(id) {
			return workflows.get(id)!;
		},
		async activateWorkflow(id) {
			const wf = workflows.get(id)!;
			wf.active = true;
			const whNode = wf.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
			const path = (whNode?.parameters as Record<string, unknown> | undefined)?.path;
			if (typeof path === 'string') {
				webhookRoutes.set(path, wf);
			}
			return wf;
		},
		async deactivateWorkflow(id) {
			const wf = workflows.get(id)!;
			wf.active = false;
			return wf;
		},
		async runWorkflowManually() {
			return { status: 200, body: {} };
		},
		async listExecutions() {
			return [];
		},
		async getExecution(id) {
			return { id, workflowId: '', finished: true, mode: 'webhook', status: 'success' };
		},
		async callWebhook(path) {
			const wf = webhookRoutes.get(path);
			if (!wf) {
				return { status: 404, headers: {}, body: { message: 'not found' }, rawText: 'not found' };
			}
			const actionNode = wf.nodes[1];
			if (actionNode.type === 'n8n-nodes-base.httpRequest') {
				const params = actionNode.parameters as Record<string, unknown>;
				const authType = String(params.genericAuthType);
				const credRef = (actionNode.credentials as Record<string, { id: string }>)[authType];
				const stored = creds.get(credRef.id)!;
				const url = new URL(String(params.url));
				const headers: Record<string, string> = {};

				if (authType === 'httpHeaderAuth') {
					const val = options.corruptHeaderSecret ? 'corrupted-secret' : String(stored.data.value);
					headers[String(stored.data.name)] = val;
				} else if (authType === 'httpBasicAuth') {
					const token = Buffer.from(
						`${String(stored.data.user)}:${String(stored.data.password)}`,
					).toString('base64');
					headers.Authorization = `Basic ${token}`;
				} else if (authType === 'httpQueryAuth') {
					url.searchParams.set(String(stored.data.name), String(stored.data.value));
				}

				const resp = await fetch(url.toString(), { method: 'GET', headers });
				const rawText = await resp.text();
				return {
					status: resp.status,
					headers: {},
					body: JSON.parse(rawText),
					rawText,
				};
			}

			if (actionNode.type === 'n8n-nodes-base.postgres') {
				if (options.failPostgres) {
					return {
						status: 500,
						headers: {},
						body: { error: 'auth failed' },
						rawText: 'auth failed',
					};
				}
				const query = String((actionNode.parameters as Record<string, unknown>).query);
				const match = query.match(/'([^']+)'::text AS marker/);
				const body = { ok: 1, marker: match?.[1] ?? '' };
				return { status: 200, headers: {}, body, rawText: JSON.stringify(body) };
			}

			return { status: 500, headers: {}, body: {}, rawText: '' };
		},
		async createProject(name) {
			return { id: `proj-${seq++}`, name };
		},
		async inviteUsers() {
			return [];
		},
		async rawRequest() {
			return { status: 200, ok: true, data: {} as never, rawText: '{}', headers: {} };
		},
	};

	return client;
}

describe('UpgradeMockHttpServer & CredentialUpgradeSuite', () => {
	const servers: UpgradeMockHttpServer[] = [];

	afterEach(async () => {
		while (servers.length > 0) {
			await servers.pop()?.stop();
		}
	});

	it('serves /auth/header, /auth/basic, /auth/query, and /echo accurately', async () => {
		const server = new UpgradeMockHttpServer();
		servers.push(server);
		const { hostBaseUrl } = await server.start();

		const unauth = await fetch(`${hostBaseUrl}/auth/header`);
		expect(unauth.status).toBe(401);

		const hdr = await fetch(`${hostBaseUrl}/auth/header`, {
			headers: { 'X-Upgrade-Secret': 'alpha-123' },
		});
		expect(hdr.status).toBe(200);
		expect(await hdr.json()).toMatchObject({ ok: true, authKind: 'header', received: 'alpha-123' });

		const basic = await fetch(`${hostBaseUrl}/auth/basic`, {
			headers: { Authorization: `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}` },
		});
		expect(basic.status).toBe(200);
		expect(await basic.json()).toMatchObject({
			ok: true,
			authKind: 'basic',
			username: 'alice',
			password: 's3cr3t',
		});

		const qry = await fetch(`${hostBaseUrl}/auth/query?api_key=tok-99`);
		expect(qry.status).toBe(200);
		expect(await qry.json()).toMatchObject({ ok: true, authKind: 'query', received: 'tok-99' });

		const echo = await fetch(`${hostBaseUrl}/echo?ping=1`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ hello: 'world' }),
		});
		expect(echo.status).toBe(200);
		expect(await echo.json()).toMatchObject({
			ok: true,
			method: 'POST',
			query: { ping: '1' },
			body: { hello: 'world' },
		});

		expect(server.getRecordedRequests().length).toBe(5);
		server.clearRecordedRequests();
		expect(server.getRecordedRequests().length).toBe(0);
	});

	it('builds valid httpRequest and postgres credential workflows', () => {
		const cred: CredentialRecord = { id: 'c1', name: 'my-cred', type: 'httpHeaderAuth' };
		const hWf = buildHttpHeaderAuthWorkflow('p', 'wh-h', 'http://mock:8080', cred);
		expect(hWf.nodes[1]).toMatchObject({
			type: 'n8n-nodes-base.httpRequest',
			typeVersion: 4.2,
			parameters: { genericAuthType: 'httpHeaderAuth', url: 'http://mock:8080/auth/header' },
			credentials: { httpHeaderAuth: { id: 'c1', name: 'my-cred' } },
		});

		const bWf = buildHttpBasicAuthWorkflow('p', 'wh-b', 'http://mock:8080/', cred);
		expect(bWf.nodes[1].parameters).toMatchObject({
			genericAuthType: 'httpBasicAuth',
			url: 'http://mock:8080/auth/basic',
		});

		const qWf = buildHttpQueryAuthWorkflow('p', 'wh-q', 'http://mock:8080', cred);
		expect(qWf.nodes[1].parameters).toMatchObject({
			genericAuthType: 'httpQueryAuth',
			url: 'http://mock:8080/auth/query',
		});

		const pgWf = buildPostgresCredentialWorkflow('p', 'wh-pg', cred, 'm_1');
		expect(pgWf.nodes[1]).toMatchObject({
			type: 'n8n-nodes-base.postgres',
			typeVersion: 2.5,
			parameters: { operation: 'executeQuery' },
			credentials: { postgres: { id: 'c1', name: 'my-cred' } },
		});
	});

	it('seeds and verifies all 4 credential oracles end-to-end against localhost mock server', async () => {
		const server = new UpgradeMockHttpServer();
		servers.push(server);
		const { hostBaseUrl } = await server.start();

		const client = createCredentialSimClient();
		const suite = new CredentialUpgradeSuite('cred-pass');
		const seed = await suite.seedBaseline(client, {
			mockBaseUrl: hostBaseUrl,
			postgres: {
				host: 'postgres',
				port: 5432,
				database: 'n8n',
				user: 'n8n',
				password: 'n8n',
			},
		});

		const outcomes = await suite.verifyPostUpgrade(client, seed);
		expect(outcomes).toHaveLength(4);
		expect(outcomes.every((o) => o.passed)).toBe(true);
	});

	it('flags credential decryption corruption and Postgres auth failures cleanly', async () => {
		const server = new UpgradeMockHttpServer();
		servers.push(server);
		const { hostBaseUrl } = await server.start();

		const baselineClient = createCredentialSimClient();
		const suite = new CredentialUpgradeSuite('cred-fail');
		const seed = await suite.seedBaseline(baselineClient, {
			mockBaseUrl: hostBaseUrl,
			postgres: {
				host: 'postgres',
				port: 5432,
				database: 'n8n',
				user: 'n8n',
				password: 'n8n',
			},
		});

		// Simulate post-upgrade client where header secret decrypts wrong and Postgres fails
		const brokenClient: N8nUpgradeClient = {
			...baselineClient,
			async callWebhook(path) {
				if (path === seed.headerAuth.webhookPath) {
					return {
						status: 200,
						headers: {},
						body: { ok: true, authKind: 'header', received: 'garbled-after-upgrade' },
						rawText: '{"ok":true}',
					};
				}
				if (path === seed.postgres?.webhookPath) {
					return {
						status: 500,
						headers: {},
						body: { error: 'password auth failed' },
						rawText: 'error',
					};
				}
				return await baselineClient.callWebhook(path);
			},
		};

		const outcomes = await suite.verifyPostUpgrade(brokenClient, seed);
		const byName = new Map(outcomes.map((o) => [o.name, o]));
		expect(byName.get('credentials:http-header-auth')?.passed).toBe(false);
		expect(byName.get('credentials:http-basic-auth')?.passed).toBe(true);
		expect(byName.get('credentials:http-query-auth')?.passed).toBe(true);
		expect(byName.get('credentials:postgres-query')?.passed).toBe(false);
	});
});
