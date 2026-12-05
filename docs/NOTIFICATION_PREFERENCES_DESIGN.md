# Notification Preferences Foundation (#293)

## Responsibility and baseline

Recipient preferences are not notification generation, persistence of notification records, recipient address resolution, or delivery execution. #285 and #286 retain their domain/source responsibilities; #258 consumes the resolved channel decision, not the preference record. No delivery attempt or failure can modify a preference. Policy is supplied by the project, not by a user request. Existing #288 ownership/environment and CAS conventions are reused without adding a collection to its locale/timezone/theme record. The category registry carries labelKey for #289; UI later reuses #49/#290 and conflict recovery #155.

## Phase 1 contract

Core is pure TypeScript without runtime provider, WORKHUB names, database, network, clock, or frontend dependency. Baseline channel vocabulary matches #286: in_app, email. Registry: 1–32 unique category keys, explicit allowed/mandatory/default channels, subset constraints, and digestAllowed/quietHoursAllowed capabilities. Empty allowed channels are invalid. Category identifiers and localization keys are bounded ASCII identifiers; reserved prototype names are rejected. Defaults are enabled channels (others disabled); mandatory need not appear in defaults because policy wins. Unknown keys and malformed policy fail explicitly, not as a normal suppressed decision.

Preference values contain global channels and category-specific channels, each boolean or null (inherit). Explicit false is different from unset. Strict bounded JSON objects, no unknown channels/category/fields, no addresses, source payloads, tokens or device IDs. Reject attempts to write false for mandatory category channels or to enable forbidden category channels; global false remains valid and cannot suppress mandatory categories. Full stored snapshots may contain previously valid now-mandatory false or now-forbidden true; resolver still enforces current policy. Unknown retired categories produce an explicit validation error until a later explicit reconciliation policy is implemented; never silently drop all notification decisions. Runtime environment and owner match trusted caller scope. Version starts at 1 for persisted records; expectedVersion 0 means absent record, positive versions compare-and-swap, no unconditional overwrite. Phase1 defines store interface and pure update planner; Phase2 implements durable CAS. No actual CAS storage claimed in Phase1.

Resolution order per channel:
1. Not allowed by current registry => disabled, policy_forbidden.
2. Mandatory => immediate, mandatory.
3. Non-null category choice => immediate/disabled, category.
4. Non-null global choice => immediate/disabled, global.
5. Project default => immediate/disabled, project_default.

A decision includes category, channel, mode, source; mandatory is always immediate, independent of stale user preference. Missing/invalid scope, unknown category, invalid stored record or invalid policy throws a typed validation error; callers must treat as unresolved, never substitute an all-disabled result or send on an arbitrary channel. A missing record is a normal default, not a storage failure; adapter failure must not be converted to null. Resolve many categories from a single validated owner snapshot and current policy, bounded 32, no repeated DB fetch per notification. Cache, if later added, cannot weaken current mandatory policy.

## Timing extensions

Baseline immediate/disabled only. Registry flags reserve extension points, not enabled delivery modes. Digest and quiet hours values are rejected by schema v1. Later version can use #51 and #288 resolved timezone (never duplicate timezone storage), explicitly define DST/overnight intervals and mandatory bypass. No scheduler, outbox, email, real dispatch, remote resources or Cron changes.

## Planned slices and acceptance

- Phase1: strict model, resolver, pure version/patch planner and unit tests; mandatory/optional/precedence/invalid state, immutable projections, ownership.
- Phase2: separate D1 record, bounded JSON, atomic versioned write and Local D1 tests, no remote migration.
- Phase3: authenticated owner API, Session/CSRF/Operation Mode, safe errors, policy decision adapter with existing notification sources; no actual email.
- Phase4: settings UI, i18n/theme/accessibility, cross-context persistence, local optional vs mandatory scenario and request budget.
- Original 15 Validation + 11 Completion conditions remain authoritative. #850/#851/#828 separate; no scope expansion.

## Phase 2 durable adapter

Migration 0041 creates a separate owner/environment record with FK cascade, schemaVersion 1, safe positive integer version, bounded JSON objects (16,384 characters each), and canonical UTC timestamp validated at the adapter. No notification, email address, delivery attempt, or timezone data is copied.

The adapter binds a validated immutable trusted project policy at construction; update rejects policy mismatch. Read returns null only for a missing row, validates returned owner/environment and full schema, rejects malformed/unknown stored values rather than silently using defaults. Validation exceptions do not include stored content. Before asynchronous IO, snapshot scope, version, patch and policy. Plan against the current row, then use a single INSERT ON CONFLICT DO NOTHING (expectedVersion zero) or UPDATE WHERE owner/environment/version/schemaVersion match. Only success and exactly one affected row return the planned record, with no second read that could mix versions. Zero affected rows is conflict, any other result or dependency failure is unavailable; no automatic retry. A trigger abort leaves all fields unchanged. No lost-update or write success claim on an ambiguous result. Caller must re-fetch before a new attempt. Clock regression fails closed.

SQLite fixture tests and actual isolated local workerd D1 test cover concurrent creates/updates, owner/environment separation, stale versions, inheritance and sibling preservation, corrupt stored values, mandatory-off rejection, FK and atomic failure. Actual Local D1 script runs in existing validate:local:core and validate:local with persist:false and remoteBindings:false. Migration declaration remote-approval-required is not execution approval. No remote binding, deployment, scheduler, delivery, API or UI in this slice.

## Phase 3 authenticated API and delivery decision boundary

GET/PATCH /api/me/notification-preferences is mounted beside the existing /api/me/preferences route. The trusted active application session determines owner; existing runtime environment resolution, OperationModeGuard, CSRF and current WORKHUB scope membership are reused. No query parameters or client-provided owner/environment/policy. PATCH accepts exactly {expectedVersion,patch}, body <=16384 bytes, positive safe persisted versions and zero for absence. Both methods return no-store public {schemaVersion,version,updatedAt,values,policy,decisions}; scope identifiers are never projected. Invalid body 400/413/415, invalid patch 422, stale CAS 409, unauthorized 401/403, store/policy/environment failure 503. Stored invalid values never become defaults or a user input validation error. Mutation returns the committed planned snapshot. No automatic retry or delivery on preference update.

WORKHUB injects workflow/announcement/security/system registry (not hardcoded in core). Both baseline channels are supported; optional email defaults off, security is mandatory on both. Category keys are explicit source policy, not inferred from arbitrary severity or text. Announcement content and audience/visibility remain #285 responsibilities; no source or notification generation changes. Existing #286 owner-scoped notification list returns its existing items unchanged plus deliveryPreference projection with category decisions and explicit ready/unavailable. One snapshot read for up to 50 current owner/environment notification records; empty batch needs no preference read; unknown category, foreign record or dependency error returns unavailable, not disabled. Membership failure disables the sidecar, not the preexisting domain list. Read/archive/count and source creation are unchanged. No notifications are removed by preference. No per-item DB read, no cache that can weaken mandatory. 

A transport-neutral eligibility function accepts the decision projection and channel, returning eligible/disabled/unresolved. The #258 email adapter contract is unchanged. The consumer must pass only eligible decisions to the existing transport, resolving recipient addresses independently; eligibility is not a delivery receipt, and unknown is not suppression. No provider is invoked by this implementation, no real or test email send, scheduler, dispatch job or delivery-history mutation. Unit acceptance uses existing real local SQL notification generation from workflow.return, a synthetic mandatory security source, and a mock transport eligibility consumer. Phase4 owns UI, cross-context and full acceptance. 
