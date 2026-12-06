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
