import type { CredentialRecord, N8nUpgradeClient } from '../../client/types';
import type { TwinWorldPostgresInfo } from '../../runner/docker-twin-world';
import type { CheckOutcome } from '../../runner/twin-world';
import {
	buildHttpBasicAuthWorkflow,
	buildHttpHeaderAuthWorkflow,
	buildHttpQueryAuthWorkflow,
	buildPostgresCredentialWorkflow,
} from './workflows';

export interface CredentialOracleSeed {
	workflowId: string;
	webhookPath: string;
	credential: CredentialRecord;
	expected: Record<string, unknown>;
}

export interface CredentialSeedState {
	prefix: string;
	seededAtIso: string;
	headerAuth: CredentialOracleSeed;
	basicAuth: CredentialOracleSeed;
	queryAuth: CredentialOracleSeed;
	postgres?: CredentialOracleSeed;
}

export interface CredentialSeedOptions {
	mockBaseUrl: string;
	postgres?: TwinWorldPostgresInfo;
	headerName?: string;
	queryParamName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSlug(prefix: string): string {
	return (
		prefix
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'cred'
	);
}

function assertMatchesExpected(
	body: unknown,
	expected: Record<string, unknown>,
): { ok: boolean; mismatches: string[] } {
	if (!isRecord(body)) {
		return { ok: false, mismatches: [`Expected JSON object, got ${JSON.stringify(body)}`] };
	}
	const mismatches: string[] = [];
	for (const [key, expectedVal] of Object.entries(expected)) {
		const actualVal = body[key];
		if (actualVal !== expectedVal) {
			mismatches.push(
				`Field "${key}" expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(actualVal)}`,
			);
		}
	}
	return { ok: mismatches.length === 0, mismatches };
}

/**
 * Credential Decryption & Execution Oracle Suite.
 *
 * Proves that encrypted credentials created on Image A remain decryptable and usable inside
 * live node executions after upgrading to Image B (`httpHeaderAuth`, `httpBasicAuth`,
 * `httpQueryAuth`, and optionally `postgres`).
 */
export class CredentialUpgradeSuite {
	private readonly prefix: string;
	private readonly slug: string;

	constructor(prefix?: string) {
		this.prefix = prefix ?? `cred-${Date.now().toString(36)}`;
		this.slug = sanitizeSlug(this.prefix);
	}

	async seedBaseline(
		client: N8nUpgradeClient,
		options: CredentialSeedOptions,
	): Promise<CredentialSeedState> {
		const headerName = options.headerName ?? 'X-Upgrade-Secret';
		const queryParamName = options.queryParamName ?? 'api_key';

		const headerSecret = `hdr-secret-${this.slug}`;
		const basicUser = `user-${this.slug}`;
		const basicPass = `pass-${this.slug}-!9`;
		const querySecret = `qry-secret-${this.slug}`;

		// 1. httpHeaderAuth
		const headerCred = await client.createCredential({
			name: `${this.prefix}: header-auth`,
			type: 'httpHeaderAuth',
			data: { name: headerName, value: headerSecret },
		});
		const headerPath = `${this.slug}-cred-header`;
		const headerWf = await client.createWorkflow(
			buildHttpHeaderAuthWorkflow(this.prefix, headerPath, options.mockBaseUrl, headerCred),
		);
		await client.activateWorkflow(headerWf.id, headerWf.versionId);
		const headerExpected = { ok: true, authKind: 'header', received: headerSecret };
		await this.assertBaselineCall(client, headerPath, headerExpected, 'http-header-auth');

		// 2. httpBasicAuth
		const basicCred = await client.createCredential({
			name: `${this.prefix}: basic-auth`,
			type: 'httpBasicAuth',
			data: { user: basicUser, password: basicPass },
		});
		const basicPath = `${this.slug}-cred-basic`;
		const basicWf = await client.createWorkflow(
			buildHttpBasicAuthWorkflow(this.prefix, basicPath, options.mockBaseUrl, basicCred),
		);
		await client.activateWorkflow(basicWf.id, basicWf.versionId);
		const basicExpected = { ok: true, authKind: 'basic', username: basicUser, password: basicPass };
		await this.assertBaselineCall(client, basicPath, basicExpected, 'http-basic-auth');

		// 3. httpQueryAuth
		const queryCred = await client.createCredential({
			name: `${this.prefix}: query-auth`,
			type: 'httpQueryAuth',
			data: { name: queryParamName, value: querySecret },
		});
		const queryPath = `${this.slug}-cred-query`;
		const queryWf = await client.createWorkflow(
			buildHttpQueryAuthWorkflow(this.prefix, queryPath, options.mockBaseUrl, queryCred),
		);
		await client.activateWorkflow(queryWf.id, queryWf.versionId);
		const queryExpected = { ok: true, authKind: 'query', received: querySecret };
		await this.assertBaselineCall(client, queryPath, queryExpected, 'http-query-auth');

		// 4. Optional Postgres credential
		let postgresSeed: CredentialOracleSeed | undefined;
		if (options.postgres) {
			const marker = `pg_${this.slug.replace(/[^a-z0-9_]/g, '_')}`;
			const pgCred = await client.createCredential({
				name: `${this.prefix}: postgres-auth`,
				type: 'postgres',
				data: {
					host: options.postgres.host,
					port: options.postgres.port,
					database: options.postgres.database,
					user: options.postgres.user,
					password: options.postgres.password,
					ssl: 'disable',
				},
			});
			const pgPath = `${this.slug}-cred-postgres`;
			const pgWf = await client.createWorkflow(
				buildPostgresCredentialWorkflow(this.prefix, pgPath, pgCred, marker),
			);
			await client.activateWorkflow(pgWf.id, pgWf.versionId);
			const pgExpected = { ok: 1, marker };
			await this.assertBaselineCall(client, pgPath, pgExpected, 'postgres-query');
			postgresSeed = {
				workflowId: pgWf.id,
				webhookPath: pgPath,
				credential: pgCred,
				expected: pgExpected,
			};
		}

		return {
			prefix: this.prefix,
			seededAtIso: new Date().toISOString(),
			headerAuth: {
				workflowId: headerWf.id,
				webhookPath: headerPath,
				credential: headerCred,
				expected: headerExpected,
			},
			basicAuth: {
				workflowId: basicWf.id,
				webhookPath: basicPath,
				credential: basicCred,
				expected: basicExpected,
			},
			queryAuth: {
				workflowId: queryWf.id,
				webhookPath: queryPath,
				credential: queryCred,
				expected: queryExpected,
			},
			postgres: postgresSeed,
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: CredentialSeedState,
	): Promise<CheckOutcome[]> {
		const checks: Array<{ name: string; entry: CredentialOracleSeed }> = [
			{ name: 'credentials:http-header-auth', entry: seed.headerAuth },
			{ name: 'credentials:http-basic-auth', entry: seed.basicAuth },
			{ name: 'credentials:http-query-auth', entry: seed.queryAuth },
		];
		if (seed.postgres) {
			checks.push({ name: 'credentials:postgres-query', entry: seed.postgres });
		}

		const outcomes: CheckOutcome[] = [];
		for (const { name, entry } of checks) {
			outcomes.push(await this.verifySingle(client, name, entry));
		}
		return outcomes;
	}

	private async assertBaselineCall(
		client: N8nUpgradeClient,
		webhookPath: string,
		expected: Record<string, unknown>,
		label: string,
	): Promise<void> {
		const res = await client.callWebhook(webhookPath, { method: 'POST', body: {} });
		if (res.status !== 200) {
			throw new Error(`Baseline ${label} failed with HTTP ${res.status}: ${res.rawText}`);
		}
		const match = assertMatchesExpected(res.body, expected);
		if (!match.ok) {
			throw new Error(`Baseline ${label} mismatch: ${match.mismatches.join('; ')}`);
		}
	}

	private async verifySingle(
		client: N8nUpgradeClient,
		name: string,
		entry: CredentialOracleSeed,
	): Promise<CheckOutcome> {
		try {
			const res = await client.callWebhook(entry.webhookPath, { method: 'POST', body: {} });
			if (res.status !== 200) {
				return {
					name,
					passed: false,
					detail: `Expected HTTP 200 from credential oracle webhook, got HTTP ${res.status}: ${res.rawText.slice(0, 200)}`,
					observed: { status: res.status, body: res.body },
				};
			}
			const match = assertMatchesExpected(res.body, entry.expected);
			if (!match.ok) {
				return {
					name,
					passed: false,
					detail: `Credential decryption/execution mismatch: ${match.mismatches.join('; ')}`,
					observed: { expected: entry.expected, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: `Encrypted credential (${entry.credential.type}) decrypted and executed cleanly post-upgrade`,
				observed: { credentialType: entry.credential.type, status: res.status },
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Credential oracle threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
}
