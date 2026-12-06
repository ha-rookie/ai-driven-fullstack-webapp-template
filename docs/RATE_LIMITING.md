# Rate Limiting Boundary

## Purpose

`RateLimitGuard` is a reusable fixed-window boundary for authentication, re-authentication and other sensitive API operations. It deliberately separates **rate-limit policy** from the **shared counter store** so the Full-stack Template does not pretend that Worker isolate-local memory is a production security boundary.

The baseline provides:

- stable endpoint policy (`endpointId`, `limit`, `windowSeconds`)
- actor or IP subject dimensions
- opaque, versioned storage keys
- allow / reject decisions
- HTTP `429` + `Retry-After` mapping
- safe Audit fields for rejections
- a local-only test store

It does **not** select a production distributed provider.

## Policy and subject

A caller defines a project-specific threshold:

```ts
const policy = {
  endpointId: "auth_login",
  limit: 5,
  windowSeconds: 60,
};
```

`endpointId` is a stable developer-authored identifier, not a raw URL. Do not put path parameters, query strings, user-generated text, tokens or cookies into it.

Each check uses exactly one subject dimension:

```ts
{ kind: "actor", id: userId }
{ kind: "ip", id: trustedClientIp }
```

If a project needs both actor and network controls, evaluate the same Guard twice with the two dimensions and reject if either rejects. This avoids a single `actor+ip` composite bucket that could be bypassed simply by changing one dimension.

Subject IDs must be bounded safe identifiers. The Guard hashes the subject dimension and ID with SHA-256 before building the storage key, so a raw actor ID or IP address is not persisted in the counter key.

## Trusted network identity

The Guard does **not** read `x-forwarded-for`, `CF-Connecting-IP`, Cookie or other request headers itself.

Network identity is a deployment trust-boundary decision. A Cloudflare deployment may decide that a platform-provided client IP header is trusted, while a local/dev environment may inject a synthetic subject. Resolve and validate that identity before calling the Guard.

This prevents the shared primitive from accidentally treating a spoofable application header as security identity.

## Store contract

`RateLimitStore.increment(...)` receives an opaque versioned key plus current/reset timestamps and must return a **positive integer count**.

A production implementation must provide an atomic increment for one storage key. Possible project choices include a Cloudflare-specific binding, Durable Object, external shared datastore, or another design justified by the product and threat model. The generic template intentionally does not select one.

Store failures are propagated. The baseline does not silently choose fail-open or fail-closed because that decision differs by endpoint:

- a login/credential attack boundary may prefer fail-closed
- a lower-risk business endpoint may prefer availability
- some projects may map limiter dependency failure to `503`

Make that decision explicitly at the endpoint composition layer.

## LocalRateLimitStore is not production security

`LocalRateLimitStore` exists for unit/local tests only. It uses an in-process `Map` and opportunistically removes expired buckets.

Do **not** wire it into production Cloudflare Workers. Requests can run in different isolates and regions, so process-local state does not provide a globally consistent rate limit and can create a false sense of protection.

## Fixed-window behavior

The baseline uses fixed windows. A request increments a bucket identified by:

```text
rate-limit:v1:<endpointId>:<subject-kind>:<sha256(subject)>:<window-start-ms>
```

The decision includes:

- `limit`
- `remaining`
- `resetAtEpochSeconds`
- `retryAfterSeconds` on rejection

The project can replace the store implementation later without changing the HTTP/Audit contracts.

## HTTP mapping

`rateLimitRejectionResponse(...)` maps a reject decision to the existing API error envelope:

```json
{
  "error": {
    "code": "rate_limited",
    "message": "Too many requests"
  },
  "requestId": "request-123"
}
```

The response status is `429` and includes a positive integer `Retry-After` header in seconds. Request correlation remains the existing `x-request-id` contract.

## Audit mapping

`rateLimitRejectionAuditFields(...)` returns fields compatible with the existing Audit helper:

- category: `system`
- action: `rate_limit_guard`
- outcome: `failure`
- resourceType: `http_endpoint`
- resourceId: stable `endpointId`
- reason: `actor_rate_limited` or `ip_rate_limited`

For actor subjects, the actor ID may be included for accountability. For IP subjects, the raw IP and storage key are deliberately excluded from Audit. Issue #91 may later connect these fields to a unified Security Rejection Event adapter without changing this Guard's core decision contract.

## Integration example

```ts
const decision = await limiter.check({
  policy: { endpointId: "auth_login", limit: 5, windowSeconds: 60 },
  subject: { kind: "ip", id: trustedClientIp },
});

if (decision.kind === "reject") {
  audit(rateLimitRejectionAuditFields({
    policy: { endpointId: "auth_login", limit: 5, windowSeconds: 60 },
    subject: { kind: "ip", id: trustedClientIp },
  }));
  return rateLimitRejectionResponse(decision, requestId);
}
```

The example assumes `limiter` has a production-safe shared store. The template does not instantiate one by default.

## Out of scope

- Cloudflare WAF/rate limiting rules
- choosing a distributed rate-limit provider
- product-specific thresholds
- CAPTCHA / bot scoring / credential stuffing policy
- complete Security Rejection Event unification
- persistent rate-limit analytics or retention

## Tests

Tests verify actor/IP and endpoint bucket separation, limit/reject behavior, fixed-window reset, local-store expiry cleanup, opaque storage keys, `429 + Retry-After`, safe Audit fields, invalid configuration rejection and store failure propagation. Existing local validation, lint, build and protected-boundary CI remain the integration gate.


## Agent Rate Limit & Quota (#393), Phase 1

Contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/393#issuecomment-7457256892

The server-only createAgentRateLimiter composes the existing RateLimitGuard / RateLimitStore, hash and HTTP rejection mapping. It adds an atomic rolling-quota and concurrency lease store contract rather than a second fixed-window engine. A trusted REST or MCP adapter supplies the current authorized actor, authoritative tenant and registered tool/risk; neither caller headers nor prompt/tool arguments select the identity, quota policy or bucket. The adapter must still enforce #278 authorization, #282 emergency stop, #279 approvals, #281 lifecycle and original idempotency; this contract grants no permission and never retries an effect.

Independent dimensions, each partitioned by the trusted risk class:

- Agent ID aggregates across instances, delegated users, tools and tenants.
- Delegated User ID aggregates across agents and human operations that opt into this same policy. Ordinary human paths are not automatically wired.
- Service ID is a separate reusable subject.
- Tenant ID aggregates actors and tools within the tenant.
- Tool ID aggregates actors within a tenant and registered tool.

Opaque SHA-256 keys use versioned tuples, not raw IDs or credentials. A trusted registry supplies immutable policy thresholds for every configured risk; unconfigured risk fails closed. Risk classes are separate buckets, not interchangeable client options. Production policy changes, cross-risk shared budgets, dynamic administration, billing and token metering are not included. Limits in tests are synthetic, not recommended production defaults.

**Burst** reuses existing fixed-window atomic increment. Each admitted attempt consumes all checked dimensions, sequentially; if a later dimension rejects, earlier burst counts remain consumed. Retries are new attempts, no refund and no automatic retry. Fixed windows permit bursts around the boundary; do not describe them as exact rolling windows.

**Rolling quota** counts successful reservations in the previous configured interval (not provider tokens or actual billable units). The shared adapter checks every bucket and reserves all or none in one atomic acquire with the concurrency decision. At time t an event expires exactly at its recorded expiry; releasing a lease does not refund usage. Rejected rolling/concurrency acquire creates no reservation. Retention is bounded by configured window. Changing a policy in live operation needs explicit state/retention transition design; Phase 1 uses one stable policy for a store/risk namespace.

**Concurrency** reserves one slot per applicable dimension and returns a server-generated opaque lease, with owner binding and bounded expiry (1–300 seconds). Release is owner-checked and idempotent, not exposed to clients. Expiry is recovery for abandoned work, not termination of a running effect; a runtime adapter must bound work to the lease deadline or keep uncertain work fenced. No assertion of distributed concurrency or strict maximum in-flight effects after an uncooperative runtime exceeds a lease. Do not replay an uncertain mutation.

Provider-neutral AgentQuotaStore extends RateLimitStore. Shared adapters must implement atomic all-dimension acquire, owner-checked release, correct time/order, and reject invalid/unavailable state. LocalAgentQuotaStore is deterministic single-isolate Local/Test only and refuses Preview/Production construction; it is not a deployed shared limiter. It prunes expired rolling events and leases, rejects clock regression and caps retained rolling events/leases; existing burst memory behavior is inherited. A persistent shared adapter is the next implementation slice, not a second administration plane. Cloudflare mapping is possible through the contract, not implemented or activated.

Exceeded burst/quota/concurrency decisions reuse existing 429 and positive Retry-After. Retry-After is the earliest relevant expiry/window bound, not a guarantee the next attempt succeeds. Store/config/clock failures and malformed responses yield unavailable (trusted adapter maps 503); do not fail open. The existing Audit event helper encodes the bounded dimension and limit kind in a fixed action (e.g. rate_limit_guard.user.quota) and uses the existing allowlisted reason rate_limited plus #280 actor/tool/risk/error metadata, never the lease/bucket key or raw input. Durable append on actual rejection is required in the integration slice before reporting a successful throttle response. No new audit store. MCP transport #273 and metering #394 are separate.

Phase 1 provides executable provider-neutral contracts and deterministic Local/Test adapter/tests. Actual REST admission, shared Local persistence, effect/deadline control, durable audit, and real Workerd proof remain Phase 2. No remote environment, production rules, real provider, payment, delivery or export changes.


## Phase 2 — Local shared D1 enforcement

Contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/393#issuecomment-7458370556

The existing RateLimitStore increment contract now has a Local/Test D1 adapter for AI-only bucket keys. Migration 0046 adds two enforcement tables, not audit history or a billing ledger. An opaque reservation row contains the set of independent bucket hashes and bounded quota/lease deadlines. A single conditional INSERT checks all rolling counts and active leases in the same SQLite writer statement; rejection inserts no reservation. Separate adapter instances share the same D1 state. Released reservations retain their quota count until expiry, then are pruned. Burst attempts use an atomic UPSERT and expired rows are pruned. A capacity bound rejects new rows rather than silently evicting active records. SQL clock is authoritative for retention and a request clock skew over five seconds fails closed. This Local reference uses stable policies and bounded test capacity; distributed time guarantees, production throughput sizing, index/partition optimization and policy migration are not claimed. No Remote D1 or production rule changes.

The trusted Local REST composition acquires one lease at the existing post-authorization / emergency-stop gate, before task/proposal insert, approval binding, execution release/claim, and initial inquiry processing. Nested Task→Approval callbacks re-use the same lease and check identity, tenant and deadline at every existing effect gate. Local provider invocation and result publication recheck deadline; existing provider timeout and stop checks remain authoritative. Task query/detail/cancel/expire and human decisions retain existing auth and operation-mode rules, do not consume execution slots, and cannot bypass execution gating. Risk comes from the fixed route/tool mapping. The ordinary human routes are not opted in. Local synthetic read agent quota is eight successful reservations per 60 seconds, burst 16 per 10 seconds; write agent quota 64 per 60 seconds, burst 64; both concurrency two, deadline 30 seconds. Shared user/tenant/tool caps are fixed synthetic test policy, not recommended production limits. Retries are counted when they reach admission; existing idempotency/conflict checks and no automatic mutation replay remain.

A lease deadline is not an interrupt or an atomic DB commit deadline. A settled response releases only its own slot; an unknown write outcome or unsettled execution retains the slot, even past deadline. The D1 adapter deliberately refuses a new reservation on any matching expired unresolved lease (503), unlike the purely deterministic test adapter that models expiry recovery. No Promise.race that releases ongoing business effects. A known-settled owner can release after expiry; recovery of abandoned/unknown leases requires durable reconciliation with the existing job/approval state, not an automatic expiry-based release. That operator recovery workflow is not implemented in this slice. This conservative choice can block related agents/users/tenant/tool until reconciliation; no claim of strict cancellation or production availability. No client-facing lease token or reset endpoint.

The existing audit sink must append the bounded quota rejection event before 429 is returned; failure gives 503 with no effect admitted. Existing classification/approval/task audit remains intact. The shared core policy interface is transport-neutral, and the Local REST adapter uses it; actual MCP transport remains #273, not enabled by this implementation. The original MCP/REST criterion needs evidence of a reusable transport adapter boundary; do not treat missing transport as a tested MCP call. SQLite shared-store tests and real Workerd REST quota/rejection audit, audit failure and human continuity E2E require successful CI and normal merge. No new audit store, real external provider, charge, actual delivery or Export.


## Phase 3 — terminal-evidence reconciliation and transport-neutral session

Contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/393#issuecomment-7459258347

Local-only additive migration 0047 extends the existing reservation table, not a new state or audit store. Before an authorized execute request releases a Task or claims an Approval, the same quota session binds the opaque reservation to the exact authoritative execution ID and expected revision. The SQL bind checks the current environment, owner agent/instance/client/delegated user, scope, fixed registered tool/action, current expected revision and eligible state. The reference cannot be replaced. Non-execute admissions and old Phase2 reservations have no execution reference. Binding failure occurs before effects and fails closed.

Existing Local system_admin management API GET /api/admin/ai-control?quota=unresolved returns at most 25 expired unresolved items (recoverable first); no owner hash, bucket hashes, credential or payload. PATCH accepts exactly key=quota_reconcile, leaseId, expectedExpiresAtMs, targetEnvironment=local, reason, with existing human session, role, CSRF, normal operation mode. The authoritative SQL release condition requires expired, unreleased exact ID/deadline and either an executed approval at expected revision+2 or a released task at expected revision+1 with matching job ID, idempotency key, payload fingerprint, completed job and cleared job lease, and matching executed linked approval. A terminal successful effect, not mere age or a caller assertion, is the evidence. Update and existing Durable Audit receipt share the same D1 batch; audit failure aborts release. Stale/mismatched, active, missing, unbound, failed/unknown or otherwise unproven execution remains held. No force release, reset, job/approval state mutation, automatic recovery or replay. Failed reconciliation returns 503; reload authoritative state. Operator recovery of genuinely unknown outcomes or unbound leases is not solved by this feature. No claim that lease expiry cancels running code.

createLocalAgentQuotaSession is the shared typed admission/deadline/settlement boundary. It is independent of HTTP Response, uses the same fixed registered tool/risk mapping, D1 counter/reservation state and durable rejection audit for every trusted adapter; the REST wrapper only converts typed admission errors to HTTP. A future MCP adapter can use the session directly and translate its typed rejection without introducing a new quota namespace or policy. A request has one session and calls enter sequentially at authorized gates; it must retain existing #278/#282 and one-use execution guarantees. Tests alternate two trusted caller contexts against the same persisted buckets and exercise existing REST through actual Workerd. No actual MCP transport invocation, registration or enablement in this slice (#273 separate).

SQLite contract tests exercise exact owner binding, stale deadline, nonterminal denial, terminal proof, role and audit rollback, and shared-policy admission. Real Workerd test injects a release failure after an actual approved Task succeeds, confirms the existing job state, then uses the existing admin API to reconcile its synthetic expired lease without replay. Requires CI success before acceptance. No Remote D1, real environment changes, external provider, billing, delivery or export.
