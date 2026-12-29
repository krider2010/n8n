# @n8n/upgrade-harness

Version-agnostic minor-upgrade compatibility harness for n8n. It verifies that real persisted state, active triggers, workflow semantics, IAM permissions, queue workers, and multi-main clusters survive minor and RC upgrades (including multi-minor jumps such as `N-3 -> RC` and `N-6 -> RC`) using Twin-World differential verification (`A -> A` control vs. `A -> B` candidate).

See [`./ARCHITECTURE.md`](./ARCHITECTURE.md) for the full 4-layer architecture, Mermaid diagrams, Test-License preload shim design, Trigger Liveness Watchdog, coverage matrix, and 5-slice implementation roadmap.

## Prerequisites

- **Node.js** and **pnpm** (matching the monorepo workspace version)
- **Docker** (running daemon; required for L1-L3 live upgrade runs, not required for L0 static checks or unit tests)
- Workspace dependencies installed and built from the repository root:

```bash
pnpm install
pnpm turbo build --filter='@n8n/upgrade-harness^...'
```

If you are testing a local candidate build as `UPGRADE_TO_IMAGE`, build the Docker image first (`pnpm build:docker` produces `n8nio/n8n:local`).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `UPGRADE_FROM_IMAGE` | *(required for live runs)* | Baseline n8n Docker image to seed state on (for example `n8nio/n8n:2.45.0`). |
| `UPGRADE_TO_IMAGE` | *(required for live runs)* | Candidate n8n Docker image to upgrade to (for example `n8nio/n8n:2.46.0` or `n8nio/n8n:local`). |
| `UPGRADE_TOPOLOGY` | `postgres` | Container topology: `sqlite`, `postgres`, `queue` (Postgres + Redis + worker), or `multi-main` (Caddy LB + 2 mains + Redis + worker). |
| `UPGRADE_STRATEGY` | `cold` | Swap strategy: `cold` (stop Image A, clone DB, boot Image A control vs. Image B candidate) or `rolling` (ordered zero-downtime swap behind Caddy LB for `multi-main` / `queue`). |
| `UPGRADE_INTEGRATIONS` | `mailpit,litellm,localstack,kafka,keycloak` | Comma-separated subset of external-service containers to exercise in `test:upgrade:integrations`. |

## Commands

Run all commands from the `n8n` repository root.

### Layer 0: Static Compatibility Checks (no Docker)

Runs fast migration safety, node schema/default drift, and API contract checks:

```bash
pnpm --filter @n8n/upgrade-harness check:static
```

### Unit Tests, Typecheck, and Lint

Runs harness unit tests (differential verdict logic, watchdog watermark checks, license shim config, static rule fixtures) without starting containers:

```bash
pnpm --filter @n8n/upgrade-harness test:unit
pnpm --filter @n8n/upgrade-harness typecheck
pnpm --filter @n8n/upgrade-harness lint
```

### Layer 1: Twin-World Functional Upgrade Run (SQLite or Postgres)

Seeds baseline workflows and state on `UPGRADE_FROM_IMAGE`, clones the stopped database, and compares `A -> A` against `A -> B`:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:2.46.0 \
UPGRADE_TOPOLOGY=postgres \
UPGRADE_STRATEGY=cold \
pnpm --filter @n8n/upgrade-harness test:upgrade
```

To run against SQLite instead of Postgres:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
UPGRADE_TOPOLOGY=sqlite \
UPGRADE_STRATEGY=cold \
pnpm --filter @n8n/upgrade-harness test:upgrade
```

### Layer 2: Queue Mode & Multi-Main Rolling Upgrades

Queue mode (Postgres + Redis + worker, including Wait concurrency and durable sub-workflow resume):

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
UPGRADE_TOPOLOGY=queue \
UPGRADE_STRATEGY=cold \
pnpm --filter @n8n/upgrade-harness test:upgrade:queue
```

Multi-main rolling upgrade behind Caddy LB (with Enterprise test-license preload and Trigger Liveness Watchdog):

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
UPGRADE_TOPOLOGY=multi-main \
UPGRADE_STRATEGY=rolling \
pnpm --filter @n8n/upgrade-harness test:upgrade:multi-main
```

### Layer 1B/1C: Broader Node & Expression Corpus Replay (No Extra Containers)

Replays 11 curated offline Playwright CLI fixtures (Merge, SpreadsheetFile, Sort, DateTime, IF, XML, Set, Crypto, RenameKeys) plus deterministic grammar-generated workflows (Switch, Filter, Limit, SplitInBatches, RemoveDuplicates, Summarize, Code) and diffs normalized per-node execution outputs:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
pnpm --filter @n8n/upgrade-harness test:upgrade:corpus
```

### Layer 2B (Nightly): External-Service & Enterprise Integrations

Exercises real Mailpit SMTP, LiteLLM mock LangChain chat, LocalStack S3 + Secrets Manager, Kafka non-HTTP event triggers, and Keycloak OIDC SSO across an upgrade:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.45.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
UPGRADE_INTEGRATIONS=mailpit,litellm,localstack,kafka,keycloak \
pnpm --filter @n8n/upgrade-harness test:upgrade:integrations
```

### Layer 3: Realistic Data & Live Load Soak

Seeds high-volume historical data and drives concurrent `@n8n/n8n-benchmark` traffic across the upgrade cutover:

```bash
UPGRADE_FROM_IMAGE=n8nio/n8n:2.42.0 \
UPGRADE_TO_IMAGE=n8nio/n8n:local \
UPGRADE_TOPOLOGY=multi-main \
UPGRADE_STRATEGY=rolling \
pnpm --filter @n8n/upgrade-harness test:upgrade:load
```

### Reading the Verdict

Every live run emits one of three verdicts per scenario and overall:

- `PASS`: Both `A -> A` (control) and `A -> B` (candidate) passed.
- `UPGRADE_REGRESSION`: `A -> A` passed, while `A -> B` failed (exits non-zero).
- `BASELINE_FLAKE`: `A -> A` failed on restart, isolating non-upgrade noise from real regressions.

## Adding a New Upgrade Regression Scenario

Scenarios are self-contained modules under `src/scenarios/` with three lifecycle hooks:

1. **`seed(ctx)`**: Runs once on `UPGRADE_FROM_IMAGE`. Creates the workflows, credentials, users/projects, active triggers, or pre-upgrade executions needed to reproduce the scenario, and returns a serializable `ScenarioState` handle (IDs, webhook paths, pre-upgrade watermarks).
2. **`verifyBaseline(ctx, state)`**: Runs on `UPGRADE_FROM_IMAGE` before shutdown to confirm the seeded scenario behaves as expected prior to upgrade.
3. **`verifyPostUpgrade(ctx, state)`**: Runs identically on both the `A -> A` control branch and the `A -> B` candidate branch after restart/upgrade. Assert observable outputs and side effects (payload values, new execution IDs strictly after cutover, HTTP allow/deny matrices), never just HTTP 200 or `active: true`.

### Minimal Scenario Skeleton

```typescript
import type { UpgradeScenario } from '../types';

interface StaticDataState {
	workflowId: string;
	webhookPath: string;
	expectedNextCount: number;
}

export const staticDataCounterScenario: UpgradeScenario<StaticDataState> = {
	id: 'static-data-counter',
	name: 'Workflow static data counter persists across upgrade',
	topologies: ['sqlite', 'postgres', 'queue', 'multi-main'],
	licenseProfile: 'community',

	async seed(ctx) {
		const { workflowId, webhookPath } = await ctx.fixtures.createStaticCounterWebhook();
		// Advance counter to 2 on Image A before stopping
		await ctx.client.callWebhook(webhookPath);
		const second = await ctx.client.callWebhook<{ count: number }>(webhookPath);
		return { workflowId, webhookPath, expectedNextCount: second.count + 1 };
	},

	async verifyBaseline(ctx, state) {
		const res = await ctx.client.callWebhook<{ count: number }>(state.webhookPath);
		ctx.assert.equal(res.count, state.expectedNextCount);
		state.expectedNextCount += 1;
	},

	async verifyPostUpgrade(ctx, state) {
		const res = await ctx.client.callWebhook<{ count: number }>(state.webhookPath);
		ctx.assert.equal(
			res.count,
			state.expectedNextCount,
			'Static data counter reset or drifted after upgrade',
		);
	},
};
```

### Checklist for New Scenarios

- Register the scenario in `src/scenarios/index.ts`.
- Keep it **version-agnostic**: use public REST/webhook endpoints and observable execution state rather than version-specific branches.
- Assert **semantic correctness and liveness** (exact output fields, new post-cutover execution IDs, permission denials), not just startup health.
- If the scenario reproduces a known regression, link the GitHub issue or PR in the scenario file header and add a row to `ARCHITECTURE.md` (Section 4.4).
- Verify locally against a known good pair (`2.45.0 -> 2.45.1`) and, when applicable, a known failing pair (such as `2.45.0 -> 2.46.0` for `#44333`) to prove the oracle catches the regression without false positives.
