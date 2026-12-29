# Minor Upgrade Compatibility Harness Architecture

`@n8n/upgrade-harness` (`packages/quality/testing/upgrade-harness`) is a version-agnostic, multi-layer compatibility harness for verifying n8n minor releases and release candidates (RCs) across real persisted state, real container topologies, and realistic enterprise workloads.

---

## 1. Problem & Goals

Major upgrades already have dedicated migration plans, breaking-change guides, and one-off validation efforts. Minor releases and RCs ship continuously, yet customers expect every minor jump (including multi-minor jumps such as `N-3 -> RC` or `N-6 -> RC`) to be a safe, drop-in upgrade.

In practice, minor-upgrade regressions hit customers in subtle ways that standard unit tests and fresh-database Playwright suites miss:

- **Silent trigger death:** A workflow stays marked `active: true` in the database after upgrade, yet its cron schedule, durable 5-field cron rule, polling cursor, or webhook route silently stops firing.
- **HTTP 200 with corrupt semantics:** Webhooks and executions still complete without crashing, while expression evaluation, error-branch routing, or static data counters silently return `null` or reset.
- **In-flight and cross-version state drift:** Queue jobs, Wait nodes, sub-workflow parent-child resumes, published vs. draft workflow splits, and historical execution readback break only when state was created on Version A and resumed or read on Version B.
- **Topology-specific failures:** Single-main SQLite upgrades pass while queue mode workers, Redis BullMQ locks, or multi-main leader handover behind a load balancer fail under cold or rolling swaps.
- **Unverified enterprise surfaces:** Multi-main mode, RBAC/project sharing, variables, log streaming, external secrets, and S3 binary storage are often skipped in local and CI upgrade checks because provisioning and rotating real floating license keys creates seat churn and network flakiness.

### Goals

1. Catch minor-upgrade regressions before RC promotion across **Workflows, Nodes, Engine, IAM/Access, Scheduling, Queue Mode, Multi-Main Mode, Realistic Data & Load, and Enterprise Features**.
2. Guarantee **post-upgrade liveness**, not just HTTP health checks or database migration completion.
3. Attribute failures accurately by separating true upgrade regressions from baseline restart flakes.
4. Exercise enterprise-gated code paths deterministically with **zero license server dependency and zero production code changes**.
5. Keep maintenance cost low by staying completely **version-agnostic** and reusing existing `packages/quality/` infrastructure.

---

## 2. Design Principles

### Reuse `packages/quality/` instead of reinventing container plumbing
The harness builds directly on existing workspaces in `packages/quality/`:

- **`n8n-containers`** (`packages/quality/environments/containers`): Manages Docker networks, Postgres, Redis/Valkey, Caddy load balancing, S3/LocalStack, Keycloak, Mailpit, and container lifecycle. Shared upgrade primitives (`testLicense`, `upgradeCluster`, `cloneDatabase`) live here so Playwright, fault tests, and the upgrade harness all share them.
- **`@n8n/fault-harness`** (`packages/quality/testing/fault-harness`): Injects in-process `NODE_OPTIONS` pause/observe hooks and container signals (`docker kill`, `docker pause`) to deterministically freeze in-flight jobs or leader handovers right at the upgrade boundary.
- **`@n8n/n8n-benchmark`** (`packages/quality/efficiency/scale/benchmark`): Drives concurrent webhook, queue, and workflow load during realistic data seeding and rolling-upgrade soak runs.

### Version-agnostic by construction
The latest harness runs unmodified against any `(UPGRADE_FROM_IMAGE, UPGRADE_TO_IMAGE)` pair: consecutive minors (`2.45.0 -> 2.46.0`), patch hops (`2.45.0 -> 2.45.1`), multi-minor jumps (`N-3 -> RC`, `N-6 -> RC`), or local candidate builds (`n8nio/n8n:local`). Scenarios interact through n8n's public REST API, webhook endpoints, and observable DB/execution outcomes rather than a per-version adapter registry.

### Twin-World differential verification (`A -> A` vs. `A -> B`)
A post-upgrade failure is only actionable if we know the upgrade caused it. Every stateful upgrade run seeds Version A once, cleanly stops it, clones the persisted state into two identical worlds, and runs:

- **Control branch (`A -> A`):** Restarts Version A on clone 1 and runs every post-upgrade assertion.
- **Candidate branch (`A -> B`):** Boots Version B on clone 2 and runs the exact same assertions.

If both branches fail identically, the verdict is `BASELINE_FLAKE` (an environment or restart bug, not an upgrade regression). Only when `A -> A` passes and `A -> B` fails does the harness report `UPGRADE_REGRESSION`.

### Test what licenses gate, not the license server
Minor-upgrade tests need to verify that multi-main leader election, RBAC, sharing, S3 binary storage, and variables keep working after an upgrade. They do not need to test the external licensing server or consume floating production seats. A test-only preload shim supplies deterministic entitlements locally inside the container.

---

## 3. Architecture Diagrams

### 3.1 Four-Layer Architecture (Option 5)

```mermaid
flowchart TB
    subgraph L0["Layer 0: Static Compatibility Gate (PR, < 2 min, no Docker)"]
        L0A["Migration Safety Checks<br/>(additive DDL, non-destructive columns, SQLite/PG parity)"]
        L0B["Node & Schema Drift Checks<br/>(typeVersion pinning, parameter defaults, credential schemas)"]
        L0C["API / DTO Contract Checks<br/>(REST response shapes, execution payload serialization)"]
    end

    subgraph Shared["Shared Primitives in n8n-containers (packages/quality/environments/containers)"]
        P1["testLicense Preload<br/>(NODE_OPTIONS --require shim for enterprise/pro/community)"]
        P2["upgradeCluster()<br/>(cold & rolling swaps for single-main, queue, multi-main + Caddy LB)"]
        P3["cloneDatabase()<br/>(Postgres CREATE DATABASE ... TEMPLATE & SQLite snapshot copy)"]
    end

    subgraph Harness["@n8n/upgrade-harness (packages/quality/testing/upgrade-harness)"]
        subgraph L1["Layer 1: Twin-World Functional Scenarios (PR / RC, 5-8 min)"]
            S1["Seed on Image A -> Clone -> A->A vs A->B"]
            S2["Regression Oracles<br/>(Code error branch, static data, published vs draft, IAM, history)"]
        end

        subgraph L2["Layer 2: Topology, In-Flight & Liveness Suite (RC, 10-15 min)"]
            S3["Queue Mode (PG + Redis + Workers)<br/>(Wait concurrency, sub-workflow resume, durable 5-field cron)"]
            S4["Multi-Main Rolling Upgrade behind Caddy LB<br/>(leader failover, zero-drop webhooks, Trigger Liveness Watchdog)"]
            S5["Fault-Injected Boundaries<br/>(pause in-flight job or leader via @n8n/fault-harness during swap)"]
        end

        subgraph L3["Layer 3: Realistic Data, Load & Enterprise Soak (Nightly, 20-35 min)"]
            S6["High-Volume Dataset Seeder<br/>(hundreds of workflows, historical executions, credentials, projects)"]
            S7["Live Traffic During Rolling Upgrade<br/>(k6 / @n8n/n8n-benchmark VUs across cutover)"]
            S8["Multi-Minor Jump Matrix<br/>(N-1, N-3, N-6 -> RC with Enterprise profile + S3/LocalStack)"]
        end
    end

    subgraph Reused["Reused packages/quality/ Workspaces"]
        R1["n8n-containers<br/>(Docker stacks, PG, Redis, Caddy, S3, Mailpit)"]
        R2["@n8n/fault-harness<br/>(in-process hook pause/observe & container signals)"]
        R3["@n8n/n8n-benchmark<br/>(efficiency/scale/benchmark load scenarios)"]
    end

    L0 --> L1
    L1 --> L2
    L2 --> L3

    Shared --> L1
    Shared --> L2
    Shared --> L3

    R1 --> Shared
    R2 --> S5
    R3 --> S7
```

### 3.2 Twin-World Differential Flow (`A -> A` vs. `A -> B`)

```mermaid
flowchart LR
    Start["Start Stack on Image A<br/>(UPGRADE_FROM_IMAGE)"]
    Seed["Seed Baseline State<br/>(workflows, active triggers, credentials,<br/>IAM users/projects, static data,<br/>in-flight waits, historical executions)"]
    PreCheck["Pre-Upgrade Verification<br/>(assert all baseline oracles pass on A)"]
    StopA["Clean Stop Image A<br/>(flush DB & WAL, release locks)"]
    Clone["cloneDatabase()<br/>Postgres: CREATE DATABASE ... TEMPLATE<br/>SQLite: copy stopped DB + settings"]

    subgraph Control["Control Branch (A -> A)"]
        BootA["Boot Image A on Clone 1"]
        AssertA["Run Post-Upgrade Oracles<br/>+ Trigger Liveness Watchdog"]
    end

    subgraph Candidate["Candidate Branch (A -> B)"]
        BootB["Boot Image B on Clone 2<br/>(UPGRADE_TO_IMAGE, runs migrations)"]
        AssertB["Run Post-Upgrade Oracles<br/>+ Trigger Liveness Watchdog"]
    end

    Diff{"Differential<br/>Comparator"}
    VPass["PASS<br/>(A->A pass, A->B pass)"]
    VReg["UPGRADE_REGRESSION<br/>(A->A pass, A->B fail)"]
    VFlake["BASELINE_FLAKE<br/>(A->A fail)"]

    Start --> Seed --> PreCheck --> StopA --> Clone
    Clone --> BootA --> AssertA --> Diff
    Clone --> BootB --> AssertB --> Diff

    Diff -->|"both pass"| VPass
    Diff -->|"control pass, candidate fail"| VReg
    Diff -->|"control fail"| VFlake
```

### 3.3 Rolling Multi-Main Upgrade Behind Caddy Load Balancer

`stack.replaceN8N()` in `packages/quality/environments/containers/stack.ts` currently restricts swaps to a single main without a load balancer (`if (mains > 1 || needsLoadBalancer) throw ...`). `upgradeCluster()` removes this gap by orchestrating ordered rolling swaps across mains, workers, and webhook processors behind Caddy while keeping traffic flowing.

```mermaid
sequenceDiagram
    autonumber
    participant Traffic as Load / Watchdog Client
    participant Caddy as Caddy Load Balancer
    participant M1 as main-1 (Leader on A -> B)
    participant M2 as main-2 (Follower on A -> Leader -> B)
    participant W as Worker / Webhook Pool (A -> B)
    participant Infra as Postgres + Redis

    Note over Caddy,Infra: Steady state: main-1 (leader) & main-2 serving Image A
    Traffic->>Caddy: Continuous webhooks + API probes
    Caddy->>M1: Route requests
    Caddy->>M2: Route requests

    rect rgb(235, 245, 255)
        Note over Caddy,M1: Phase 1: Drain and swap main-1 (A -> B)
        Caddy-->>M1: Remove main-1 from healthy upstream pool
        M1->>Infra: Graceful SIGTERM, release leader lock
        M2->>Infra: Acquire leader lock (takes over scheduled triggers)
        Traffic->>Caddy: Webhooks continue uninterrupted
        Caddy->>M2: 100% of traffic served by main-2 (Image A)
        M1->>Infra: Boot main-1 on Image B (runs additive DB migrations)
        M1-->>Caddy: GET /healthz & /healthz/readiness -> 200 OK
        Caddy-->>M1: Restore main-1 (Image B) to upstream pool
    end

    rect rgb(235, 255, 240)
        Note over Caddy,M2: Phase 2: Drain and swap main-2 (A -> B)
        Caddy-->>M2: Remove main-2 from healthy upstream pool
        M2->>Infra: Graceful SIGTERM, hand leadership back to main-1 (Image B)
        Traffic->>Caddy: Webhooks routed to main-1 (Image B)
        Caddy->>M1: Serve traffic on Image B
        M2->>Infra: Boot main-2 on Image B
        M2-->>Caddy: GET /healthz & /healthz/readiness -> 200 OK
        Caddy-->>M2: Restore main-2 (Image B) to upstream pool
    end

    rect rgb(255, 248, 235)
        Note over W,Infra: Phase 3: Rolling swap of workers & webhook processors
        W->>Infra: Drain active BullMQ jobs, stop Image A worker
        W->>Infra: Start Image B worker / webhook processor
        W-->>Infra: Rejoin BullMQ queues & resume pending jobs
    end

    Note over Traffic,Infra: Post-cutover: Trigger Liveness Watchdog verifies fresh executions on Image B
```

---

## 4. Deep Dives on Key Mechanisms

### 4.1 Test-License Preload Shim

In n8n, license initialization and feature gating live in `packages/cli/src/license.ts`. During boot, `License.init()` (`packages/cli/src/license.ts:162-186`) constructs `new LicenseManager(...)` from `@n8n_io/license-sdk` and calls `await this.manager.initialize()`. Every downstream check delegates to `this.manager` (`packages/cli/src/license.ts:518-537` and `662-739`):

- `isLicensed(feature)` -> `this.manager.hasFeatureEnabled(feature)`
- `isCertValid()` -> `this.manager.isValid(false)`
- `getInvalidReasons()` -> `this.manager.getInvalidReasons()`
- `getValue(feature)` -> `this.manager.getFeatureValue(feature)`
- `getCurrentEntitlements()` / `getMainPlan()` -> `this.manager.getCurrentEntitlements()`

#### How the shim works
Using the same `NODE_OPTIONS` preload mechanism proven by `@n8n/fault-harness`:

1. `n8n-containers` mounts a small CommonJS preload file into the container via its `files` option (for example `/tmp/n8n-test-license-preload.cjs`) and appends `--require /tmp/n8n-test-license-preload.cjs` to `NODE_OPTIONS`.
2. Before n8n boots, the preload hooks `Module._load` (or resolves `@n8n_io/license-sdk` on first require) and patches `LicenseManager.prototype`:
   - `initialize()` resolves immediately without contacting the remote license server or requiring a signed certificate on disk.
   - `isValid()` returns `true` and `getInvalidReasons()` returns `[]`.
   - `hasFeatureEnabled(feature)` checks the active test profile's enabled feature set.
   - `getFeatureValue(feature)` returns configured quota values (such as unlimited users, team projects, variables, triggers, and plan name).
   - `getCurrentEntitlements()` returns a synthetic valid entitlement object matching the profile, so `getPlanName()` and `getMainPlan()` resolve cleanly.
   - `shutdown()` / `renew()` resolve as no-ops.
3. Because `@n8n_io/license-sdk` and `LicenseManager.prototype` sit below n8n's `License` and `LicenseState` wrappers, the preload works identically across **unmodified 2.x and 3.x Docker images**, including historical releases pulled directly from Docker Hub.

#### Supported profiles
The harness selects a profile via `testLicense: 'enterprise' | 'pro' | 'community'` (or an explicit feature override list):

- **`community`**: Unlicensed baseline (no paid flags; verifies community defaults do not regress or accidentally require enterprise flags).
- **`pro`**: Mid-tier entitlements (workflow history, variables, team project limits, sharing).
- **`enterprise`**: Full enterprise feature set (`feat:multipleMainInstances`, `feat:sharing`, `feat:advancedPermissions`, `feat:projectRole:admin`, `feat:projectRole:editor`, `feat:externalSecrets`, `feat:logStreaming`, `feat:sourceControl`, `feat:binaryDataS3`, `feat:variables`, `feat:workflowHistory`, `feat:debugInEditor`, `feat:ldap`, `feat:saml`, `feat:oidc`, and unlimited quotas).

#### Why production code stays untouched
No backdoor environment variable, unsigned-cert flag, or test mode is ever added to `packages/cli/src/license.ts` or shipped in production n8n images. The shim exists solely in test infrastructure under `packages/quality/` and is injected only into ephemeral test containers.

---

### 4.2 Trigger Liveness Watchdog

A common trap in upgrade testing is checking `GET /rest/workflows/:id` and asserting `active === true`. That only proves a boolean column survived a database migration. Customers experience "workflows silently stopped after upgrade" when:

- The scheduler failed to re-register active cron jobs on boot or after multi-main leader election.
- Durable scheduling rejected a persisted 5-field cron expression during re-hydration.
- Webhook path registrations went stale in memory or failed to sync across webhook processors.
- Polling triggers lost their persisted static data cursor or failed to reschedule their next poll interval.

The **Trigger Liveness Watchdog** proves end-to-end execution liveness across both cold and rolling upgrades:

1. **Watermark capture:** Immediately before the upgrade swap begins, the watchdog records the highest observed `executionId` and UTC cutover timestamp `T_cutover` for every active trigger workflow.
2. **Continuous probing (rolling mode):** During rolling multi-main swaps, the watchdog keeps firing registered production webhooks at a steady cadence and records any non-2xx status, connection reset, or semantic payload mismatch.
3. **Post-upgrade firing proof:** After Image B reaches `/healthz/readiness`, the watchdog waits (within a bounded deadline) for strictly new executions (`startedAt > T_cutover` and `id > lastPreUpgradeId`) across all four trigger classes:
   - **Standard Schedule Trigger (interval / 6-field cron):** Must fire on schedule without manual deactivate/reactivate.
   - **Durable 5-field Cron Trigger (e.g. `*/1 * * * *` or `*/5 * * * *`):** Must remain registered under the durable scheduler and fire cleanly at second zero.
   - **Production Webhook Trigger:** Must accept requests on its pre-existing path and return the exact expected transformed body (never just status 200).
   - **Polling Trigger (backed by workflow static data):** Must execute a new poll cycle and increment/advance its persisted static data state rather than resetting to an empty object.
4. **Side-effect & data verification:** Each post-upgrade execution is read back via the execution API to verify terminal status `success` (not stuck in `running` or `waiting`) and expected output values.

---

### 4.3 Coverage Matrix

| Priority Area | Layer(s) | What the Oracle Asserts | Target Runtime Budget |
| --- | --- | --- | --- |
| **Workflows** | L0, L1, L3 | Published version A continues serving production triggers while unpublished draft B stays isolated; workflow CRUD, tags, folders, and version history survive upgrade intact. | L0: < 30s, L1: ~1 min |
| **Nodes & Corpus** | L0, L1, L1B/1C | Persisted workflows keep pinned `typeVersion` behavior; core oracles (Code, Set, IF, Merge, HTTP Request, Sub-workflow, Form, Binary, Error Trigger, Variables/Folders/Data Tables) plus 11 offline Playwright CLI fixtures and seeded grammar workflows (Switch, Filter, Limit, SplitInBatches, RemoveDuplicates, Summarize) produce identical normalized per-node outputs. | L0: < 30s, L1: ~1–2 min |
| **Engine** | L1, L2 | Expression evaluation (VM engine), item linking (`$item`, pairedItem), static data persistence across runs, historical execution readback, and Wait / sub-workflow resume complete cleanly. | L1: ~2 min, L2: ~3 min |
| **IAM & Access** | L1, L3 | Owner, admin, member, and project-scoped roles (viewer/editor/admin) keep exact permissions; shared workflows and credentials stay accessible to authorized users and denied to unauthorized users; credential secrets remain redacted in API responses. | L1: ~1 min, L3: ~2 min |
| **Scheduling** | L1, L2 | Standard Schedule Trigger and durable 5-field cron triggers fire automatically after cold restart and leader handover without deactivate/reactivate; no duplicate firings across multi-main instances. | L1: ~1 min, L2: ~3 min |
| **Queue Mode** | L2, L3 | Postgres + Redis + workers upgrade cleanly; worker concurrency limits hold across Wait nodes; BullMQ jobs enqueued before swap drain or resume cleanly; parent sub-workflows do not hang after child completion. | L2: ~4 min, L3: ~5 min |
| **Multi-Main Mode** | L2, L3 | Rolling swap behind Caddy LB hands leadership from `main-1` to `main-2` and back; zero dropped webhook requests during cutover; triggers stay single-fired (no split-brain duplicates). | L2: ~5 min, L3: ~8 min |
| **Realistic Data & Load** | L3 | Upgraded instance with hundreds of workflows, thousands of historical executions, credentials, and active `@n8n/n8n-benchmark` VU traffic completes migrations within SLA without memory spikes or lock timeouts. | L3: ~15-20 min |
| **Enterprise & External Services** | L1, L2, L2B (Nightly) | With `testLicense: 'enterprise'`, live multi-user RBAC invites, project sharing, variables, folders, data tables, Mailpit SMTP + invite emails, LiteLLM LangChain chat, LocalStack S3 + Secrets Manager, Kafka trigger consumer reconnection, and Keycloak OIDC SSO stay functional across upgrade with zero license-server calls. | L1/L2: ~2 min, Nightly: ~5 min |

---

### 4.4 Real-World Regression Oracles

The initial oracle suite is anchored directly to documented n8n 2.x minor-upgrade regressions (see `n8n-upgrade-lab/RESEARCH.md` for source evidence and initial replays):

| Failure Class | Real-World Evidence | Oracle Assertion in `@n8n/upgrade-harness` |
| --- | --- | --- |
| **Code node error branch output** | [#44333](https://github.com/n8n-io/n8n/issues/44333) (2.45.0 working, 2.46.0 / 2.48.4 broken under VM expression engine; fix [#44343](https://github.com/n8n-io/n8n/pull/44343)). Webhook returned HTTP 200 while downstream error expressions evaluated to `null`. | Route a throwing Code node down its error output branch via a production webhook. Assert both HTTP 200 and that downstream expressions (`first_default`, `first_1`) contain `"boom"`, not `null`. |
| **Worker concurrency after Wait** | [#28488](https://github.com/n8n-io/n8n/issues/28488#issuecomment-4247936161) (2.15.1 good, 2.16.0 overlapping jobs despite worker concurrency 1, restored in 2.17.4 via [#28574](https://github.com/n8n-io/n8n/pull/28574)). | In queue mode with worker concurrency 1, trigger two overlapping short-Wait executions (e.g. 5s interval, 10s Wait). Assert execution time intervals never overlap and all jobs reach `success`. |
| **Durable 5-field cron registration** | [n8n@2.32.6 release notes](https://github.com/n8n-io/n8n/releases/tag/n8n%402.32.6) (2.32.5 broke 5-field cron rules when durable scheduling was enabled). | Publish an active workflow using a 5-field cron rule (e.g. `*/1 * * * *` / `*/5 * * * *`) under the durable scheduler on Image A; after upgrade to Image B, verify registration survives and produces a fresh execution at second zero. |
| **Static data counter reset** | Recurring workflow-state regression where persisted `getWorkflowStaticData('global')` state is dropped or overwritten on restart/upgrade, breaking polling cursors and deduplication. | Seed a workflow that increments and returns a static data counter across pre-upgrade runs (`1 -> 2 -> 3`). After upgrade, invoke it again and assert the counter continues monotonically (`4`) without resetting to `1`. |
| **Published-A vs. draft-B version split** | Publish/draft separation bugs where upgrading causes an unpublished draft edit to start serving production webhooks/triggers, or breaks active version resolution. | Publish Version 1 (returns `"published-v1"`), save unpublished Draft 2 (would return `"draft-v2"`), then upgrade. Assert production webhook and trigger continue returning `"published-v1"` while editor draft still holds `"draft-v2"`. |
| **Durable sub-workflow Wait resume** | [#31736](https://github.com/n8n-io/n8n/pull/31736) (shipped in 2.26.0): in queue mode, a parent workflow could remain permanently stuck in `waiting` after its child sub-workflow succeeded. | Start a parent workflow that invokes a child sub-workflow (and optionally inject a transient resume fault or upgrade swap mid-flight). Assert parent and child links persist and the parent reaches terminal `success`. |
| **Historical execution readback** | Serialization/schema drift where executions recorded before upgrade throw errors, fail to inflate `flatted`/JSON run data, or lose binary data pointers when viewed after upgrade. | Seed completed executions (including binary data / S3 references and multi-node run data) on Image A. After upgrade, fetch execution lists and full execution details via REST API and assert intact node outputs and binary downloads. |
| **IAM role, sharing & redaction drift** | Permission or migration drift where project roles, shared workflows/credentials, or secret redaction rules silently loosen or break after RBAC schema updates. | Seed owner, project editor, project viewer, and non-member users with shared workflows and credentials on Image A. After upgrade, assert exact allow/deny HTTP status matrix per role and verify credential secrets remain redacted in API payloads. |

Additional defensive checks cover SQLite migration edge states (such as [#41006](https://github.com/n8n-io/n8n/pull/41006), where a pre-existing column with a missing migration marker crashed startup) and distinguishing intentional editor default `typeVersion` bumps from unintended changes to already-persisted workflows.

---

## 5. Five-Slice Incremental Implementation Roadmap

The harness is delivered in five vertical slices so every slice adds standalone CI value without waiting for the entire system to finish.

| Slice | Scope & Deliverables | Status | CI Cadence |
| --- | --- | --- | --- |
| **Slice 1: Foundation & Trigger Liveness Watchdog** | `testLicense` preload shim (`helpers/test-license.ts`), `upgradeCluster()` cold & rolling cluster swaps (`stack.ts`), `PostgresHelper.cloneDatabase()` (`services/postgres.ts`), `@n8n/upgrade-harness` scaffold, Twin-World runner (`src/runner/`), and Trigger Liveness Watchdog (`src/liveness/` + `src/suites/liveness.upgrade.test.ts`). | Implemented (unit verified; ready for live Docker run) | Every RC |
| **Slice 2: Layer 1 — Core Workflows, Engine & Durable State** | Recursive JSON diff (`src/scenarios/core/diff.ts`), 5 workflow regression builders & oracles (webhook transform, Code error branch `#44333`, static data counter, published-A vs. draft-B split, durable Wait, historical execution readback) + `src/suites/core.upgrade.test.ts`. | Implemented (unit verified; ready for live Docker run) | Every RC |
| **Slice 3: Layer 2 — IAM & Enterprise Continuity** | Enterprise entitlement verification via `/rest/settings`, Team Alpha/Beta project & credential seeding, role allow/deny matrix (`owner`/`admin`/`editor`/`viewer`/`outsider`) in `src/scenarios/iam/` + `src/suites/iam.upgrade.test.ts`. | Implemented (unit verified; SSO/Vault expansion next) | Every RC |
| **Slice 4: Layer 3 — Lived-In Scale & Rolling Load** | Bounded-concurrency synthetic dataset seeder (`SCALE_PROFILES`), continuous background webhook `RollingLoadDriver` with phase metrics & SLO evaluation in `src/scenarios/scale/` + `src/suites/rolling-load.upgrade.test.ts`. | Implemented (unit verified; `@n8n/fault-harness` hookup next) | Every RC + Nightly |
| **Slice 5: Layer 0 — Static Compatibility Gate & CI Matrix** | No-Docker static analyzers in `src/static/` (TypeORM migration safety, node `typeVersion`/default/credential diff, controller RBAC & `@Licensed` diff) + unit tests; GitHub Actions PR/RC/Nightly jump workflows (`N-1`, `N-3`, `N-6 -> RC`). | Analyzers implemented (30/30 tests); CI workflow YAML next | Every PR (L0) + Nightly |

### Slice Execution Details

- **Slice 1** establishes the core contract: any engineer can run `pnpm --filter @n8n/upgrade-harness check:static` in seconds on a PR, or run a live Twin-World comparison between two Docker tags locally and get a structured `PASS` / `UPGRADE_REGRESSION` / `BASELINE_FLAKE` JSON report.
- **Slice 2** unlocks enterprise feature testing without license key management and closes the #1 customer complaint ("active workflows silently stopped firing") via the Trigger Liveness Watchdog.
- **Slice 3** brings full queue-mode parity, validating Redis, BullMQ, worker concurrency, and durable sub-workflow resumption across container swaps.
- **Slice 4** validates zero-downtime enterprise rolling upgrades behind Caddy, combining leader failover assertions with deterministic fault injection at the exact cutover moment.
- **Slice 5** scales state and concurrency so migration lock timeouts, slow backfills, and multi-minor jump bugs (`N-3 -> RC`, `N-6 -> RC`) are caught nightly before customers ever see them.
