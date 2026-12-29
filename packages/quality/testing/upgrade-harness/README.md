# @n8n/upgrade-harness

Version-agnostic minor-release and RC upgrade compatibility harness for n8n.

It tests real persisted state, active triggers, workflow/node semantics, active credential decryption, Public API contracts, live multi-user IAM/RBAC, queue workers, rolling multi-main clusters, and external enterprise integrations across arbitrary Docker image pairs (`UPGRADE_FROM_IMAGE` -> `UPGRADE_TO_IMAGE`) using **Twin-World differential verification** (`A -> A` control vs. `A -> B` candidate).

For architecture diagrams, the offline `testLicense` preload shim design, and design trade-offs, see [`./ARCHITECTURE.md`](./ARCHITECTURE.md).

## Why This Exists

Fresh-database E2E tests and unit tests miss failures that only appear when an existing n8n instance upgrades in place:

- **Silent trigger death:** Workflows remain `active: true` after upgrade, while interval/cron schedules, polling cursors, or Kafka consumer groups silently stop firing.
- **HTTP 200 with broken semantics:** Workflows still finish without crashing, while Code error branches, expression property access, or custom webhook trigger static data quietly return `null` or stop persisting.
- **State and entitlement drift:** Encrypted credentials, published vs. draft workflow splits, historical execution readback, Variables/Folders/Data Tables, Workflow Version History, custom project-role scopes, Insights Time Saved metrics, or non-default Postgres schema migrations break only when state was created on Version A and read/resumed on Version B.
- **Topology & rolling-upgrade regressions:** Single-main upgrades pass while Queue mode or Multi-Main rolling swaps behind a load balancer drop webhook traffic or lose leader-driven triggers.

Every live scenario runs the **same cloned baseline database** through both `A -> A` (restart control) and `A -> B` (upgrade candidate), so restart noise is separated from true upgrade regressions. Enterprise features are exercised via a test-only `NODE_OPTIONS` preload shim in `n8n-containers`, with no floating license keys, no license server dependency, and no changes to n8n production code.

## What It Covers

### Layered Suites (`packages/quality/testing/upgrade-harness`)

| Layer | Suite / Entry Point | Requires Docker | What It Verifies |
| --- | --- | --- | --- |
| **Layer 0: Static Gate** | `src/static/` (`test:static`) | No | Migration safety (destructive DDL / non-nullable columns without defaults), node-type contract drift, and RBAC route scope removals. |
| **Layer 1: Core & Semantics** | `src/suites/core.upgrade.test.ts` | Yes | Code error-branch routing (`#44333`), static data counters, expression evaluation & prototype property names (`CET-141`), custom webhook trigger static data persistence (`CET-481`), published vs. draft isolation, Wait resume, sub-workflows, IF/Switch/Merge branching, binary round-trips, pinned data, Form Trigger, Error Trigger, Variables, Folders, Data Tables, historical execution readback, and Public API v1 contracts (`API-347` / `LIGO-701`). |
| **Layer 1: Liveness Watchdog** | `src/suites/liveness.upgrade.test.ts` | Yes | Proves active interval/cron schedules, webhook routes, and polling triggers actually produce new post-upgrade executions (not just `active: true`). |
| **Layer 1: Active Credentials** | `src/suites/credentials.upgrade.test.ts` | Yes | Proves stored credentials decrypt and authenticate against live endpoints after upgrade (HTTP Header Auth, HTTP Query Auth, and live Postgres credential query). |
| **Layer 1B/1C: Fixture & Grammar Corpus** | `src/suites/corpus.upgrade.test.ts` | Yes | Replays curated offline Playwright CLI fixtures (Merge, SpreadsheetFile, Sort, DateTime, IF, XML, Set, Crypto, RenameKeys) plus deterministic grammar-generated workflows and diffs normalized per-node outputs across `A -> A` vs. `A -> B`. |
| **Layer 2: IAM & Enterprise RBAC** | `src/suites/iam.upgrade.test.ts` | Yes | Provisions live Owner, Member, Project Admin, and Project Viewer sessions via real invitation acceptance; verifies allow/deny permission matrices across upgrades, Workflow Version History access (`IAM-597`), custom project-role scope continuity (`IAM-883`), and Enterprise license entitlement continuity. |
| **Layer 2B (Nightly): External Services** | `src/suites/integrations.upgrade.test.ts` | Yes | Runs real Mailpit SMTP (Send Email node + n8n IAM invite emails), LiteLLM mock gateway (LangChain Basic LLM Chain + OpenAI Chat Model), LocalStack (S3 upload/download round-trip + Secrets Manager), Kafka Trigger consumer-group reconnect, and Keycloak OIDC SSO continuity. |
| **Layer 3: Scale & Rolling Load** | `src/suites/rolling-load.upgrade.test.ts` | Yes | Seeds a lived-in instance using weighted workflow archetypes and mixed success/error histories, runs continuous webhook load during a rolling Multi-Main upgrade behind Caddy LB (enforcing error-rate and latency budgets), and verifies Insights Time Saved persistence (`GOV-286`). |

### Shared Primitives Added to `n8n-containers` (`packages/quality/environments/containers`)

- **`testLicense` preload shim (`helpers/test-license.ts`):** Test-only CommonJS `NODE_OPTIONS=--require` preload providing deterministic `community` / `pro` / `enterprise` entitlements inside n8n containers without calling the license server.
- **`stack.upgradeCluster()` (`stack.ts`):** Cold and ordered zero-downtime rolling upgrades across single-main, queue, and multi-main + Caddy LB clusters.
- **Postgres helpers (`services/postgres.ts`):** `cloneDatabase()`, `dropDatabase()`, `connectionInfo`, and configurable non-default `DB_POSTGRESDB_SCHEMA` support (for exercising custom-schema migrations such as `GHC-7095`).
- **Custom container file mounts:** `FileToMount` / `ServiceName` exports so suites can mount custom n8n extensions (e.g. custom trigger nodes for `CET-481`) into both baseline and upgraded containers.

## Live Regression Proofs Verified Locally

| Image Pair | Suite / Config | Result |
| --- | --- | --- |
| `2.45.0 -> 2.46.0` | `core.upgrade.test.ts` | Caught `UPGRADE_REGRESSION` for `#44333` (Code error branch passed `"boom [line 1]"` on control, `null` / clone error on candidate). |
| `2.19.0 -> 2.19.2` | `core.upgrade.test.ts` (CET-481 custom trigger) | Caught `UPGRADE_REGRESSION` for `CET-481` (control persisted `webhook()` static data `2 -> 3 -> 4`, candidate repeated `3` with persisted count stuck at `2`). |
| `2.45.0 -> 2.45.1` | `core`, `iam`, `corpus`, `rolling-load` (multi-main HA), `integrations` (5 services, 11 containers) | Passed across all suites with zero regressions. |
| `2.9.4 -> 2.10.0` | `core.upgrade.test.ts` with `UPGRADE_POSTGRES_SCHEMA=custom_n8n` | Passed end to end across a 2.9 -> 2.10 jump with zero per-version adapters. |

## Prerequisites

- **Node.js** and **pnpm** matching the monorepo workspace version
- **Docker** (OrbStack or Docker Engine) for live upgrade suites (not required for unit tests or Layer 0 static checks)
- Workspace dependencies installed from the repository root:

```bash
pnpm install
```

If testing a local candidate build as `UPGRADE_TO_IMAGE`, build the image first (for example `n8nio/n8n:local`).

## Commands

Run all commands from the `n8n` repository root.

### Unit Tests, Static Gate, Typecheck, Lint, and Format (No Docker)

```bash
pnpm --filter @n8n/upgrade-harness test
pnpm --filter @n8n/upgrade-harness test:static
pnpm --filter @n8n/upgrade-harness typecheck
pnpm --filter @n8n/upgrade-harness lint
pnpm --filter @n8n/upgrade-harness format:check
```

### Live Upgrade Suites (Docker Required)

Run all live upgrade suites against an image pair:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade
```

Run individual suites:

```bash
# Core workflows, extended state, CET-141, CET-481 custom trigger, and Public API v1
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade src/suites/core.upgrade.test.ts

# Trigger liveness watchdog
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:liveness

# Active credential decryption & execution
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade src/suites/credentials.upgrade.test.ts

# Live multi-user IAM/RBAC, Workflow Version History, and custom project roles
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade src/suites/iam.upgrade.test.ts

# Offline CLI fixture + grammar-generated corpus differential replay
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade:corpus

# Rolling Multi-Main upgrade under live load + Insights Time Saved (GOV-286)
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
UPGRADE_TOPOLOGY=multi-main UPGRADE_STRATEGY=rolling \
pnpm --filter @n8n/upgrade-harness test:upgrade src/suites/rolling-load.upgrade.test.ts

# External-service integrations (Mailpit, LiteLLM, LocalStack, Kafka, Keycloak)
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 UPGRADE_TO_IMAGE=n8nio/n8n:2.45.1 \
pnpm --filter @n8n/upgrade-harness test:upgrade:integrations

# Non-default Postgres schema migration test (GHC-7095)
UPGRADE_FROM_IMAGE=n8nio/n8n:2.9.4 UPGRADE_TO_IMAGE=n8nio/n8n:2.10.0 \
UPGRADE_POSTGRES_SCHEMA=custom_n8n \
pnpm --filter @n8n/upgrade-harness test:upgrade src/suites/core.upgrade.test.ts
```

> **Note:** Live suites automatically skip when `UPGRADE_FROM_IMAGE` or `UPGRADE_TO_IMAGE` is unset, so running `test:upgrade` without images configured exits cleanly.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `UPGRADE_FROM_IMAGE` | *(required for live runs)* | Baseline n8n Docker image (Image A), e.g. `n8nio/n8n:2.45.0`. |
| `UPGRADE_TO_IMAGE` | *(required for live runs)* | Candidate n8n Docker image (Image B), e.g. `n8nio/n8n:2.46.0` or `n8nio/n8n:local`. |
| `UPGRADE_TOPOLOGY` | `queue` | Cluster topology: `single` (1 main), `queue` (1 main + 1 worker + 1 webhook), or `multi-main` (2 mains + 2 workers + 2 webhooks behind Caddy LB). |
| `UPGRADE_STRATEGY` | `rolling` for `multi-main`, `cold` otherwise | Upgrade swap strategy: `cold` or `rolling`. |
| `UPGRADE_POSTGRES_SCHEMA` | `public` | Optional non-default `DB_POSTGRESDB_SCHEMA` to test custom-schema migrations. |
| `UPGRADE_ENCRYPTION_KEY` | built-in test key | Encryption key preserved across baseline, control, and candidate containers. |
| `UPGRADE_LIVENESS_TIMEOUT_MS` | `45000` | Max wait (ms) for post-upgrade trigger liveness executions. |
| `UPGRADE_WAIT_CRON` | `false` | Set to `true` to wait for a full 5-field cron tick in `liveness.upgrade.test.ts`. |
| `UPGRADE_INTEGRATIONS` | `mailpit,litellm,localstack,kafka,keycloak` | Comma-separated subset of services for `test:upgrade:integrations`. |
| `UPGRADE_CORPUS_DIR` | *(unset)* | Optional directory of extra workflow JSON files to include in `test:upgrade:corpus`. |
| `UPGRADE_GRAMMAR_SEED` | deterministic default | Optional integer RNG seed for grammar-generated corpus workflows. |
| `UPGRADE_GRAMMAR_COUNT` | default count | Optional number of grammar-generated workflows to replay in `test:upgrade:corpus`. |

## Reading Twin-World Verdicts

Each check and overall report produces one of four verdicts (`src/runner/twin-world.ts`):

- **`PASS`:** Both `A -> A` (control) and `A -> B` (candidate) passed.
- **`UPGRADE_REGRESSION`:** Control `A -> A` passed, while candidate `A -> B` failed.
- **`BOTH_FAILED`:** Both `A -> A` and `A -> B` failed (environment issue, test bug, or pre-existing restart failure rather than an upgrade regression).
- **`BASELINE_FLAKE`:** Control `A -> A` failed on restart, while candidate `A -> B` passed.

## Adding a New Upgrade Scenario

Implement a `TwinWorldScenario<TSeed>` and pass it to `runTwinWorldUpgrade()` in a `src/suites/*.upgrade.test.ts` file (or compose it into an existing suite):

```typescript
import type { CheckOutcome } from '../runner/twin-world';
import { runTwinWorldUpgrade, type TwinWorldScenario } from '../runner/docker-twin-world';

interface CounterSeed {
	workflowId: string;
	webhookPath: string;
	expectedCount: number;
}

const counterScenario: TwinWorldScenario<CounterSeed> = {
	name: 'static-data-counter',

	async seed(client) {
		const wf = await client.createWorkflow(/* build workflow definition */);
		await client.activateWorkflow(wf.id);
		await client.callWebhook('counter-hook', { method: 'POST' });
		return { workflowId: wf.id, webhookPath: 'counter-hook', expectedCount: 2 };
	},

	async verify(client, seed) {
		const res = await client.callWebhook(seed.webhookPath, { method: 'POST' });
		const observed = (res.body as { count?: number } | null)?.count;
		const passed = res.status === 200 && observed === seed.expectedCount;
		const outcome: CheckOutcome = {
			name: 'static-data-counter-persists',
			passed,
			detail: passed
				? `Counter continued at ${observed}`
				: `Expected count=${seed.expectedCount}, got ${String(observed)} (HTTP ${res.status})`,
		};
		return [outcome];
	},
};
```

### Guidelines for New Oracles

- **Stay version-agnostic:** Interact via public REST/webhook endpoints, Postgres helpers, or service containers — avoid per-version branches.
- **Verify baseline before cutover:** Confirm the seeded feature works on Image A during `seed()` so unsupported older versions skip cleanly instead of causing false failures.
- **Assert observable outcomes, not just HTTP 200:** Check exact payload fields, new post-upgrade execution IDs, decrypted credential calls, or explicit permission denials.
- **Add unit tests alongside live suites:** Mock `N8nUpgradeClient` under `__tests__/` to verify both the passing case and the injected post-upgrade regression case without Docker.
