export interface WorkflowDefinition {
	name: string;
	nodes: Array<Record<string, unknown>>;
	connections: Record<string, unknown>;
	settings?: Record<string, unknown>;
	staticData?: Record<string, unknown> | null;
	pinData?: Record<string, unknown>;
	tags?: Array<string | { id: string; name?: string }>;
	parentFolderId?: string | null;
	parentFolder?: { id: string; name?: string } | null;
	projectId?: string;
	active?: boolean;
}

export interface WorkflowRecord extends WorkflowDefinition {
	id: string;
	active: boolean;
	versionId?: string;
	activeVersionId?: string | null;
}

export interface ExecutionSummary {
	id: string;
	workflowId: string;
	finished: boolean;
	mode: string;
	status: string;
	startedAt?: string;
	stoppedAt?: string | null;
	workflowVersionId?: string;
}

export interface ExecutionDetail extends ExecutionSummary {
	data?: unknown;
	workflowData?: WorkflowDefinition & { id?: string };
}

export interface WebhookResponse {
	status: number;
	headers: Record<string, string>;
	body: unknown;
	rawText: string;
}

export interface OwnerCredentials {
	email: string;
	password: string;
	firstName?: string;
	lastName?: string;
}

export interface UserInviteResult {
	id: string;
	email: string;
	inviteAcceptUrl?: string;
}

export interface ProjectRecord {
	id: string;
	name: string;
	type?: string;
}

export interface CredentialRecord {
	id: string;
	name: string;
	type: string;
}

/**
 * Minimal, version-agnostic HTTP client contract used by all upgrade scenarios
 * (Liveness Watchdog, Layer 1 core/engine oracles, Layer 2 IAM/Enterprise checks).
 */
export interface N8nUpgradeClient {
	readonly baseUrl: string;
	readonly cookieHeader: string | undefined;

	setupOwner(owner: OwnerCredentials): Promise<void>;
	login(email: string, password: string): Promise<string>;
	withSession(cookieHeader: string): N8nUpgradeClient;

	getHealth(): Promise<{ ok: boolean; status: number }>;
	getSettings(): Promise<Record<string, unknown>>;

	createWorkflow(workflow: WorkflowDefinition): Promise<WorkflowRecord>;
	updateWorkflow(id: string, patch: Partial<WorkflowDefinition>): Promise<WorkflowRecord>;
	getWorkflow(id: string): Promise<WorkflowRecord>;
	activateWorkflow(id: string, versionId?: string): Promise<WorkflowRecord>;
	deactivateWorkflow(id: string): Promise<WorkflowRecord>;

	runWorkflowManually(
		workflow: WorkflowRecord,
	): Promise<{ executionId?: string; status: number; body: unknown }>;
	listExecutions(workflowId: string, limit?: number): Promise<ExecutionSummary[]>;
	getExecution(executionId: string): Promise<ExecutionDetail>;

	callWebhook(
		path: string,
		options?: { method?: string; body?: unknown; headers?: Record<string, string> },
	): Promise<WebhookResponse>;

	createCredential(payload: {
		name: string;
		type: string;
		data: Record<string, unknown>;
		projectId?: string;
	}): Promise<CredentialRecord>;

	createProject(name: string): Promise<ProjectRecord>;
	inviteUsers(users: Array<{ email: string; role: string }>): Promise<UserInviteResult[]>;
	rawRequest<T = unknown>(
		path: string,
		init?: RequestInit & { json?: unknown },
	): Promise<{
		status: number;
		ok: boolean;
		data: T;
		rawText: string;
		headers: Record<string, string>;
	}>;
}
