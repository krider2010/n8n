import type { N8nUpgradeClient } from '../../client/types';
import type { CheckOutcome } from '../../runner/twin-world';
import { diffJson, formatJsonDiff } from './diff';
import {
	BINARY_ROUNDTRIP_INPUT,
	BRANCHING_ITEMS_INPUT,
	buildBinaryRoundtripWorkflow,
	buildBranchingItemsWorkflow,
	buildErrorHandlerWorkflow,
	buildErrorProducerWorkflow,
	buildFormTriggerWorkflow,
	buildPinnedDataWorkflow,
	buildPrototypePropsExpressionWorkflow,
	buildSubworkflowChild,
	buildSubworkflowParent,
	buildVariableReaderWorkflow,
	PINNED_DATA_PAYLOAD,
	PROTOTYPE_PROPS_INPUT,
	SUBWORKFLOW_EXPECTED,
	SUBWORKFLOW_INPUT,
} from './extended-workflows';

export interface ExtendedCoreSeedState {
	prefix: string;
	seededAtIso: string;
	subworkflow: {
		childWorkflowId: string;
		parentWorkflowId: string;
		webhookPath: string;
		baselineBody: unknown;
	};
	errorTrigger: {
		handlerWorkflowId: string;
		producerWorkflowId: string;
		webhookPath: string;
		baselineHandlerExecutionCount: number;
	};
	formTrigger: {
		workflowId: string;
		formPath: string;
		baselineExecutionCount: number;
	};
	branchingItems: {
		workflowId: string;
		webhookPath: string;
		baselineBody: unknown;
	};
	binaryRoundtrip: {
		workflowId: string;
		webhookPath: string;
		baselineBody: unknown;
	};
	variables:
		| {
				supported: true;
				variableKey: string;
				expectedValue: string;
				workflowId: string;
				webhookPath: string;
		  }
		| { supported: false; reason: string };
	folders:
		| {
				supported: true;
				projectId: string;
				rootFolderId: string;
				childFolderId: string;
				workflowId: string;
		  }
		| { supported: false; reason: string };
	dataTables:
		| {
				supported: true;
				projectId: string;
				dataTableId: string;
				tableName: string;
				expectedRows: Array<{ code: string; amount: number }>;
		  }
		| { supported: false; reason: string };
	pinData: {
		workflowId: string;
		expectedPinData: Record<string, unknown>;
	};
	prototypeProps: {
		workflowId: string;
		webhookPath: string;
		baselineBody: unknown;
	};
}

export interface ExtendedCoreSuiteOptions {
	prefix?: string;
	/** Max ms to poll for async Error Trigger execution (default: 15_000). */
	errorTriggerTimeoutMs?: number;
	/** Poll interval in ms (default: 300). */
	pollIntervalMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapData(payload: unknown): unknown {
	if (isRecord(payload) && 'data' in payload) {
		return payload.data;
	}
	return payload;
}

function sanitizeSlug(prefix: string): string {
	return (
		prefix
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'ext-core'
	);
}

function sanitizeVariableKey(prefix: string): string {
	const cleaned = prefix.replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
	return `UPG_${cleaned || 'VAR'}`.slice(0, 48);
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExecutionCountIncrease(
	client: N8nUpgradeClient,
	workflowId: string,
	baselineCount: number,
	timeoutMs: number,
	pollIntervalMs: number,
): Promise<{ ok: boolean; count: number }> {
	const deadline = Date.now() + timeoutMs;
	let count = baselineCount;
	while (Date.now() <= deadline) {
		const execs = await client.listExecutions(workflowId, 20);
		count = execs.length;
		if (count > baselineCount) {
			return { ok: true, count };
		}
		await delay(pollIntervalMs);
	}
	return { ok: false, count };
}

async function resolvePersonalProjectId(client: N8nUpgradeClient): Promise<string | undefined> {
	const res = await client.rawRequest('/rest/projects/personal', { method: 'GET' });
	if (!res.ok) return undefined;
	const data = unwrapData(res.data);
	if (isRecord(data) && typeof data.id === 'string' && data.id.length > 0) {
		return data.id;
	}
	return undefined;
}

/**
 * Extended Layer 1 Core Upgrade Suite.
 *
 * Expands upgrade coverage beyond basic Set/Code/Wait to:
 * - Sub-workflow chains (`executeWorkflow` -> `executeWorkflowTrigger`)
 * - Error Trigger linked workflows (`errorTrigger` + `settings.errorWorkflow`)
 * - Form Trigger (`GET /form/<path>` & `POST /form/<path>`)
 * - Item branching & aggregation (`splitOut`, `if`, `merge`, `aggregate`)
 * - Binary data round-trip (`convertToFile` -> `extractFromFile`)
 * - Enterprise Variables (`$vars.<key>` runtime resolution)
 * - Nested Folders continuity (`parentFolderId` hierarchy)
 * - Data Tables schema & row continuity
 * - Workflow `pinData` preservation
 */
export class ExtendedCoreUpgradeSuite {
	private readonly prefix: string;
	private readonly slug: string;
	private readonly errorTriggerTimeoutMs: number;
	private readonly pollIntervalMs: number;

	constructor(options: ExtendedCoreSuiteOptions = {}) {
		this.prefix = options.prefix ?? `ext-core-${Date.now().toString(36)}`;
		this.slug = sanitizeSlug(this.prefix);
		this.errorTriggerTimeoutMs = options.errorTriggerTimeoutMs ?? 15_000;
		this.pollIntervalMs = options.pollIntervalMs ?? 300;
	}

	async seedBaseline(client: N8nUpgradeClient): Promise<ExtendedCoreSeedState> {
		// 1. Sub-workflow chain
		const childWf = await client.createWorkflow(buildSubworkflowChild(this.prefix));
		await client.activateWorkflow(childWf.id, childWf.versionId);
		const subwfPath = `${this.slug}-subworkflow`;
		const parentWf = await client.createWorkflow(
			buildSubworkflowParent(this.prefix, subwfPath, childWf.id),
		);
		await client.activateWorkflow(parentWf.id, parentWf.versionId);
		const subwfRes = await client.callWebhook(subwfPath, {
			method: 'POST',
			body: SUBWORKFLOW_INPUT,
		});
		if (subwfRes.status !== 200) {
			throw new Error(`Baseline subworkflow failed (${subwfRes.status}): ${subwfRes.rawText}`);
		}
		const subwfDiffs = diffJson(SUBWORKFLOW_EXPECTED, subwfRes.body);
		if (subwfDiffs.length > 0) {
			throw new Error(`Baseline subworkflow mismatch: ${formatJsonDiff(subwfDiffs)}`);
		}

		// 2. Error Trigger (published error handler + failing producer)
		const errHandler = await client.createWorkflow(buildErrorHandlerWorkflow(this.prefix));
		await client.activateWorkflow(errHandler.id, errHandler.versionId);
		const errProdPath = `${this.slug}-error-producer`;
		const errProducer = await client.createWorkflow(
			buildErrorProducerWorkflow(this.prefix, errProdPath, errHandler.id),
		);
		await client.activateWorkflow(errProducer.id, errProducer.versionId);
		const initialErrCount = (await client.listExecutions(errHandler.id, 20)).length;
		const errTriggerCall = await client.callWebhook(errProdPath, { method: 'POST', body: {} });
		if (errTriggerCall.status < 200 || errTriggerCall.status >= 300) {
			throw new Error(
				`Baseline error-producer webhook failed (${errTriggerCall.status}): ${errTriggerCall.rawText}`,
			);
		}
		const errWait = await waitForExecutionCountIncrease(
			client,
			errHandler.id,
			initialErrCount,
			this.errorTriggerTimeoutMs,
			this.pollIntervalMs,
		);
		if (!errWait.ok) {
			throw new Error(
				`Baseline error-trigger handler (${errHandler.id}) did not record an execution within ${this.errorTriggerTimeoutMs}ms`,
			);
		}

		// 3. Form Trigger
		const formPath = `${this.slug}-intake-form`;
		const formWf = await client.createWorkflow(buildFormTriggerWorkflow(this.prefix, formPath));
		await client.activateWorkflow(formWf.id, formWf.versionId);
		const formGet = await client.rawRequest(`/form/${encodeURIComponent(formPath)}`, {
			method: 'GET',
		});
		if (!formGet.ok) {
			throw new Error(`Baseline GET /form/${formPath} failed (${formGet.status})`);
		}
		const formPost = await client.rawRequest(`/form/${encodeURIComponent(formPath)}`, {
			method: 'POST',
			headers: { 'content-type': 'multipart/form-data; boundary=----n8nUpgradeFormBoundary' },
			body: '------n8nUpgradeFormBoundary\r\nContent-Disposition: form-data; name="field-0"\r\n\r\nBaselineUser\r\n------n8nUpgradeFormBoundary--\r\n',
		});
		if (!formPost.ok) {
			throw new Error(`Baseline POST /form/${formPath} failed (${formPost.status})`);
		}
		const baselineFormExecCount = (await client.listExecutions(formWf.id, 20)).length;

		// 4. Branching & item manipulation
		const branchPath = `${this.slug}-branching`;
		const branchWf = await client.createWorkflow(
			buildBranchingItemsWorkflow(this.prefix, branchPath),
		);
		await client.activateWorkflow(branchWf.id, branchWf.versionId);
		const branchRes = await client.callWebhook(branchPath, {
			method: 'POST',
			body: BRANCHING_ITEMS_INPUT,
		});
		if (branchRes.status !== 200) {
			throw new Error(
				`Baseline branching-items failed (${branchRes.status}): ${branchRes.rawText}`,
			);
		}

		// 5. Binary round-trip
		const binaryPath = `${this.slug}-binary`;
		const binaryWf = await client.createWorkflow(
			buildBinaryRoundtripWorkflow(this.prefix, binaryPath),
		);
		await client.activateWorkflow(binaryWf.id, binaryWf.versionId);
		const binaryRes = await client.callWebhook(binaryPath, {
			method: 'POST',
			body: BINARY_ROUNDTRIP_INPUT,
		});
		if (binaryRes.status !== 200) {
			throw new Error(
				`Baseline binary-roundtrip failed (${binaryRes.status}): ${binaryRes.rawText}`,
			);
		}

		// 6. Enterprise Variables ($vars)
		const variableKey = sanitizeVariableKey(this.prefix);
		const expectedVarValue = `val-${this.slug}`;
		let variablesState: ExtendedCoreSeedState['variables'];
		const varCreate = await client.rawRequest('/rest/variables', {
			method: 'POST',
			json: { key: variableKey, value: expectedVarValue, type: 'string' },
		});
		if (varCreate.status === 404 || varCreate.status === 403) {
			variablesState = {
				supported: false,
				reason: `Baseline image returned HTTP ${varCreate.status} for POST /rest/variables`,
			};
		} else if (!varCreate.ok) {
			throw new Error(
				`Baseline POST /rest/variables failed (${varCreate.status}): ${varCreate.rawText}`,
			);
		} else {
			const varPath = `${this.slug}-variable`;
			const varWf = await client.createWorkflow(
				buildVariableReaderWorkflow(this.prefix, varPath, variableKey),
			);
			await client.activateWorkflow(varWf.id, varWf.versionId);
			const varRes = await client.callWebhook(varPath, { method: 'POST', body: {} });
			if (varRes.status !== 200) {
				throw new Error(`Baseline variable-reader failed (${varRes.status}): ${varRes.rawText}`);
			}
			const varDiffs = diffJson({ varKey: variableKey, varValue: expectedVarValue }, varRes.body);
			if (varDiffs.length > 0) {
				throw new Error(`Baseline variable-reader mismatch: ${formatJsonDiff(varDiffs)}`);
			}
			variablesState = {
				supported: true,
				variableKey,
				expectedValue: expectedVarValue,
				workflowId: varWf.id,
				webhookPath: varPath,
			};
		}

		// 7. Nested Folders
		const personalProjectId = await resolvePersonalProjectId(client);
		let foldersState: ExtendedCoreSeedState['folders'];
		if (!personalProjectId) {
			foldersState = { supported: false, reason: 'Could not resolve personal project ID' };
		} else {
			const rootRes = await client.rawRequest(
				`/rest/projects/${encodeURIComponent(personalProjectId)}/folders`,
				{ method: 'POST', json: { name: `${this.prefix}-root-folder` } },
			);
			if (rootRes.status === 404 || rootRes.status === 403) {
				foldersState = {
					supported: false,
					reason: `Baseline image returned HTTP ${rootRes.status} for folders API`,
				};
			} else if (!rootRes.ok) {
				throw new Error(
					`Baseline create root folder failed (${rootRes.status}): ${rootRes.rawText}`,
				);
			} else {
				const rootData = unwrapData(rootRes.data);
				const rootFolderId =
					isRecord(rootData) && typeof rootData.id === 'string' ? rootData.id : '';
				const childRes = await client.rawRequest(
					`/rest/projects/${encodeURIComponent(personalProjectId)}/folders`,
					{
						method: 'POST',
						json: { name: `${this.prefix}-child-folder`, parentFolderId: rootFolderId },
					},
				);
				if (!childRes.ok) {
					throw new Error(
						`Baseline create child folder failed (${childRes.status}): ${childRes.rawText}`,
					);
				}
				const childData = unwrapData(childRes.data);
				const childFolderId =
					isRecord(childData) && typeof childData.id === 'string' ? childData.id : '';
				const folderWf = await client.createWorkflow({
					name: `${this.prefix}: core-folder-member`,
					nodes: [
						{
							id: 'fld-manual',
							name: 'Manual Trigger',
							type: 'n8n-nodes-base.manualTrigger',
							typeVersion: 1,
							position: [0, 0],
							parameters: {},
						},
					],
					connections: {},
					parentFolderId: childFolderId,
					projectId: personalProjectId,
				});
				foldersState = {
					supported: true,
					projectId: personalProjectId,
					rootFolderId,
					childFolderId,
					workflowId: folderWf.id,
				};
			}
		}

		// 8. Data Tables
		let dataTablesState: ExtendedCoreSeedState['dataTables'];
		if (!personalProjectId) {
			dataTablesState = { supported: false, reason: 'Could not resolve personal project ID' };
		} else {
			const tableName = `${this.prefix}_dt`;
			const createDt = await client.rawRequest(
				`/rest/projects/${encodeURIComponent(personalProjectId)}/data-tables`,
				{
					method: 'POST',
					json: {
						name: tableName,
						columns: [
							{ name: 'code', type: 'string' },
							{ name: 'amount', type: 'number' },
						],
					},
				},
			);
			if (createDt.status === 404 || createDt.status === 403) {
				dataTablesState = {
					supported: false,
					reason: `Baseline image returned HTTP ${createDt.status} for data-tables API`,
				};
			} else if (!createDt.ok) {
				throw new Error(
					`Baseline create data-table failed (${createDt.status}): ${createDt.rawText}`,
				);
			} else {
				const dtData = unwrapData(createDt.data);
				const dataTableId = isRecord(dtData) && typeof dtData.id === 'string' ? dtData.id : '';
				const expectedRows = [
					{ code: 'alpha', amount: 10 },
					{ code: 'beta', amount: 25 },
				];
				const insertRes = await client.rawRequest(
					`/rest/projects/${encodeURIComponent(personalProjectId)}/data-tables/${encodeURIComponent(dataTableId)}/insert`,
					{
						method: 'POST',
						json: { data: expectedRows },
					},
				);
				if (!insertRes.ok) {
					throw new Error(
						`Baseline insert data-table rows failed (${insertRes.status}): ${insertRes.rawText}`,
					);
				}
				dataTablesState = {
					supported: true,
					projectId: personalProjectId,
					dataTableId,
					tableName,
					expectedRows,
				};
			}
		}

		// 9. Pinned Data
		const pinDef = buildPinnedDataWorkflow(this.prefix, PINNED_DATA_PAYLOAD);
		const pinWf = await client.createWorkflow(pinDef);

		// 10. Expression prototype-property access (CET-141: `toString`, `valueOf`)
		const protoPath = `${this.slug}-proto-props`;
		const protoWf = await client.createWorkflow(
			buildPrototypePropsExpressionWorkflow(this.prefix, protoPath),
		);
		await client.activateWorkflow(protoWf.id, protoWf.versionId);
		const protoRes = await client.callWebhook(protoPath, {
			method: 'POST',
			body: PROTOTYPE_PROPS_INPUT,
		});
		if (protoRes.status !== 200) {
			throw new Error(`Baseline prototype-props failed (${protoRes.status}): ${protoRes.rawText}`);
		}

		return {
			prefix: this.prefix,
			seededAtIso: new Date().toISOString(),
			subworkflow: {
				childWorkflowId: childWf.id,
				parentWorkflowId: parentWf.id,
				webhookPath: subwfPath,
				baselineBody: subwfRes.body,
			},
			errorTrigger: {
				handlerWorkflowId: errHandler.id,
				producerWorkflowId: errProducer.id,
				webhookPath: errProdPath,
				baselineHandlerExecutionCount: errWait.count,
			},
			formTrigger: {
				workflowId: formWf.id,
				formPath,
				baselineExecutionCount: baselineFormExecCount,
			},
			branchingItems: {
				workflowId: branchWf.id,
				webhookPath: branchPath,
				baselineBody: branchRes.body,
			},
			binaryRoundtrip: {
				workflowId: binaryWf.id,
				webhookPath: binaryPath,
				baselineBody: binaryRes.body,
			},
			variables: variablesState,
			folders: foldersState,
			dataTables: dataTablesState,
			pinData: {
				workflowId: pinWf.id,
				expectedPinData: pinDef.pinData ?? {},
			},
			prototypeProps: {
				workflowId: protoWf.id,
				webhookPath: protoPath,
				baselineBody: protoRes.body,
			},
		};
	}

	async verifyPostUpgrade(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome[]> {
		return [
			await this.verifySubworkflow(client, seed),
			await this.verifyErrorTrigger(client, seed),
			await this.verifyFormTrigger(client, seed),
			await this.verifyBranchingItems(client, seed),
			await this.verifyBinaryRoundtrip(client, seed),
			await this.verifyVariables(client, seed),
			await this.verifyFolders(client, seed),
			await this.verifyDataTables(client, seed),
			await this.verifyPinData(client, seed),
			await this.verifyPrototypeProps(client, seed),
		];
	}

	private async verifySubworkflow(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:subworkflow-chain';
		try {
			const res = await client.callWebhook(seed.subworkflow.webhookPath, {
				method: 'POST',
				body: SUBWORKFLOW_INPUT,
			});
			if (res.status !== 200) {
				return { name, passed: false, detail: `Expected HTTP 200, got ${res.status}` };
			}
			const diffs = diffJson(seed.subworkflow.baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Sub-workflow response drifted: ${formatJsonDiff(diffs)}`,
					observed: { baseline: seed.subworkflow.baselineBody, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: 'Parent -> child sub-workflow output preserved identically',
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyErrorTrigger(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:error-trigger';
		try {
			const before = (await client.listExecutions(seed.errorTrigger.handlerWorkflowId, 20)).length;
			const call = await client.callWebhook(seed.errorTrigger.webhookPath, {
				method: 'POST',
				body: {},
			});
			if (call.status < 200 || call.status >= 300) {
				return {
					name,
					passed: false,
					detail: `Error producer webhook returned HTTP ${call.status}`,
				};
			}
			const wait = await waitForExecutionCountIncrease(
				client,
				seed.errorTrigger.handlerWorkflowId,
				before,
				this.errorTriggerTimeoutMs,
				this.pollIntervalMs,
			);
			if (!wait.ok) {
				return {
					name,
					passed: false,
					detail: `Error Trigger handler did not fire post-upgrade (count remained ${wait.count})`,
				};
			}
			return {
				name,
				passed: true,
				detail: `Linked Error Trigger handler fired post-upgrade (executions: ${before} -> ${wait.count})`,
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyFormTrigger(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:form-trigger';
		try {
			const path = `/form/${encodeURIComponent(seed.formTrigger.formPath)}`;
			const getRes = await client.rawRequest(path, { method: 'GET' });
			if (!getRes.ok) {
				return { name, passed: false, detail: `GET ${path} returned HTTP ${getRes.status}` };
			}
			const postRes = await client.rawRequest(path, {
				method: 'POST',
				headers: { 'content-type': 'multipart/form-data; boundary=----n8nUpgradeFormBoundary' },
				body: '------n8nUpgradeFormBoundary\r\nContent-Disposition: form-data; name="field-0"\r\n\r\nPostUpgradeUser\r\n------n8nUpgradeFormBoundary--\r\n',
			});
			if (!postRes.ok) {
				return { name, passed: false, detail: `POST ${path} returned HTTP ${postRes.status}` };
			}
			return {
				name,
				passed: true,
				detail: `Form Trigger GET (${getRes.status}) and POST (${postRes.status}) succeeded post-upgrade`,
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyBranchingItems(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:branching-and-items';
		try {
			const res = await client.callWebhook(seed.branchingItems.webhookPath, {
				method: 'POST',
				body: BRANCHING_ITEMS_INPUT,
			});
			if (res.status !== 200) {
				return { name, passed: false, detail: `Expected HTTP 200, got ${res.status}` };
			}
			const diffs = diffJson(seed.branchingItems.baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Branching/item aggregation drifted: ${formatJsonDiff(diffs)}`,
					observed: { baseline: seed.branchingItems.baselineBody, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: 'SplitOut -> If -> Merge -> Aggregate output preserved identically',
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyBinaryRoundtrip(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:binary-roundtrip';
		try {
			const res = await client.callWebhook(seed.binaryRoundtrip.webhookPath, {
				method: 'POST',
				body: BINARY_ROUNDTRIP_INPUT,
			});
			if (res.status !== 200) {
				return { name, passed: false, detail: `Expected HTTP 200, got ${res.status}` };
			}
			const diffs = diffJson(seed.binaryRoundtrip.baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Binary round-trip output drifted: ${formatJsonDiff(diffs)}`,
					observed: { baseline: seed.binaryRoundtrip.baselineBody, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: 'ConvertToFile -> ExtractFromFile binary round-trip preserved',
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyVariables(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:variables-runtime';
		if (!seed.variables.supported) {
			return { name, passed: true, detail: `Skipped: ${seed.variables.reason}` };
		}
		try {
			const res = await client.callWebhook(seed.variables.webhookPath, {
				method: 'POST',
				body: {},
			});
			if (res.status !== 200) {
				return { name, passed: false, detail: `Expected HTTP 200, got ${res.status}` };
			}
			const expected = {
				varKey: seed.variables.variableKey,
				varValue: seed.variables.expectedValue,
			};
			const diffs = diffJson(expected, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `$vars runtime value drifted: ${formatJsonDiff(diffs)}`,
					observed: { expected, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: `Enterprise variable $vars.${seed.variables.variableKey} resolved cleanly post-upgrade`,
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyFolders(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:folders-continuity';
		if (!seed.folders.supported) {
			return { name, passed: true, detail: `Skipped: ${seed.folders.reason}` };
		}
		try {
			const { projectId, rootFolderId, childFolderId, workflowId } = seed.folders;
			const treeRes = await client.rawRequest(
				`/rest/projects/${encodeURIComponent(projectId)}/folders/${encodeURIComponent(childFolderId)}/tree`,
				{ method: 'GET' },
			);
			if (!treeRes.ok) {
				return {
					name,
					passed: false,
					detail: `Folder tree lookup failed with HTTP ${treeRes.status}`,
				};
			}
			const treeData = unwrapData(treeRes.data);
			const treeJson = JSON.stringify(treeData);
			if (!treeJson.includes(rootFolderId) || !treeJson.includes(childFolderId)) {
				return {
					name,
					passed: false,
					detail: `Nested folder hierarchy missing expected IDs (${rootFolderId} -> ${childFolderId})`,
					observed: treeData,
				};
			}
			const wf = await client.getWorkflow(workflowId);
			const actualFolderId =
				wf.parentFolderId ?? (wf.parentFolder as { id?: string } | null | undefined)?.id;
			if (actualFolderId !== childFolderId) {
				return {
					name,
					passed: false,
					detail: `Workflow parentFolderId drifted: expected "${childFolderId}", got ${JSON.stringify(actualFolderId)}`,
				};
			}
			return {
				name,
				passed: true,
				detail: `Nested folders (${rootFolderId} -> ${childFolderId}) and workflow membership preserved`,
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyDataTables(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:data-tables-continuity';
		if (!seed.dataTables.supported) {
			return { name, passed: true, detail: `Skipped: ${seed.dataTables.reason}` };
		}
		try {
			const { projectId, dataTableId, expectedRows } = seed.dataTables;
			const rowsRes = await client.rawRequest(
				`/rest/projects/${encodeURIComponent(projectId)}/data-tables/${encodeURIComponent(dataTableId)}/rows`,
				{ method: 'GET' },
			);
			if (!rowsRes.ok) {
				return {
					name,
					passed: false,
					detail: `GET data-table rows failed with HTTP ${rowsRes.status}`,
				};
			}
			const unwrapped = unwrapData(rowsRes.data);
			const rows: unknown[] = Array.isArray(unwrapped)
				? unwrapped
				: isRecord(unwrapped) && Array.isArray(unwrapped.data)
					? unwrapped.data
					: [];

			const missing = expectedRows.filter(
				(exp) =>
					!rows.some(
						(row) => isRecord(row) && row.code === exp.code && Number(row.amount) === exp.amount,
					),
			);
			if (missing.length > 0) {
				return {
					name,
					passed: false,
					detail: `Data Table rows missing after upgrade: ${JSON.stringify(missing)}`,
					observed: { expectedRows, actualRows: rows },
				};
			}
			return {
				name,
				passed: true,
				detail: `Data Table (${dataTableId}) preserved all ${expectedRows.length} seeded rows`,
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyPinData(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:pin-data-continuity';
		try {
			const wf = await client.getWorkflow(seed.pinData.workflowId);
			const diffs = diffJson(seed.pinData.expectedPinData, wf.pinData ?? {});
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Workflow pinData drifted post-upgrade: ${formatJsonDiff(diffs)}`,
					observed: { expected: seed.pinData.expectedPinData, actual: wf.pinData },
				};
			}
			return { name, passed: true, detail: 'Workflow pinData preserved identically post-upgrade' };
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private async verifyPrototypeProps(
		client: N8nUpgradeClient,
		seed: ExtendedCoreSeedState,
	): Promise<CheckOutcome> {
		const name = 'core:expression-prototype-props';
		try {
			const res = await client.callWebhook(seed.prototypeProps.webhookPath, {
				method: 'POST',
				body: PROTOTYPE_PROPS_INPUT,
			});
			if (res.status !== 200) {
				return { name, passed: false, detail: `Expected HTTP 200, got ${res.status}` };
			}
			const body = res.body as Record<string, unknown> | null;
			if (
				body?.branch !== 'true' ||
				body?.dotToString !== 'To Do' ||
				body?.bracketToString !== 'To Do'
			) {
				return {
					name,
					passed: false,
					detail:
						'CET-141 regression: JSON property named "toString" failed expression/IF evaluation',
					observed: { baseline: seed.prototypeProps.baselineBody, actual: res.body },
				};
			}
			const diffs = diffJson(seed.prototypeProps.baselineBody, res.body);
			if (diffs.length > 0) {
				return {
					name,
					passed: false,
					detail: `Prototype-property expression output drifted: ${formatJsonDiff(diffs)}`,
					observed: { baseline: seed.prototypeProps.baselineBody, actual: res.body },
				};
			}
			return {
				name,
				passed: true,
				detail: 'Expressions accessing JSON own properties (toString, valueOf) preserved (CET-141)',
			};
		} catch (error) {
			return {
				name,
				passed: false,
				detail: `Threw: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
}
