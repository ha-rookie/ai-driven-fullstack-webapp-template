# Agent Task Lifecycle (#281)

## Phase 1 — server-only reference

Reuse #51 Async Job Foundation. The Agent Task holds application-issued taskId, runId (the #51 jobId), immutable requester/agent/client/instance, target scope/resource, registered tool/action, initial correlation ID, expiry and a hashed submission key. No prompts, responses, credentials, arbitrary error message or provider job ID are stored.

The metadata store is scoped to one environment. InMemoryAgentTaskStore is a local/test adapter only; durable metadata and atomic persistence follow in Phase 2. A duplicate submission from the same authenticated actor and environment returns the existing task; a changed target/definition conflicts. The #51 envelope fingerprint binds only the explicit safe DTO. Its job state remains the sole execution/attempt authority.

| Agent Task status | Source |
|---|---|
| queued | ready or released with no job record; #51 pending/retrying |
| waiting_approval | write definition admitted but not released |
| running | #51 running |
| completed | #51 completed |
| failed | #51 failed/dead_letter |
| cancelled | explicit pre-release cancellation |
| expired | explicit pre-release expiry at/after the deadline |

Metadata CAS admits only one release. Cancellation/expiry is permitted only before release; a released task with no job record is unresolved, not proof of dispatch or completion. No automatic resume/recovery, no claim that an in-flight handler was stopped. Job lease expiry is not business cancellation. Retry attempts are derived from #51, not a second scheduler. Phase 1 uses maxAttempts=1 and only a registered read handler; future write execution must use #279 approval, operation mode and #38 business idempotency. A waiting write task cannot execute or resume through this service.

All public service entry points require current #278 Actor Guard authorization and exact original agent ownership, including scope/resource and registered action. The read handler checks current authorization again after claim. No HTTP route is exposed yet; the service is trusted server composition, not a client command executor. #280 existing Audit logger projects the task stage with task/run and trusted agent metadata; generic error categories only. Baseline audit is best effort, not atomic durable audit; Phase 2 addresses persistence and evidence. No new audit store.

Local/test only. No queue publisher/binding, Cron, remote resources, real delivery, external provider, export, new dependency or generic job engine. Phase 2 adds Local D1 metadata, authoritative approval and business-idempotency integration. Phase 3 adds bounded authorized query/detail and real Workerd E2E. Do not mark those as implemented.

## Phase 2 — durable approved reference

Migration 0044 holds explicit immutable task metadata and an optional one-to-one approval link. #51 D1 job state remains authoritative for execution. Local/test composition only. Link an existing pending/approved proposal with identical actor, requester, scope, resource, tool and action; the task never copies proposal content. A release is CAS guarded by the current approved proposal, then #279 independently checks the human workflow, authorization, operation mode, target version, expiry and one-use claim. The existing rename adapter reserves #38 idempotency and performs business CAS. No automatic retry. Pre-release cancellation/expiry does not cancel the independent approval proposal; the existing direct approval path is unchanged. No claim of distributed atomicity. If job/approval/audit completion is uncertain, do not replay; reconcile the authoritative records. The existing #44 sink records bounded task and approval events, including the linked proposal identifier. Required audit append occurs after the operation; an append failure is not proof that a business mutation rolled back. HTTP API and actual Workerd E2E remain Phase3.

## Phase 3 — Local HTTP reference

`/api/local/agent-tasks` is a localhost-only Workhub demo reference, with explicit local runtime and existing registered bearer authentication. Cookies cannot be used or mixed with bearer. All endpoints use current actor/credential/consent/grants and the existing authoritative role/resource scope checks. The fixed registered action is the existing approved rename; query permission is conservatively the same grant, not a new broad read role. Query requires exact scopeId and resourceId, optional limit 1–25 (default 20), optional after taskId; SQL filters exact environment, agent, instance, client, delegated requester, scope, target and registered action. Ascending taskId keyset order, no count; cursor is a position only, not authority. Each candidate is reauthorized before projection; revoked permission fails closed. GET detail returns only the safe Task view. Missing and foreign tasks share 403; query cannot enumerate other owners. No token, proposal params, envelope, fingerprint or raw payload in responses. No-store throughout.

POST collection creates a task (scopeId/resourceId/submissionKey); POST /:id/bind accepts expectedRevision/approvalId; /:id/execute, /cancel, /expire accept expectedRevision only. Operation Mode gates all requests; existing human approval decision route remains the sole decision authority. No generic resume, external delivery, automatic retry, remote access or production activation. An execution result with failed status is a terminal task projection, not a successful business result. Uncertain audit persistence returns 503; query state before any action; never replay automatically. Contract and actual Workerd tests use synthetic local fixtures only.
