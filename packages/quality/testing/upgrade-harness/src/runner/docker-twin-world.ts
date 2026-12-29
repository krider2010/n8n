import {
	createN8NStack,
	type FileToMount,
	type N8NConfig,
	type N8NStack,
	type TestLicenseConfig,
} from 'n8n-containers';

import { N8nHttpClient } from '../client/n8n-api';
import type { N8nUpgradeClient, OwnerCredentials } from '../client/types';
import { topologyDimensions, type UpgradeRunConfig, type UpgradeStrategy } from '../config';
import { evaluateTwinWorld, type CheckOutcome, type TwinWorldReport } from './twin-world';

export interface TwinWorldPostgresInfo {
	host: string;
	port: number;
	database: string;
	user: string;
	password: string;
}

export interface TwinWorldContext {
	baseUrl: string;
	postgres: TwinWorldPostgresInfo;
	services?: N8NStack['services'];
	serviceResults?: N8NStack['serviceResults'];
}

export interface TwinWorldScenario<TSeed> {
	name: string;
	seed(client: N8nUpgradeClient, context: TwinWorldContext): Promise<TSeed>;
	verify(
		client: N8nUpgradeClient,
		seed: TSeed,
		branch: 'control' | 'candidate',
		context: TwinWorldContext,
	): Promise<CheckOutcome[]>;
}

export interface TwinWorldRunOptions {
	config: UpgradeRunConfig;
	testLicense?: boolean | TestLicenseConfig;
	owner?: OwnerCredentials;
	/** When false, skips the A->A control branch and only runs A->B (faster for smoke checks). Default: true. */
	runControlBranch?: boolean;
	/** Extra n8n environment variables applied to both baseline and upgraded containers. */
	env?: Record<string, string>;
	/** Extra files copied into every n8n container (baseline and upgraded), e.g. custom extensions. */
	files?: FileToMount[];
	/** Additional mock/external container services to start alongside n8n (e.g. mailpit, litellm, localstack, kafka, keycloak). */
	services?: N8NConfig['services'];
}

const DEFAULT_OWNER: OwnerCredentials = {
	email: 'upgrade-owner@n8n.test',
	password: 'UpgradeHarnessPassword123!',
	firstName: 'Upgrade',
	lastName: 'Harness',
};

/**
 * Executes a full Twin-World A->A (control) vs A->B (candidate) upgrade run against
 * real n8n Docker containers orchestrated by `n8n-containers`:
 *
 * 1. Boots Image A with Postgres + Redis + Caddy (when multi-main/webhooks) + Enterprise test-license shim.
 * 2. Seeds baseline state on Image A.
 * 3. Runs A->B upgrade via `stack.upgradeCluster()` (cold or rolling) on the primary DB, OR when
 *    `runControlBranch: true`, clones the seeded Postgres database into an isolated control DB so
 *    both A->A restart control and A->B upgrade candidate start from byte-identical baseline state.
 */
export async function runTwinWorldUpgrade<TSeed>(
	scenario: TwinWorldScenario<TSeed>,
	options: TwinWorldRunOptions,
): Promise<TwinWorldReport> {
	const { config } = options;
	const owner = options.owner ?? DEFAULT_OWNER;
	const runControlBranch = options.runControlBranch ?? true;
	const dims = topologyDimensions(config.topology);
	const testLicense = options.testLicense ?? { plan: 'enterprise' };

	const sharedEnv: Record<string, string> = {
		N8N_ENCRYPTION_KEY: config.encryptionKey,
		EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all',
		EXECUTIONS_DATA_SAVE_ON_ERROR: 'all',
		EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS: 'true',
		N8N_RUNNERS_MODE: 'internal',
		...(config.postgresSchema ? { DB_POSTGRESDB_SCHEMA: config.postgresSchema } : {}),
		...options.env,
	};

	const stack = await createN8NStack({
		image: config.fromImage,
		postgres: true,
		mains: dims.mains,
		workers: dims.workers,
		webhooks: dims.webhooks,
		testLicense,
		env: sharedEnv,
		...(options.files && options.files.length > 0 ? { files: options.files } : {}),
		...(options.services && options.services.length > 0 ? { services: options.services } : {}),
	});

	try {
		const baselineClient = new N8nHttpClient(stack.baseUrl);
		await baselineClient.setupOwner(owner);
		const basePg = stack.services.postgres.connectionInfo;
		const seedState = await scenario.seed(baselineClient, {
			baseUrl: stack.baseUrl,
			postgres: { ...basePg },
			services: stack.services,
			serviceResults: stack.serviceResults,
		});

		const sourceDb = stack.services.postgres.databaseName;
		const candidateDb = `upg_cand_${Date.now().toString(36)}`;
		const controlDb = `upg_ctrl_${Date.now().toString(36)}`;

		let controlOutcomes: CheckOutcome[];
		let candidateOutcomes: CheckOutcome[];

		if (runControlBranch) {
			// Stop all n8n processes briefly so Postgres template clones are 100% consistent.
			await stopAllN8nContainers(stack);
			await stack.services.postgres.cloneDatabase(sourceDb, controlDb);
			await stack.services.postgres.cloneDatabase(sourceDb, candidateDb);

			// Control branch: A -> A on cloned control DB.
			await stack.upgradeCluster({
				image: config.fromImage,
				strategy: 'cold',
				env: { ...sharedEnv, DB_POSTGRESDB_DATABASE: controlDb },
			});
			const controlClient = new N8nHttpClient(stack.baseUrl);
			await controlClient.login(owner.email, owner.password);
			controlOutcomes = await scenario.verify(controlClient, seedState, 'control', {
				baseUrl: stack.baseUrl,
				postgres: { ...basePg, database: controlDb },
				services: stack.services,
				serviceResults: stack.serviceResults,
			});

			// Candidate branch: boot A on candidate DB first if rolling, otherwise cold-upgrade directly to B.
			if (config.strategy === 'rolling' && dims.mains > 1) {
				await stack.upgradeCluster({
					image: config.fromImage,
					strategy: 'cold',
					env: { ...sharedEnv, DB_POSTGRESDB_DATABASE: candidateDb },
				});
				await stack.upgradeCluster({
					image: config.toImage,
					strategy: 'rolling',
					env: { ...sharedEnv, DB_POSTGRESDB_DATABASE: candidateDb },
				});
			} else {
				await stack.upgradeCluster({
					image: config.toImage,
					strategy: 'cold',
					env: { ...sharedEnv, DB_POSTGRESDB_DATABASE: candidateDb },
				});
			}

			const candidateClient = new N8nHttpClient(stack.baseUrl);
			await candidateClient.login(owner.email, owner.password);
			candidateOutcomes = await scenario.verify(candidateClient, seedState, 'candidate', {
				baseUrl: stack.baseUrl,
				postgres: { ...basePg, database: candidateDb },
				services: stack.services,
				serviceResults: stack.serviceResults,
			});
		} else {
			// Direct single-world upgrade A -> B (supports rolling directly on live Image A).
			const strategy: UpgradeStrategy = config.strategy;
			await stack.upgradeCluster({
				image: config.toImage,
				strategy,
				env: sharedEnv,
			});
			const candidateClient = new N8nHttpClient(stack.baseUrl);
			await candidateClient.login(owner.email, owner.password);
			candidateOutcomes = await scenario.verify(candidateClient, seedState, 'candidate', {
				baseUrl: stack.baseUrl,
				postgres: { ...basePg },
				services: stack.services,
				serviceResults: stack.serviceResults,
			});
			controlOutcomes = candidateOutcomes.map((item) => ({
				name: item.name,
				passed: true,
				detail: 'Control branch skipped (runControlBranch=false)',
			}));
		}

		return evaluateTwinWorld(config.fromImage, config.toImage, controlOutcomes, candidateOutcomes);
	} finally {
		await stack.stop();
	}
}

async function stopAllN8nContainers(stack: N8NStack): Promise<void> {
	const n8nContainers = stack.findContainers(/-n8n(-|$)/);
	await Promise.all(n8nContainers.map(async (container) => await container.stop()));
}
