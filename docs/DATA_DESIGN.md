# Data Design

## Purpose

Define the D1-specific persistence baseline added by this Full-stack Template. Product-domain schema and production data operations remain explicit later decisions. Authentication persistence is introduced by Issue #9, authorization persistence by Issue #11, runtime-integrity persistence by Issue #13, and protected-boundary scope binding by Issue #17.

## D1 binding

The Worker receives a `DB: D1Database` binding.

`wrangler.jsonc` contains safe placeholder IDs only. Before any Preview or Production deployment, replace the placeholder database names and IDs with resources created for that environment.

Preview and Production must use separate D1 resources. Do not point Preview at Production data.

## Local-first validation

Database development and CI use Local D1 first:

```text
npm run db:migrate:local
npm run db:verify:local
```

The baseline CI must not apply migrations to remote D1 resources. This avoids consuming shared quotas and prevents CI from mutating Preview or Production data.

## Migration policy

Schema changes are represented by ordered SQL files under `migrations/`.

- add schema changes through a new numbered migration
- do not rewrite already-applied production migrations to change history
- do not rely on manual schema edits as the repository source of truth
- validate migrations locally before any deliberate remote application

## Core example resource

`migrations/0001_core.sql` creates a deliberately neutral `example_resources` table:

```text
example_resources
  id
  name
  created_at
  updated_at
```

Its purpose is to prove the migration path and provide a target for later persistence, API, authorization, and concurrency examples without introducing product-specific domain language.

## Authentication data

`migrations/0002_auth_foundation.sql` adds only the data required for provider-independent identity and application sessions:

```text
users
external_identities
application_sessions
```

Rules:

- external provider subjects map to internal `users.id`
- provider subjects are unique within a provider
- application sessions reference internal users
- only a SHA-256 session token hash is stored in D1
- raw session tokens are never persisted
- session rows carry explicit expiry and optional revocation timestamps
- foreign keys cascade identity/session cleanup when an internal user is deleted

## Authorization data

`migrations/0003_authorization_foundation.sql` adds generic resource scopes and memberships:

```text
resource_scopes
scope_memberships
```

Rules:

- a user may have at most one membership row per resource scope
- membership role must be a non-empty string
- role vocabulary is not fixed by the database
- memberships reference both an internal user and a resource scope
- deleting a user or scope cascades its memberships
- indexes support lookup by user/scope and scope/role

The authorization migration intentionally does **not** add a global administrator role, permission table, ABAC attributes, or product-specific scope names.

## Runtime Integrity data

`migrations/0004_runtime_integrity.sql` upgrades the neutral example resource into an executable concurrency/state-integrity example:

```text
example_resources
  ...
  status   draft | active | finalized
  version  >= 1

example_resource_changes
  resource_id
  version
  change_kind
  from_status
  to_status
  created_at
```

Rules:

- existing rows start in `draft` at version `1`
- each successful mutation increments the resource version
- status is constrained to the example state machine vocabulary
- change rows reference the resource and are unique per resource/version
- rename changes do not carry status fields
- status-transition changes must carry valid from/to states
- deleting a resource cascades its example change history

Application code still performs explicit optimistic-concurrency and transition checks. Database constraints are complementary and must not be replaced by UI-only validation.

Detailed behavior is defined in `docs/RUNTIME_INTEGRITY.md`.

## Protected boundary scope binding

`migrations/0005_protected_boundary.sql` connects the neutral resource to generic authorization scopes without rewriting earlier migration history:

```text
example_resources
       ↓ 1:1
example_resource_scope_bindings
       ↓
resource_scopes
```

Rules:

- each example resource may bind to at most one scope
- a binding must reference an existing example resource and scope
- deleting the resource or scope cascades the binding
- an unbound resource is not exposed through the protected Example API
- the sample binding exists to demonstrate boundary composition, not to prescribe every project's schema

A project whose resource is inherently scoped may put `scope_id` directly on that domain table instead of retaining the bridge table.

Detailed protected-boundary behavior is defined in `docs/BOUNDARY_TESTING.md`.

## Performance access-path example

`migrations/0006_performance_capacity.sql` adds one example index that corresponds to a representative business-list workload:

```text
idx_example_resources_status_updated
  (status, updated_at DESC, id DESC)
```

The Local performance smoke verifies this index is actually selected for the status-page query with `EXPLAIN QUERY PLAN`.

This migration demonstrates the rule that an index should have a known access pattern behind it. Product projects should not accumulate indexes by copying the Template mechanically; they should replace or extend them according to real query shapes and data distribution.

Detailed workload and measurement rules are defined in `docs/PERFORMANCE_CAPACITY.md`.

## Schema verification

Local validation verifies these baseline tables:

- `example_resources`
- `example_resource_changes`
- `example_resource_scope_bindings`
- `users`
- `external_identities`
- `application_sessions`
- `resource_scopes`
- `scope_memberships`

CI also verifies that `example_resources` contains the `status` and `version` columns after all numbered migrations are applied.

Performance CI additionally verifies indexed access paths by executing the representative workload against Local D1. It does not use a fixed Local-runner latency as a schema-quality criterion.

## Health checks

`GET /api/health` stays independent of D1 and reports only that the Worker runtime is reachable.

`GET /api/health/database` performs a minimal `SELECT 1` through the D1 binding. It returns `200` when the binding is usable and `503` when it is unavailable. It does not expose database identifiers, SQL errors, schema details, or application data.

## Environment boundary

`migrations/0015_operation_modes.sql` adds the environment-keyed `operation_modes` table. It stores mode, version and latest update metadata without seeding a default state. See [Operation Mode Store](OPERATION_MODE.md) for explicit initialization and fail-safe behavior. Resource-level Preview / Production isolation is still mandatory.

```text
Local
  └─ isolated D1 state used by developer/CI

Preview
  └─ dedicated Preview D1 resource

Production
  └─ dedicated Production D1 resource
```

Remote migration, performance benchmark, backup/recovery rehearsal, and quota-sensitive operations are intentionally outside the baseline and must be deliberate operations.

## Recovery boundary

Issue #19 adds operational recovery guardrails without changing the application schema.

- PR CI remains Local D1 only and performs no Time Travel API call
- Preview recovery rehearsal is a separate Human-triggered workflow
- Preview and Production database IDs must be configured, non-placeholder, and different before the rehearsal can run
- the rehearsal may mutate and restore Preview only
- Production restore is documented as an incident Human Gate and is not implemented as a workflow
- application-code rollback and persistent-data restore are separate decisions
- a successful migration followed by a logical schema/data defect may require a confirmed pre-migration restore point rather than code rollback alone
- project RPO/RTO targets are operational requirements, not constants embedded in this Template

Detailed procedures are defined in `docs/RECOVERY_OPERATIONS.md`.

## Performance / capacity boundary

Issue #21 adds a Local-first benchmark harness and a separate manual Preview capacity workflow.

- required PR CI benchmarks Local D1 only
- the Local fixture uses a reserved `__perf_template_` prefix and is cleaned before/after execution
- required CI gates expected indexed query plans, not an arbitrary absolute millisecond threshold
- SQL execution milliseconds and Wrangler CLI wall milliseconds are reported separately
- D1 rows read/written are recorded when metadata exposes them
- remote Preview benchmark requires explicit `BENCHMARK_PREVIEW` confirmation
- placeholder IDs and Preview=Production configurations fail closed
- no Production target mode is provided
- remote performance testing is an External Resource Budget decision and is not scheduled or run for every PR

Detailed procedures are defined in `docs/PERFORMANCE_CAPACITY.md`.

## Personalization storage (#292)

Migration 0040 creates owner/environment scoped Favorites, Pinned placement aggregates and Recent records. Atomic count/unique constraints, placement CAS and bounded history are specified in [PERSONALIZATION_DESIGN.md](PERSONALIZATION_DESIGN.md). These tables store opaque references only. Local D1 tests apply the migration; no remote application or scheduled cleanup is authorized by this change.

## Agent approval persistence (#279)

Migration 0043 adds environment-scoped immutable proposal snapshots, workflow binding, revision/state CAS and terminal execution claims. See AUTHORIZATION_DESIGN.md. Local-first; remote application remains separately gated.

Migration 0044 adds immutable environment-scoped Agent Task metadata, unique task/run/submission/approval references and CAS gates. Execution state remains in existing async_job_runs; proposal contents remain in agent_approval_proposals. See [AGENT_TASK_LIFECYCLE.md](AGENT_TASK_LIFECYCLE.md). Local/test composition only; no remote migration authorized.
