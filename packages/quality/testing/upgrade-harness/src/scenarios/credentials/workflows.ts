import type { CredentialRecord, WorkflowDefinition } from '../../client/types';

const DEFAULT_SETTINGS: Record<string, unknown> = {
	executionOrder: 'v1',
	saveManualExecutions: true,
	saveDataSuccessExecution: 'all',
	saveDataErrorExecution: 'all',
};

function buildGenericHttpAuthWorkflow(
	name: string,
	webhookPath: string,
	targetUrl: string,
	genericAuthType: 'httpHeaderAuth' | 'httpBasicAuth' | 'httpQueryAuth',
	credential: CredentialRecord,
): WorkflowDefinition {
	return {
		name,
		nodes: [
			{
				id: `cred-wh-${genericAuthType}`,
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `cred-wh-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: `cred-http-${genericAuthType}`,
				name: 'Authenticated Request',
				type: 'n8n-nodes-base.httpRequest',
				typeVersion: 4.2,
				position: [260, 0],
				parameters: {
					method: 'GET',
					url: targetUrl,
					authentication: 'genericCredentialType',
					genericAuthType,
					options: {},
				},
				credentials: {
					[genericAuthType]: {
						id: credential.id,
						name: credential.name,
					},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Authenticated Request', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

export function buildHttpHeaderAuthWorkflow(
	prefix: string,
	webhookPath: string,
	mockBaseUrl: string,
	credential: CredentialRecord,
): WorkflowDefinition {
	return buildGenericHttpAuthWorkflow(
		`${prefix}: cred-http-header-auth`,
		webhookPath,
		`${mockBaseUrl.replace(/\/+$/, '')}/auth/header`,
		'httpHeaderAuth',
		credential,
	);
}

export function buildHttpBasicAuthWorkflow(
	prefix: string,
	webhookPath: string,
	mockBaseUrl: string,
	credential: CredentialRecord,
): WorkflowDefinition {
	return buildGenericHttpAuthWorkflow(
		`${prefix}: cred-http-basic-auth`,
		webhookPath,
		`${mockBaseUrl.replace(/\/+$/, '')}/auth/basic`,
		'httpBasicAuth',
		credential,
	);
}

export function buildHttpQueryAuthWorkflow(
	prefix: string,
	webhookPath: string,
	mockBaseUrl: string,
	credential: CredentialRecord,
): WorkflowDefinition {
	return buildGenericHttpAuthWorkflow(
		`${prefix}: cred-http-query-auth`,
		webhookPath,
		`${mockBaseUrl.replace(/\/+$/, '')}/auth/query`,
		'httpQueryAuth',
		credential,
	);
}

export function buildPostgresCredentialWorkflow(
	prefix: string,
	webhookPath: string,
	credential: CredentialRecord,
	marker: string,
): WorkflowDefinition {
	const safeMarker = marker.replace(/[^a-zA-Z0-9_-]/g, '');
	return {
		name: `${prefix}: cred-postgres-query`,
		nodes: [
			{
				id: 'cred-pg-webhook',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `cred-pg-${webhookPath}`,
				position: [0, 0],
				parameters: {
					httpMethod: 'POST',
					path: webhookPath,
					responseMode: 'lastNode',
					responseData: 'firstEntryJson',
					options: {},
				},
			},
			{
				id: 'cred-pg-query',
				name: 'Postgres Query',
				type: 'n8n-nodes-base.postgres',
				typeVersion: 2.5,
				position: [260, 0],
				parameters: {
					operation: 'executeQuery',
					query: `SELECT 1 AS ok, '${safeMarker}'::text AS marker`,
					options: {},
				},
				credentials: {
					postgres: {
						id: credential.id,
						name: credential.name,
					},
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Postgres Query', type: 'main', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}
