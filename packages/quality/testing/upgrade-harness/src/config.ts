export type UpgradeTopology = 'single' | 'queue' | 'multi-main';
export type UpgradeStrategy = 'cold' | 'rolling';

export interface UpgradeRunConfig {
	/** Baseline Docker image (Image A), e.g. `n8nio/n8n:2.45.0`. */
	fromImage: string;
	/** Candidate Docker image (Image B), e.g. `n8nio/n8n:2.46.0-rc.1` or local build tag. */
	toImage: string;
	/** Topology to test: single main, queue (1 main + workers + webhook), or multi-main (2 mains + workers + webhook behind Caddy). */
	topology: UpgradeTopology;
	/** Cold stops all roles before starting B; rolling swaps mains/workers one at a time behind Caddy. */
	strategy: UpgradeStrategy;
	/** Shared encryption key preserved across A -> A and A -> B branches. */
	encryptionKey: string;
	/** Maximum milliseconds to wait for trigger liveness executions after upgrade. */
	livenessTimeoutMs: number;
	/** Optional non-default Postgres schema (DB_POSTGRESDB_SCHEMA) to exercise custom-schema migrations (GHC-7095). */
	postgresSchema?: string;
}

const DEFAULT_ENCRYPTION_KEY = 'n8n-upgrade-harness-test-encryption-key-0123456789';

function parseTopology(raw: string | undefined): UpgradeTopology {
	if (raw === 'single' || raw === 'queue' || raw === 'multi-main') {
		return raw;
	}
	return 'queue';
}

function parseStrategy(raw: string | undefined, topology: UpgradeTopology): UpgradeStrategy {
	if (raw === 'cold' || raw === 'rolling') {
		return raw;
	}
	return topology === 'multi-main' ? 'rolling' : 'cold';
}

/**
 * Resolve upgrade run settings from environment variables.
 * Returns `null` if required images (`UPGRADE_FROM_IMAGE` and `UPGRADE_TO_IMAGE`) are not set,
 * allowing Docker suites to skip cleanly when invoked without images configured.
 */
export function resolveUpgradeRunConfig(
	env: Record<string, string | undefined> = process.env,
): UpgradeRunConfig | null {
	const fromImage = env.UPGRADE_FROM_IMAGE?.trim();
	const toImage = env.UPGRADE_TO_IMAGE?.trim();
	if (!fromImage || !toImage) {
		return null;
	}

	const topology = parseTopology(env.UPGRADE_TOPOLOGY?.trim());
	const strategy = parseStrategy(env.UPGRADE_STRATEGY?.trim(), topology);
	const livenessTimeoutMs = Number(env.UPGRADE_LIVENESS_TIMEOUT_MS ?? 45_000);

	const postgresSchema = env.UPGRADE_POSTGRES_SCHEMA?.trim() || undefined;

	return {
		fromImage,
		toImage,
		topology,
		strategy,
		encryptionKey: env.UPGRADE_ENCRYPTION_KEY?.trim() || DEFAULT_ENCRYPTION_KEY,
		livenessTimeoutMs:
			Number.isFinite(livenessTimeoutMs) && livenessTimeoutMs > 0 ? livenessTimeoutMs : 45_000,
		...(postgresSchema ? { postgresSchema } : {}),
	};
}

export function topologyDimensions(topology: UpgradeTopology): {
	mains: number;
	workers: number;
	webhooks: number;
} {
	switch (topology) {
		case 'single':
			return { mains: 1, workers: 0, webhooks: 0 };
		case 'queue':
			return { mains: 1, workers: 1, webhooks: 1 };
		case 'multi-main':
			return { mains: 2, workers: 2, webhooks: 2 };
	}
}
