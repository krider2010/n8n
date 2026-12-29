import type { CredentialRecord, WorkflowDefinition } from '../../client/types';

const DEFAULT_SETTINGS: Record<string, unknown> = {
	executionOrder: 'v1',
	saveManualExecutions: true,
	saveDataSuccessExecution: 'all',
	saveDataErrorExecution: 'all',
};

/**
 * Webhook -> Send Email (`n8n-nodes-base.emailSend@2.1`) via Mailpit SMTP credential.
 */
export function buildMailpitEmailSendWorkflow(
	prefix: string,
	webhookPath: string,
	smtpCredential: CredentialRecord,
	fromEmail: string,
	toEmail: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: int-mailpit-email-send`,
		nodes: [
			{
				id: 'int-mail-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `int-mail-${webhookPath}`,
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
				id: 'int-mail-send',
				name: 'Send Email',
				type: 'n8n-nodes-base.emailSend',
				typeVersion: 2.1,
				position: [260, 0],
				credentials: {
					smtp: { id: smtpCredential.id, name: smtpCredential.name },
				},
				parameters: {
					fromEmail,
					toEmail,
					subject: '={{ $json.body.subject }}',
					emailFormat: 'text',
					text: '={{ $json.body.text }}',
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Send Email', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Webhook -> Basic LLM Chain (`chainLlm@1.4`) connected to OpenAI Chat Model (`lmChatOpenAi@1.2`)
 * pointing at the LiteLLM deterministic mock gateway (`http://litellm:4000/v1`, `mock-model`).
 */
export function buildLiteLlmChatWorkflow(
	prefix: string,
	webhookPath: string,
	openAiCredential: CredentialRecord,
	model = 'mock-model',
): WorkflowDefinition {
	return {
		name: `${prefix}: int-litellm-langchain-chat`,
		nodes: [
			{
				id: 'int-llm-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `int-llm-${webhookPath}`,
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
				id: 'int-llm-model',
				name: 'OpenAI Chat Model',
				type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
				typeVersion: 1.2,
				position: [260, 220],
				credentials: {
					openAiApi: { id: openAiCredential.id, name: openAiCredential.name },
				},
				parameters: {
					model: {
						__rl: true,
						mode: 'id',
						value: model,
					},
					options: {
						temperature: 0,
					},
				},
			},
			{
				id: 'int-llm-chain',
				name: 'Basic LLM Chain',
				type: '@n8n/n8n-nodes-langchain.chainLlm',
				typeVersion: 1.4,
				position: [260, 0],
				parameters: {
					promptType: 'define',
					text: '={{ $json.body.prompt }}',
				},
			},
		],
		connections: {
			Webhook: {
				main: [[{ node: 'Basic LLM Chain', type: 'main', index: 0 }]],
			},
			'OpenAI Chat Model': {
				ai_languageModel: [[{ node: 'Basic LLM Chain', type: 'ai_languageModel', index: 0 }]],
			},
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Webhook -> Set -> Convert to File -> S3 Upload -> S3 Download -> Extract from File
 * using S3-compatible LocalStack endpoint (`n8n-nodes-base.s3@1`).
 */
export function buildLocalStackS3Workflow(
	prefix: string,
	webhookPath: string,
	s3Credential: CredentialRecord,
	bucketName: string,
): WorkflowDefinition {
	return {
		name: `${prefix}: int-localstack-s3-roundtrip`,
		nodes: [
			{
				id: 'int-s3-wh',
				name: 'Webhook',
				type: 'n8n-nodes-base.webhook',
				typeVersion: 2,
				webhookId: `int-s3-${webhookPath}`,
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
				id: 'int-s3-prep',
				name: 'Prepare S3 Payload',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [220, 0],
				parameters: {
					mode: 'manual',
					includeOtherFields: false,
					assignments: {
						assignments: [
							{
								id: 's3-k',
								name: 'objectKey',
								type: 'string',
								value: '={{ $json.body.objectKey }}',
							},
							{ id: 's3-m', name: 'marker', type: 'string', value: '={{ $json.body.marker }}' },
						],
					},
					options: {},
				},
			},
			{
				id: 'int-s3-bin',
				name: 'Convert to File',
				type: 'n8n-nodes-base.convertToFile',
				typeVersion: 1.1,
				position: [440, 0],
				parameters: {
					operation: 'toJson',
					mode: 'once',
					binaryPropertyName: 'data',
					options: {},
				},
			},
			{
				id: 'int-s3-put',
				name: 'S3 Upload',
				type: 'n8n-nodes-base.s3',
				typeVersion: 1,
				position: [660, 0],
				credentials: {
					s3: { id: s3Credential.id, name: s3Credential.name },
				},
				parameters: {
					resource: 'file',
					operation: 'upload',
					bucketName,
					fileName: '={{ $("Prepare S3 Payload").item.json.objectKey }}',
					binaryData: true,
					binaryPropertyName: 'data',
					additionalFields: {},
				},
			},
			{
				id: 'int-s3-get',
				name: 'S3 Download',
				type: 'n8n-nodes-base.s3',
				typeVersion: 1,
				position: [880, 0],
				credentials: {
					s3: { id: s3Credential.id, name: s3Credential.name },
				},
				parameters: {
					resource: 'file',
					operation: 'download',
					bucketName,
					fileKey: '={{ $("Prepare S3 Payload").item.json.objectKey }}',
					binaryPropertyName: 'downloaded',
				},
			},
			{
				id: 'int-s3-ext',
				name: 'Extract JSON',
				type: 'n8n-nodes-base.extractFromFile',
				typeVersion: 1,
				position: [1100, 0],
				parameters: {
					operation: 'fromJson',
					binaryPropertyName: 'downloaded',
					destinationKey: 's3Payload',
					options: {},
				},
			},
		],
		connections: {
			Webhook: { main: [[{ node: 'Prepare S3 Payload', type: 'main', index: 0 }]] },
			'Prepare S3 Payload': { main: [[{ node: 'Convert to File', type: 'main', index: 0 }]] },
			'Convert to File': { main: [[{ node: 'S3 Upload', type: 'main', index: 0 }]] },
			'S3 Upload': { main: [[{ node: 'S3 Download', type: 'main', index: 0 }]] },
			'S3 Download': { main: [[{ node: 'Extract JSON', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}

/**
 * Kafka Trigger (`kafkaTrigger@1.1`) -> Set (`set@3.4`) verifying non-HTTP event trigger
 * reconnection and message consumption after an n8n minor upgrade.
 */
export function buildKafkaTriggerWorkflow(
	prefix: string,
	topic: string,
	groupId: string,
	kafkaCredential: CredentialRecord,
): WorkflowDefinition {
	return {
		name: `${prefix}: int-kafka-trigger`,
		nodes: [
			{
				id: 'int-kafka-trig',
				name: 'Kafka Trigger',
				type: 'n8n-nodes-base.kafkaTrigger',
				typeVersion: 1.1,
				position: [0, 0],
				credentials: {
					kafka: { id: kafkaCredential.id, name: kafkaCredential.name },
				},
				parameters: {
					topic,
					groupId,
					options: {
						jsonParseMessage: true,
						fromBeginning: true,
						sessionTimeout: 10000,
						heartbeatInterval: 2000,
						rebalanceTimeout: 10000,
					},
				},
			},
			{
				id: 'int-kafka-set',
				name: 'Record Kafka Event',
				type: 'n8n-nodes-base.set',
				typeVersion: 3.4,
				position: [260, 0],
				parameters: {
					mode: 'manual',
					assignments: {
						assignments: [
							{ id: 'kf-ok', name: 'kafkaProcessed', type: 'boolean', value: true },
							{ id: 'kf-msg', name: 'message', type: 'object', value: '={{ $json.message }}' },
						],
					},
					options: {},
				},
			},
		],
		connections: {
			'Kafka Trigger': { main: [[{ node: 'Record Kafka Event', type: 'main', index: 0 }]] },
		},
		settings: { ...DEFAULT_SETTINGS },
	};
}
