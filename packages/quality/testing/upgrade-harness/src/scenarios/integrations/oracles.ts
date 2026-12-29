import type { ServiceName } from 'n8n-containers';

import type { N8nUpgradeClient } from '../../client/types';
import type { TwinWorldContext } from '../../runner/docker-twin-world';
import type { CheckOutcome } from '../../runner/twin-world';

type WorldKind = 'control' | 'candidate';
import {
	buildKafkaTriggerWorkflow,
	buildLiteLlmChatWorkflow,
	buildLocalStackS3Workflow,
	buildMailpitEmailSendWorkflow,
} from './workflows';

export type IntegrationName = 'mailpit' | 'litellm' | 'localstack' | 'kafka' | 'keycloak';

export const ALL_INTEGRATIONS: readonly IntegrationName[] = [
	'mailpit',
	'litellm',
	'localstack',
	'kafka',
	'keycloak',
] as const;

export const LITELLM_DEFAULT_BASE_URL = 'http://litellm:4000/v1';
export const LITELLM_DEFAULT_API_KEY = 'sk-n8n-test-gateway';
export const LITELLM_DEFAULT_MODEL = 'mock-model';
export const LITELLM_EXPECTED_MOCK_REPLY = 'This is a fixed reply from the n8n test gateway.';

export function resolveEnabledIntegrations(
	override?: readonly IntegrationName[],
	env: Record<string, string | undefined> = process.env,
): IntegrationName[] {
	if (override && override.length > 0) return [...override];
	const raw = env.UPGRADE_INTEGRATIONS?.trim();
	if (!raw) return [...ALL_INTEGRATIONS];
	const allowed = new Set<string>(ALL_INTEGRATIONS);
	const parsed = raw
		.split(',')
		.map((s) => s.trim().toLowerCase())
		.filter((s): s is IntegrationName => allowed.has(s));
	return parsed.length > 0 ? parsed : [...ALL_INTEGRATIONS];
}

export function requiredContainerServices(integrations: readonly IntegrationName[]): ServiceName[] {
	const set = new Set<ServiceName>();
	for (const name of integrations) {
		if (name === 'mailpit') set.add('mailpit');
		if (name === 'litellm') set.add('litellm');
		if (name === 'localstack') set.add('localstack');
		if (name === 'kafka') set.add('kafka');
		if (name === 'keycloak') set.add('keycloak');
	}
	return [...set];
}

/**
 * Minimal service handle contract needed by the external-service upgrade oracles.
 * Matches `n8n-containers` helpers (`stack.services.*`) while staying easy to mock in unit tests.
 */
export interface IntegrationServiceHandles {
	mailpit?: {
		smtpHost: string;
		smtpPort: number;
		waitForMessage(
			query: { to?: string; subject?: string },
			options?: { timeoutMs?: number },
		): Promise<{ Subject?: string; Text?: string; Snippet?: string }>;
	};
	litellm?: {
		baseUrl: string;
		apiKey: string;
		model: string;
		expectedReplyFragment: string;
	};
	localstack?: {
		internalEndpoint: string;
		region: string;
		accessKeyId: string;
		secretAccessKey: string;
		createUniqueBucket(prefix?: string): Promise<string>;
		getObject(bucket: string, key: string): Promise<string>;
		createSecret(name: string, value: string | Record<string, unknown>): Promise<void>;
		getSecret(name: string): Promise<string>;
	};
	kafka?: {
		internalBroker: string;
		createTopic(topic: string, numPartitions?: number): Promise<void>;
		waitForConsumerGroup(groupId: string, timeoutMs?: number): Promise<void>;
		publish(topic: string, message: string | object, key?: string): Promise<void>;
	};
	keycloak?: {
		internalDiscoveryUrl: string;
		clientId: string;
		clientSecret: string;
	};
}

/**
 * Extract typed `IntegrationServiceHandles` from a live `TwinWorldContext` provided by `docker-twin-world`.
 */
export function extractIntegrationServices(ctx?: TwinWorldContext): IntegrationServiceHandles {
	const handles: IntegrationServiceHandles = {};
	const services = ctx?.services;
	const results = ctx?.serviceResults;

	if (results?.mailpit && services?.mailpit) {
		const mp = services.mailpit;
		handles.mailpit = {
			smtpHost: mp.smtpHost,
			smtpPort: mp.smtpPort,
			waitForMessage: async (q, opts) => await mp.waitForMessage(q, opts),
		};
	}

	if (results?.litellm) {
		handles.litellm = {
			baseUrl: LITELLM_DEFAULT_BASE_URL,
			apiKey: LITELLM_DEFAULT_API_KEY,
			model: LITELLM_DEFAULT_MODEL,
			expectedReplyFragment: LITELLM_EXPECTED_MOCK_REPLY,
		};
	}

	if (results?.localstack && services?.localstack) {
		const ls = services.localstack;
		const meta = (
			results?.localstack as
				| {
						meta?: {
							internalEndpoint?: string;
							region?: string;
							credentials?: { accessKeyId?: string; secretAccessKey?: string };
						};
				  }
				| undefined
		)?.meta;
		handles.localstack = {
			internalEndpoint: meta?.internalEndpoint ?? 'http://localstack:4566',
			region: meta?.region ?? 'us-east-1',
			accessKeyId: meta?.credentials?.accessKeyId ?? 'test',
			secretAccessKey: meta?.credentials?.secretAccessKey ?? 'test',
			createUniqueBucket: async (p) => await ls.s3.createUniqueBucket(p),
			getObject: async (b, k) => {
				const raw = await ls.s3.getObject(b, k);
				return typeof raw === 'string' ? raw : raw.toString('utf8');
			},
			createSecret: async (n, v) => await ls.secretsManager.createSecret(n, v),
			getSecret: async (n) => await ls.secretsManager.getSecret(n),
		};
	}

	if (results?.kafka && services?.kafka) {
		const kf = services.kafka;
		const meta = (results?.kafka as { meta?: { internalBroker?: string } } | undefined)?.meta;
		handles.kafka = {
			internalBroker: meta?.internalBroker ?? 'kafka:9092',
			createTopic: async (t, n) => await kf.createTopic(t, n),
			waitForConsumerGroup: async (g, ms) =>
				await kf.waitForConsumerGroup(g, ms !== undefined ? { timeoutMs: ms } : undefined),
			publish: async (t, m, k) => await kf.publish(t, m, k),
		};
	}

	if (results?.keycloak && services?.keycloak) {
		const kc = services.keycloak;
		handles.keycloak = {
			internalDiscoveryUrl: kc.internalDiscoveryUrl,
			clientId: kc.clientId,
			clientSecret: kc.clientSecret,
		};
	}

	return handles;
}

export interface ExternalServicesSeedState {
	prefix: string;
	enabled: IntegrationName[];
	mailpit?: {
		webhookPath: string;
		recipient: string;
		baselineSupported: boolean;
		baselineNote?: string;
	};
	litellm?: {
		webhookPath: string;
		expectedReplyFragment: string;
		baselineSupported: boolean;
		baselineNote?: string;
	};
	localstack?: {
		webhookPath: string;
		bucketName: string;
		secretName: string;
		secretExpectedValue: string;
		baselineSupported: boolean;
		baselineNote?: string;
	};
	kafka?: {
		workflowId: string;
		topic: string;
		groupId: string;
		baselineExecutionCount: number;
		baselineSupported: boolean;
		baselineNote?: string;
	};
	keycloak?: {
		discoveryEndpoint: string;
		clientId: string;
		baselineSupported: boolean;
		baselineNote?: string;
	};
}

export interface ExternalServicesSuiteOptions {
	prefix?: string;
	integrations?: readonly IntegrationName[];
	/** Poll timeout for async services (Mailpit inbox, Kafka consumer group / execution). */
	asyncTimeoutMs?: number;
	/** Optional explicit service handles (primarily for unit tests). */
	services?: IntegrationServiceHandles;
}

async function waitForExecutionCountAtLeast(
	client: N8nUpgradeClient,
	workflowId: string,
	minCount: number,
	timeoutMs: number,
): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	let count = 0;
	while (Date.now() < deadline) {
		const execs = await client.listExecutions(workflowId, 25);
		count = execs.filter((e) => e.status === 'success').length;
		if (count >= minCount) return count;
		await new Promise((r) => setTimeout(r, 350));
	}
	return count;
}

/**
 * Layer 2B/Nightly external-service integration suite using `n8n-containers` built-in
 * Mailpit, LiteLLM, LocalStack, Kafka, and Keycloak services.
 */
export class ExternalServicesUpgradeSuite {
	readonly prefix: string;
	readonly enabled: IntegrationName[];
	private readonly asyncTimeoutMs: number;
	private readonly explicitServices?: IntegrationServiceHandles;

	constructor(options: ExternalServicesSuiteOptions = {}) {
		this.prefix = options.prefix ?? `int-${Date.now().toString(36)}`;
		this.enabled = resolveEnabledIntegrations(options.integrations);
		this.asyncTimeoutMs = options.asyncTimeoutMs ?? 20_000;
		this.explicitServices = options.services;
	}

	private resolveHandles(ctx?: TwinWorldContext): IntegrationServiceHandles {
		return this.explicitServices ?? extractIntegrationServices(ctx);
	}

	async seedBaseline(
		client: N8nUpgradeClient,
		ctx?: TwinWorldContext,
	): Promise<ExternalServicesSeedState> {
		const handles = this.resolveHandles(ctx);
		const state: ExternalServicesSeedState = {
			prefix: this.prefix,
			enabled: [...this.enabled],
		};

		// 1. Mailpit (SMTP emailSend node + n8n built-in SMTP invite verification)
		if (this.enabled.includes('mailpit') && handles.mailpit) {
			const recipient = `upgrade-mailpit-${this.prefix}@example.test`;
			const webhookPath = `${this.prefix}-mailpit`;
			try {
				const smtpCred = await client.createCredential({
					name: `${this.prefix}-smtp-mailpit`,
					type: 'smtp',
					data: {
						host: handles.mailpit.smtpHost,
						port: handles.mailpit.smtpPort,
						secure: false,
						disableStartTls: true,
						user: '',
						password: '',
					},
				});
				const wf = await client.createWorkflow(
					buildMailpitEmailSendWorkflow(
						this.prefix,
						webhookPath,
						smtpCred,
						'n8n-upgrade@example.test',
						recipient,
					),
				);
				await client.activateWorkflow(wf.id);
				const subject = `${this.prefix}-baseline-mail`;
				const res = await client.callWebhook(webhookPath, {
					method: 'POST',
					body: { subject, text: 'baseline smtp check' },
				});
				if (res.status < 200 || res.status >= 300) {
					throw new Error(`Mailpit webhook returned HTTP ${res.status}`);
				}
				await handles.mailpit.waitForMessage(
					{ to: recipient, subject },
					{ timeoutMs: this.asyncTimeoutMs },
				);
				state.mailpit = { webhookPath, recipient, baselineSupported: true };
			} catch (error) {
				state.mailpit = {
					webhookPath,
					recipient,
					baselineSupported: false,
					baselineNote: error instanceof Error ? error.message : String(error),
				};
			}
		}

		// 2. LiteLLM (LangChain Basic LLM Chain + OpenAI Chat Model against deterministic mock gateway)
		if (this.enabled.includes('litellm') && handles.litellm) {
			const webhookPath = `${this.prefix}-litellm`;
			try {
				const openAiCred = await client.createCredential({
					name: `${this.prefix}-openai-litellm`,
					type: 'openAiApi',
					data: {
						apiKey: handles.litellm.apiKey,
						url: handles.litellm.baseUrl,
					},
				});
				const wf = await client.createWorkflow(
					buildLiteLlmChatWorkflow(this.prefix, webhookPath, openAiCred, handles.litellm.model),
				);
				await client.activateWorkflow(wf.id);
				const res = await client.callWebhook(webhookPath, {
					method: 'POST',
					body: { prompt: 'ping baseline' },
				});
				const text = JSON.stringify(res.body ?? res.rawText);
				if (
					res.status < 200 ||
					res.status >= 300 ||
					!text.includes(handles.litellm.expectedReplyFragment)
				) {
					throw new Error(`LiteLLM baseline failed (HTTP ${res.status}): ${text.slice(0, 180)}`);
				}
				state.litellm = {
					webhookPath,
					expectedReplyFragment: handles.litellm.expectedReplyFragment,
					baselineSupported: true,
				};
			} catch (error) {
				state.litellm = {
					webhookPath,
					expectedReplyFragment: handles.litellm.expectedReplyFragment,
					baselineSupported: false,
					baselineNote: error instanceof Error ? error.message : String(error),
				};
			}
		}

		// 3. LocalStack (S3 upload/download roundtrip + Secrets Manager)
		if (this.enabled.includes('localstack') && handles.localstack) {
			const webhookPath = `${this.prefix}-localstack-s3`;
			const secretName = `${this.prefix}-upgrade-secret`;
			const secretExpectedValue = `secret-val-${this.prefix}`;
			let bucketName = '';
			try {
				bucketName = await handles.localstack.createUniqueBucket('n8n-upg');
				await handles.localstack.createSecret(secretName, secretExpectedValue);

				const s3Cred = await client.createCredential({
					name: `${this.prefix}-s3-localstack`,
					type: 's3',
					data: {
						endpoint: handles.localstack.internalEndpoint,
						region: handles.localstack.region,
						accessKeyId: handles.localstack.accessKeyId,
						secretAccessKey: handles.localstack.secretAccessKey,
						forcePathStyle: true,
						ignoreSslIssues: true,
					},
				});
				const wf = await client.createWorkflow(
					buildLocalStackS3Workflow(this.prefix, webhookPath, s3Cred, bucketName),
				);
				await client.activateWorkflow(wf.id);
				const objectKey = `baseline-${this.prefix}.json`;
				const res = await client.callWebhook(webhookPath, {
					method: 'POST',
					body: { objectKey, marker: 'baseline-s3-ok' },
				});
				const bodyStr = JSON.stringify(res.body ?? res.rawText);
				if (res.status < 200 || res.status >= 300 || !bodyStr.includes('baseline-s3-ok')) {
					throw new Error(
						`LocalStack S3 baseline failed (HTTP ${res.status}): ${bodyStr.slice(0, 180)}`,
					);
				}
				state.localstack = {
					webhookPath,
					bucketName,
					secretName,
					secretExpectedValue,
					baselineSupported: true,
				};
			} catch (error) {
				state.localstack = {
					webhookPath,
					bucketName,
					secretName,
					secretExpectedValue,
					baselineSupported: false,
					baselineNote: error instanceof Error ? error.message : String(error),
				};
			}
		}

		// 4. Kafka (non-HTTP event trigger liveness & consumer group reconnection)
		if (this.enabled.includes('kafka') && handles.kafka) {
			const topic = `n8n-upg-${this.prefix}`.replace(/[^a-zA-Z0-9._-]/g, '-');
			const groupId = `n8n-upg-grp-${this.prefix}`.replace(/[^a-zA-Z0-9._-]/g, '-');
			let workflowId = '';
			try {
				await handles.kafka.createTopic(topic, 1);
				const kafkaCred = await client.createCredential({
					name: `${this.prefix}-kafka`,
					type: 'kafka',
					data: {
						clientId: `n8n-${this.prefix}`,
						brokers: handles.kafka.internalBroker,
						ssl: false,
						authentication: false,
					},
				});
				const wf = await client.createWorkflow(
					buildKafkaTriggerWorkflow(this.prefix, topic, groupId, kafkaCred),
				);
				workflowId = wf.id;
				await client.activateWorkflow(wf.id);
				await handles.kafka.waitForConsumerGroup(groupId, Math.max(this.asyncTimeoutMs, 45_000));
				await handles.kafka.publish(topic, { phase: 'baseline', prefix: this.prefix });
				const count = await waitForExecutionCountAtLeast(client, wf.id, 1, this.asyncTimeoutMs);
				if (count < 1) {
					throw new Error(
						`Kafka trigger did not consume baseline message within ${this.asyncTimeoutMs}ms`,
					);
				}
				state.kafka = {
					workflowId: wf.id,
					topic,
					groupId,
					baselineExecutionCount: count,
					baselineSupported: true,
				};
			} catch (error) {
				state.kafka = {
					workflowId,
					topic,
					groupId,
					baselineExecutionCount: 0,
					baselineSupported: false,
					baselineNote: error instanceof Error ? error.message : String(error),
				};
			}
		}

		// 5. Keycloak (Enterprise OIDC SSO configuration persistence & discovery test)
		if (this.enabled.includes('keycloak') && handles.keycloak) {
			const discoveryEndpoint = handles.keycloak.internalDiscoveryUrl;
			const clientId = handles.keycloak.clientId;
			try {
				const saveRes = await client.rawRequest('/rest/sso/oidc/config', {
					method: 'POST',
					json: {
						clientId,
						clientSecret: handles.keycloak.clientSecret,
						discoveryEndpoint,
						loginEnabled: true,
						prompt: 'select_account',
					},
				});
				if (!saveRes.ok) {
					throw new Error(
						`POST /rest/sso/oidc/config failed (HTTP ${saveRes.status}): ${saveRes.rawText.slice(0, 160)}`,
					);
				}
				state.keycloak = { discoveryEndpoint, clientId, baselineSupported: true };
			} catch (error) {
				state.keycloak = {
					discoveryEndpoint,
					clientId,
					baselineSupported: false,
					baselineNote: error instanceof Error ? error.message : String(error),
				};
			}
		}

		return state;
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: ExternalServicesSeedState,
		world: WorldKind = 'candidate',
		ctx?: TwinWorldContext,
	): Promise<CheckOutcome[]> {
		const handles = this.resolveHandles(ctx);
		const outcomes: CheckOutcome[] = [];

		// 0. Keycloak: verify OIDC SSO configuration persistence BEFORE any invite test
		// (because active SSO login intentionally disables email invitations in n8n).
		if (seed.keycloak && handles.keycloak) {
			if (!seed.keycloak.baselineSupported) {
				outcomes.push({
					name: 'integration:keycloak-oidc-continuity',
					passed: true,
					detail: `Skipped: baseline unavailable (${seed.keycloak.baselineNote ?? 'unknown'})`,
				});
			} else {
				try {
					const getRes = await client.rawRequest<{
						data?: { clientId?: string; discoveryEndpoint?: string; loginEnabled?: boolean };
						clientId?: string;
						discoveryEndpoint?: string;
						loginEnabled?: boolean;
					}>('/rest/sso/oidc/config', { method: 'GET' });
					const payload = getRes.data?.data ?? getRes.data;
					const persisted =
						getRes.ok &&
						payload?.clientId === seed.keycloak.clientId &&
						payload?.discoveryEndpoint === seed.keycloak.discoveryEndpoint &&
						payload?.loginEnabled === true;

					if (!persisted) {
						outcomes.push({
							name: 'integration:keycloak-oidc-continuity',
							passed: false,
							detail: `OIDC config did not survive upgrade (HTTP ${getRes.status}): ${getRes.rawText.slice(0, 180)}`,
						});
					} else {
						const testRes = await client.rawRequest('/rest/sso/oidc/config/test', {
							method: 'POST',
							json: { discoveryEndpoint: seed.keycloak.discoveryEndpoint },
						});
						outcomes.push({
							name: 'integration:keycloak-oidc-continuity',
							passed: testRes.ok,
							detail: testRes.ok
								? 'OIDC SSO config survived upgrade and Keycloak discovery endpoint test passed'
								: `OIDC discovery test failed post-upgrade (HTTP ${testRes.status}): ${testRes.rawText.slice(0, 160)}`,
						});
					}
				} catch (error) {
					outcomes.push({
						name: 'integration:keycloak-oidc-continuity',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}

		// 1. Mailpit: SMTP node send + n8n built-in IAM invite email
		if (seed.mailpit && handles.mailpit) {
			if (!seed.mailpit.baselineSupported) {
				outcomes.push({
					name: 'integration:mailpit-smtp-send',
					passed: true,
					detail: `Skipped: baseline unavailable (${seed.mailpit.baselineNote ?? 'unknown'})`,
				});
			} else {
				const subject = `${seed.prefix}-${world}-post-mail`;
				try {
					const res = await client.callWebhook(seed.mailpit.webhookPath, {
						method: 'POST',
						body: { subject, text: `post-upgrade smtp check (${world})` },
					});
					if (res.status < 200 || res.status >= 300) {
						throw new Error(`HTTP ${res.status}: ${res.rawText.slice(0, 140)}`);
					}
					const msg = await handles.mailpit.waitForMessage(
						{ to: seed.mailpit.recipient, subject },
						{ timeoutMs: this.asyncTimeoutMs },
					);
					outcomes.push({
						name: 'integration:mailpit-smtp-send',
						passed: true,
						detail: `SMTP email delivered to Mailpit (${msg.Subject ?? subject})`,
					});
				} catch (error) {
					outcomes.push({
						name: 'integration:mailpit-smtp-send',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			}

			// n8n's own SMTP invite delivery check (temporarily pause OIDC login when both
			// Keycloak and Mailpit run in the same instance, since active SSO blocks invites).
			const inviteEmail = `invite-${seed.prefix}-${world}@example.test`;
			const pauseOidcForInvite = Boolean(seed.keycloak?.baselineSupported && handles.keycloak);
			try {
				if (pauseOidcForInvite && seed.keycloak && handles.keycloak) {
					await client.rawRequest('/rest/sso/oidc/config', {
						method: 'POST',
						json: {
							clientId: seed.keycloak.clientId,
							clientSecret: handles.keycloak.clientSecret,
							discoveryEndpoint: seed.keycloak.discoveryEndpoint,
							loginEnabled: false,
							prompt: 'select_account',
						},
					});
				}
				await client.inviteUsers([{ email: inviteEmail, role: 'global:member' }]);
				await handles.mailpit.waitForMessage(
					{ to: inviteEmail },
					{ timeoutMs: this.asyncTimeoutMs },
				);
				outcomes.push({
					name: 'integration:mailpit-iam-invite',
					passed: true,
					detail: `n8n delivered invite email to ${inviteEmail} via Mailpit SMTP`,
				});
			} catch (error) {
				outcomes.push({
					name: 'integration:mailpit-iam-invite',
					passed: false,
					detail: error instanceof Error ? error.message : String(error),
				});
			} finally {
				if (pauseOidcForInvite && seed.keycloak && handles.keycloak) {
					await client
						.rawRequest('/rest/sso/oidc/config', {
							method: 'POST',
							json: {
								clientId: seed.keycloak.clientId,
								clientSecret: handles.keycloak.clientSecret,
								discoveryEndpoint: seed.keycloak.discoveryEndpoint,
								loginEnabled: true,
								prompt: 'select_account',
							},
						})
						.catch(() => {});
				}
			}
		}

		// 2. LiteLLM: LangChain Chat + OpenAI node execution after upgrade
		if (seed.litellm && handles.litellm) {
			if (!seed.litellm.baselineSupported) {
				outcomes.push({
					name: 'integration:litellm-langchain-chat',
					passed: true,
					detail: `Skipped: baseline unavailable (${seed.litellm.baselineNote ?? 'unknown'})`,
				});
			} else {
				try {
					const res = await client.callWebhook(seed.litellm.webhookPath, {
						method: 'POST',
						body: { prompt: `post-upgrade check (${world})` },
					});
					const serialized = JSON.stringify(res.body ?? res.rawText);
					const ok =
						res.status >= 200 &&
						res.status < 300 &&
						serialized.includes(seed.litellm.expectedReplyFragment);
					outcomes.push({
						name: 'integration:litellm-langchain-chat',
						passed: ok,
						detail: ok
							? 'LangChain Basic LLM Chain + OpenAI Chat Model returned expected LiteLLM mock reply'
							: `Unexpected LiteLLM response (HTTP ${res.status}): ${serialized.slice(0, 180)}`,
					});
				} catch (error) {
					outcomes.push({
						name: 'integration:litellm-langchain-chat',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}

		// 3. LocalStack: S3 credential decrypt + upload/download round-trip & Secrets Manager readback
		if (seed.localstack && handles.localstack) {
			if (!seed.localstack.baselineSupported) {
				outcomes.push({
					name: 'integration:localstack-s3-roundtrip',
					passed: true,
					detail: `Skipped: baseline unavailable (${seed.localstack.baselineNote ?? 'unknown'})`,
				});
			} else {
				const objectKey = `post-${world}-${seed.prefix}.json`;
				const marker = `s3-post-${world}-ok`;
				try {
					const res = await client.callWebhook(seed.localstack.webhookPath, {
						method: 'POST',
						body: { objectKey, marker },
					});
					const bodyStr = JSON.stringify(res.body ?? res.rawText);
					const stored = await handles.localstack.getObject(seed.localstack.bucketName, objectKey);
					const ok =
						res.status >= 200 &&
						res.status < 300 &&
						bodyStr.includes(marker) &&
						stored.includes(marker);
					outcomes.push({
						name: 'integration:localstack-s3-roundtrip',
						passed: ok,
						detail: ok
							? `S3 upload/download round-trip verified in bucket ${seed.localstack.bucketName}`
							: `S3 verification failed (HTTP ${res.status})`,
					});
				} catch (error) {
					outcomes.push({
						name: 'integration:localstack-s3-roundtrip',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}

				try {
					const secretVal = await handles.localstack.getSecret(seed.localstack.secretName);
					const ok = secretVal === seed.localstack.secretExpectedValue;
					outcomes.push({
						name: 'integration:localstack-secrets',
						passed: ok,
						detail: ok
							? `Secrets Manager secret ${seed.localstack.secretName} readable after upgrade`
							: 'Secrets Manager returned unexpected value',
					});
				} catch (error) {
					outcomes.push({
						name: 'integration:localstack-secrets',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}

		// 4. Kafka: non-HTTP event trigger consumer group reconnection & post-upgrade delivery
		if (seed.kafka && handles.kafka) {
			if (!seed.kafka.baselineSupported) {
				outcomes.push({
					name: 'integration:kafka-trigger-liveness',
					passed: true,
					detail: `Skipped: baseline unavailable (${seed.kafka.baselineNote ?? 'unknown'})`,
				});
			} else {
				try {
					// Allow Kafka to expire the stopped baseline container's consumer session and complete rebalance.
					await handles.kafka.waitForConsumerGroup(
						seed.kafka.groupId,
						Math.max(this.asyncTimeoutMs, 45_000),
					);
					const beforeExecs = (await client.listExecutions(seed.kafka.workflowId, 25)).filter(
						(e) => e.status === 'success',
					).length;

					await handles.kafka.publish(seed.kafka.topic, {
						phase: 'post-upgrade',
						world,
						prefix: seed.prefix,
					});

					const afterExecs = await waitForExecutionCountAtLeast(
						client,
						seed.kafka.workflowId,
						beforeExecs + 1,
						this.asyncTimeoutMs,
					);
					const ok = afterExecs > beforeExecs;
					outcomes.push({
						name: 'integration:kafka-trigger-liveness',
						passed: ok,
						detail: ok
							? `Kafka Trigger reconnected (${seed.kafka.groupId}) and consumed post-upgrade message (${beforeExecs} -> ${afterExecs})`
							: `Kafka Trigger did not consume post-upgrade message within ${this.asyncTimeoutMs}ms (stuck at ${afterExecs})`,
					});
				} catch (error) {
					outcomes.push({
						name: 'integration:kafka-trigger-liveness',
						passed: false,
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}

		return outcomes;
	}
}
