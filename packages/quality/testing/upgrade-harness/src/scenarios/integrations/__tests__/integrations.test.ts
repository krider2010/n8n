import { describe, expect, it } from 'vitest';

import type {
	CredentialRecord,
	ExecutionSummary,
	N8nUpgradeClient,
	WorkflowDefinition,
	WorkflowRecord,
} from '../../../client/types';
import {
	ALL_INTEGRATIONS,
	extractIntegrationServices,
	ExternalServicesUpgradeSuite,
	type IntegrationServiceHandles,
	LITELLM_EXPECTED_MOCK_REPLY,
	requiredContainerServices,
	resolveEnabledIntegrations,
} from '../index';

function createFakeIntegrationHarness(
	options: {
		breakKafkaPostUpgrade?: boolean;
		breakOidcPostUpgrade?: boolean;
		breakLiteLlmPostUpgrade?: boolean;
	} = {},
) {
	let phase: 'baseline' | 'post-upgrade' = 'baseline';
	let seq = 0;
	const workflows = new Map<string, WorkflowRecord>();
	const webhookToWf = new Map<string, WorkflowRecord>();
	const executions: ExecutionSummary[] = [];
	const inbox: Array<{ to: string; subject: string; text: string }> = [];
	const s3Objects = new Map<string, string>();
	const secrets = new Map<string, string>();
	let oidcConfig: Record<string, unknown> | null = null;
	let kafkaWfId: string | null = null;

	const services: IntegrationServiceHandles = {
		mailpit: {
			smtpHost: 'mailpit',
			smtpPort: 1025,
			async waitForMessage(q) {
				const found = inbox.find(
					(m) => (!q.to || m.to === q.to) && (!q.subject || m.subject.includes(q.subject)),
				);
				if (!found) throw new Error(`No Mailpit message matching ${JSON.stringify(q)}`);
				return { Subject: found.subject, Text: found.text };
			},
		},
		litellm: {
			baseUrl: 'http://litellm:4000/v1',
			apiKey: 'sk-n8n-test-gateway',
			model: 'mock-model',
			expectedReplyFragment: LITELLM_EXPECTED_MOCK_REPLY,
		},
		localstack: {
			internalEndpoint: 'http://localstack:4566',
			region: 'us-east-1',
			accessKeyId: 'test',
			secretAccessKey: 'test',
			async createUniqueBucket(prefix = 'n8n-upg') {
				return `${prefix}-bucket-1`;
			},
			async getObject(bucket, key) {
				const val = s3Objects.get(`${bucket}/${key}`);
				if (!val) throw new Error(`Missing S3 object ${bucket}/${key}`);
				return val;
			},
			async createSecret(name, value) {
				secrets.set(name, typeof value === 'string' ? value : JSON.stringify(value));
			},
			async getSecret(name) {
				const val = secrets.get(name);
				if (!val) throw new Error(`Missing secret ${name}`);
				return val;
			},
		},
		kafka: {
			internalBroker: 'kafka:9092',
			async createTopic() {},
			async waitForConsumerGroup() {},
			async publish(_topic, message) {
				if (phase === 'post-upgrade' && options.breakKafkaPostUpgrade) return;
				if (kafkaWfId) {
					executions.push({
						id: `exec-${++seq}`,
						workflowId: kafkaWfId,
						finished: true,
						mode: 'trigger',
						status: 'success',
					});
					void message;
				}
			},
		},
		keycloak: {
			internalDiscoveryUrl:
				'https://keycloak:8443/realms/n8n-test/.well-known/openid-configuration',
			clientId: 'n8n-test-client',
			clientSecret: 'n8n-test-secret',
		},
	};

	const client: N8nUpgradeClient = {
		baseUrl: 'http://127.0.0.1:5678',
		cookieHeader: 'n8n-auth=fake',
		async setupOwner() {},
		async login() {
			return 'n8n-auth=fake';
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
		async createCredential(cred: {
			name: string;
			type: string;
			data: Record<string, unknown>;
			projectId?: string;
		}): Promise<CredentialRecord> {
			return { id: `cred-${++seq}`, name: cred.name, type: cred.type };
		},
		async createWorkflow(wf: WorkflowDefinition): Promise<WorkflowRecord> {
			const record: WorkflowRecord = { ...wf, id: `wf-${++seq}`, active: false };
			workflows.set(record.id, record);
			for (const node of wf.nodes) {
				if (node.type === 'n8n-nodes-base.webhook') {
					const path = String((node.parameters as { path?: string })?.path ?? '');
					if (path) webhookToWf.set(path, record);
				}
				if (node.type === 'n8n-nodes-base.kafkaTrigger') {
					kafkaWfId = record.id;
				}
			}
			return record;
		},
		async updateWorkflow() {
			throw new Error('unused');
		},
		async getWorkflow(id) {
			return workflows.get(id)!;
		},
		async activateWorkflow(id) {
			const wf = workflows.get(id)!;
			wf.active = true;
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
		async listExecutions(workflowId) {
			return executions.filter((e) => !workflowId || e.workflowId === workflowId);
		},
		async getExecution() {
			throw new Error('unused');
		},
		async callWebhook(path, init) {
			const wf = webhookToWf.get(path);
			const body = (init?.body ?? {}) as Record<string, string>;
			if (!wf) return { status: 404, headers: {}, body: null, rawText: '' };

			if (wf.name.includes('int-mailpit-email-send')) {
				const sendNode = wf.nodes.find((n) => n.type === 'n8n-nodes-base.emailSend');
				const to = String((sendNode?.parameters as { toEmail?: string })?.toEmail ?? '');
				inbox.push({ to, subject: body.subject ?? '', text: body.text ?? '' });
				return { status: 200, headers: {}, body: { accepted: [to] }, rawText: '{"accepted":true}' };
			}
			if (wf.name.includes('int-litellm-langchain-chat')) {
				if (phase === 'post-upgrade' && options.breakLiteLlmPostUpgrade) {
					return {
						status: 500,
						headers: {},
						body: { error: 'LLM node broke' },
						rawText: 'LLM node broke',
					};
				}
				return {
					status: 200,
					headers: {},
					body: { text: LITELLM_EXPECTED_MOCK_REPLY },
					rawText: LITELLM_EXPECTED_MOCK_REPLY,
				};
			}
			if (wf.name.includes('int-localstack-s3-roundtrip')) {
				const putNode = wf.nodes.find((n) => n.name === 'S3 Upload');
				const bucket = String((putNode?.parameters as { bucketName?: string })?.bucketName ?? '');
				const json = JSON.stringify({ objectKey: body.objectKey, marker: body.marker });
				s3Objects.set(`${bucket}/${body.objectKey}`, json);
				return {
					status: 200,
					headers: {},
					body: { s3Payload: { objectKey: body.objectKey, marker: body.marker } },
					rawText: json,
				};
			}
			return { status: 200, headers: {}, body: {}, rawText: '{}' };
		},
		async createProject(name) {
			return { id: `proj-${++seq}`, name };
		},
		async inviteUsers(invites) {
			if (oidcConfig?.loginEnabled === true) {
				throw new Error(
					'POST /rest/invitations failed (400): SSO is enabled, so users are managed by the Identity Provider and cannot be added through invites',
				);
			}
			for (const inv of invites) {
				inbox.push({ to: inv.email, subject: 'You were invited to n8n', text: 'invite link' });
			}
			return invites.map((inv) => ({
				id: `u-${++seq}`,
				email: inv.email,
				inviteAcceptUrl: 'http://fake/signup?inviterId=1&inviteeId=2',
			}));
		},
		async rawRequest<T = unknown>(path: string, init?: RequestInit & { json?: unknown }) {
			if (path === '/rest/sso/oidc/config' && init?.method === 'POST') {
				oidcConfig = { ...((init.json ?? init.body) as Record<string, unknown>) };
				return {
					status: 200,
					ok: true,
					data: { data: oidcConfig } as T,
					rawText: JSON.stringify(oidcConfig),
					headers: {},
				};
			}
			if (path === '/rest/sso/oidc/config' && init?.method === 'GET') {
				const out =
					phase === 'post-upgrade' && options.breakOidcPostUpgrade
						? { loginEnabled: false }
						: oidcConfig;
				return {
					status: 200,
					ok: true,
					data: { data: out } as T,
					rawText: JSON.stringify(out),
					headers: {},
				};
			}
			if (path === '/rest/sso/oidc/config/test' && init?.method === 'POST') {
				return {
					status: 200,
					ok: true,
					data: { ok: true } as T,
					rawText: '{"ok":true}',
					headers: {},
				};
			}
			return { status: 404, ok: false, data: {} as T, rawText: '', headers: {} };
		},
	};

	return {
		client,
		services,
		enterPostUpgrade() {
			phase = 'post-upgrade';
		},
	};
}

describe('Nightly External-Service & Enterprise Integration Oracles', () => {
	it('parses UPGRADE_INTEGRATIONS and maps to n8n-containers service names', () => {
		expect(resolveEnabledIntegrations(undefined, {})).toEqual([...ALL_INTEGRATIONS]);
		expect(
			resolveEnabledIntegrations(undefined, {
				UPGRADE_INTEGRATIONS: 'mailpit, kafka , unknown, keycloak',
			}),
		).toEqual(['mailpit', 'kafka', 'keycloak']);
		expect(
			requiredContainerServices(['mailpit', 'litellm', 'localstack', 'kafka', 'keycloak']),
		).toEqual(['mailpit', 'litellm', 'localstack', 'kafka', 'keycloak']);
	});

	it('passes all 7 integration oracles across Mailpit, LiteLLM, LocalStack, Kafka, and Keycloak', async () => {
		const fake = createFakeIntegrationHarness();
		const suite = new ExternalServicesUpgradeSuite({
			prefix: 'int-ok',
			services: fake.services,
			asyncTimeoutMs: 500,
		});

		const seed = await suite.seedBaseline(fake.client);
		expect(seed.mailpit?.baselineSupported).toBe(true);
		expect(seed.litellm?.baselineSupported).toBe(true);
		expect(seed.localstack?.baselineSupported).toBe(true);
		expect(seed.kafka?.baselineSupported).toBe(true);
		expect(seed.keycloak?.baselineSupported).toBe(true);

		fake.enterPostUpgrade();
		const outcomes = await suite.verifyPostUpgrade(fake.client, seed, 'candidate');
		expect(outcomes).toHaveLength(7);
		expect(outcomes.every((o) => o.passed)).toBe(true);
	});

	it('detects Kafka trigger reconnect failure, OIDC config loss, and LangChain/LiteLLM breakage after upgrade', async () => {
		const fake = createFakeIntegrationHarness({
			breakKafkaPostUpgrade: true,
			breakOidcPostUpgrade: true,
			breakLiteLlmPostUpgrade: true,
		});
		const suite = new ExternalServicesUpgradeSuite({
			prefix: 'int-reg',
			services: fake.services,
			asyncTimeoutMs: 400,
		});

		const seed = await suite.seedBaseline(fake.client);
		fake.enterPostUpgrade();
		const outcomes = await suite.verifyPostUpgrade(fake.client, seed, 'candidate');
		const byName = new Map(outcomes.map((o) => [o.name, o]));

		expect(byName.get('integration:mailpit-smtp-send')?.passed).toBe(true);
		expect(byName.get('integration:mailpit-iam-invite')?.passed).toBe(true);
		expect(byName.get('integration:localstack-s3-roundtrip')?.passed).toBe(true);
		expect(byName.get('integration:localstack-secrets')?.passed).toBe(true);
		expect(byName.get('integration:litellm-langchain-chat')?.passed).toBe(false);
		expect(byName.get('integration:kafka-trigger-liveness')?.passed).toBe(false);
		expect(byName.get('integration:keycloak-oidc-continuity')?.passed).toBe(false);
	});

	it('does not trigger lazy service proxy getters for unstarted services in extractIntegrationServices', () => {
		const servicesProxy = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === 'kafka') {
						return {
							createTopic: async () => {},
							waitForConsumerGroup: async () => {},
							publish: async () => {},
						};
					}
					throw new Error(`${String(prop)} service not found in context`);
				},
			},
		);
		const handles = extractIntegrationServices({
			baseUrl: 'http://127.0.0.1:5678',
			postgres: { host: 'localhost', port: 5432, database: 'n8n', user: 'n8n', password: 'n8n' },
			services: servicesProxy as never,
			serviceResults: { kafka: { meta: { internalBroker: 'kafka:9092' } } } as never,
		});
		expect(handles.kafka?.internalBroker).toBe('kafka:9092');
		expect(handles.mailpit).toBeUndefined();
		expect(handles.localstack).toBeUndefined();
		expect(handles.keycloak).toBeUndefined();
	});
});
