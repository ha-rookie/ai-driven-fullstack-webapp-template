# #430 Operations Failure-Safety — original acceptance trace

Scope: Stage 0 P1 cross-cutting operations; **test/local evidence only**. This map does not change the ten original completion criteria in Issue #430, certify a live Provider, or authorize Production recovery. An implementation PR is not merged acceptance evidence.

## Failure matrix

| Failure / decision boundary | Required safe outcome | Existing or scoped executable evidence | Remaining boundary |
| --- | --- | --- | --- |
| Authorization denied, missing safeguards, stale policy, Human Gate | `REJECTED`; no handler call | `tests/operations-execution-guard.test.ts`, `tests/operations-application-service.test.ts` | No real human approval workflow claimed |
| Preview target or correlation mismatch | `CONFLICT`; no handler call | `tests/operations-application-service.test.ts` | No real concurrent Provider transition claimed |
| Handler/Provider uncertainty | `UNKNOWN`; do not blindly retry | `tests/operations-application-service.test.ts`, `tests/integration-event-outbox.test.ts` | Real Provider adapter and external reconciliation not connected |
| Explicit partial/optimistic conflict | Preserve `PARTIAL` / `CONFLICT` | `tests/operations-application-service.test.ts`, `tests/job-recovery-operations.test.ts` | End-to-end compensation not established |
| Privileged admission audit unavailable | `REJECTED` before handler invocation | `tests/operations-application-service.test.ts` (#430 Golden #6 injection) | Local durable admission and monitoring source fault tests accepted (#901); real external outage not tested |
| Outcome audit unavailable after side effect | `UNKNOWN`, including verification; require reconciliation | `tests/operations-application-service.test.ts` (#430 failure injection) | Existing side effect cannot be rolled back merely because Audit failed |
| Recovery checkpoint/Audit corrupted or interrupted | No fabricated success and no resume | `tests/recovery-local-drill.test.ts`, `tests/recovery-plan.test.ts` | Local D1 test fixture only, not real recovery |
| Backup is successful but restore verification fails | Recovery NOT READY, never auto-resume | `tests/recovery-readiness.test.ts`, `tests/recovery-showcase.test.ts` | Real Provider backup/restore verification unobserved |
| Large operations, retries and concurrent transitions | Step-up required; duplicate/unknown outcomes cannot auto-retry | `tests/operations-core.test.ts`, `tests/integration-event-outbox.test.ts` | Cross-slice concurrency and end-to-end idempotency remain to be verified |
| Status/Risk accessibility | Render explicit text/status; color alone cannot carry result | `tests/workhub-operations-overview-api.test.ts` verifies API status projection | Keyboard/screen-reader Browser E2E remains unverified |

## Golden 8 — integration/E2E assignment and gaps

Assignment is a **test destination**, not a declaration of completed E2E coverage. Existing automated tests listed below are mostly Node integration/component tests; formal System Test follows feature completion.

| Golden scenario | Assigned integration / E2E boundary | Evidence now | Not yet proved |
| --- | --- | --- | --- |
| 1. Morning routine | WORKHUB multi-source status, authorized read, source outage | `tests/workhub-operations-overview-api.test.ts` | Authenticated browser walkthrough |
| 2. MISSED Job → Manual Recovery | Job retry gate and durable enqueue/recovery adapter | `tests/job-recovery-operations.test.ts`, `tests/job-operations-api.test.ts` | Real missed schedule to operator completion |
| 3. Stuck Resource → Reconcile | Failure queue / scoped details and correction optimistic conflict | `tests/integration-operations-unified-queue.test.ts`, `tests/data-correction-foundation.test.ts` | Actual stuck resource detector and reconcile handler |
| 4. External Timeout → UNKNOWN → Reconcile | Outbox ambiguous send and Provider receipt observation | `tests/integration-event-outbox.test.ts`, `tests/integration-provider-receipt.test.ts` | Real external receipt / authorized resend |
| 5. Security Finding → Access Correction | Scoped Finding feed, audited resource correlation, authorization | `tests/security-center-api.test.ts`, `tests/audit-log-viewer-api.test.ts` | Real Finding remediation and recheck |
| 6. Audit unavailable → Privileged deny | Privileged Operations Core execution, injection before side effects | `tests/operations-application-service.test.ts` | Local durable route and monitoring source faults accepted; real outage not tested |
| 7. Backup success → Restore Verify failure | Persisted local recovery checkpoint and negative readiness checks | `tests/recovery-local-drill.test.ts`, `tests/recovery-readiness.test.ts` | Real backup and restore Provider |
| 8. Production Recovery → Human Gate → Verify | Recovery steps, human-gated local trace, no automatic resume | `tests/recovery-plan.test.ts`, `tests/recovery-local-drill.test.ts` | Live Production approval/recovery, intentionally not executed |

## #430 acceptance accounting

Issue #430 is Open, original 7/10 on accepted main ab6c896891f8474371caf8fb5b3410cfa73bcb33 (#901 CI 4/4, 1167/1167 and desktop 199/199). Original 1/2/4/5/6/7/9 accepted; 3/8/10 remain open. Audit/Monitoring injection is Local executable evidence, not real external outage certification. Actual Recovery resume, all Slice failure paths and complete Risk/Status surface accounting remain open. No remote DB, migration, Secret, deploy or Cloudflare resource is required.

## #430 actual managed operation durable boundary

Job Retry and Data Correction HTTP execution now inject the existing environment-bound D1DurableAuditStore; controlled/privileged admission is awaited before handler effects, terminal audit failure is UNKNOWN. The admission record is not proof of execution. Job retry requires the reviewed updatedAt/attempt, then existing reopen CAS; Data Correction preserves the bounded request for fingerprinting and consumes the key without success replay for uncertain outcomes, retaining the existing target-version CAS. UI disables immediate uncertain re-submit and requests state/audit reconciliation. UI uncertainty is session-local, not a durable recovery gate; no new provider retry or rollback, store or migration. Local route evidence accepted by #901; external Provider and formal ST remain separate.

## #430 Job Operations single-scope boundary (change contract 7584338565)

`async_job_runs` is environment-scoped, not tenant-scoped. The existing trusted application option `singleScopeSummaryId` is the explicit single-scope opt-in for every Job Operations endpoint (summary, list, retry preview, retry). Preserve authentication and current role/membership checks; after authorization, reject missing or mismatched opt-in with a generic 404 before any Job query, preview, audit admission or mutation. Preserve summary error contract; list/retry use generic `job_operations_unavailable`. Require exactly one bounded `scopeId`; reject malformed/duplicate scope as 400. Never infer target ownership from a caller-selected scope alone. No new schema, multi-tenant mapping, external connection, permission expansion or remote operation. Existing retry CSRF, reviewed generation, CAS and durable Audit remain unchanged. Regression exercises authorized in-scope list/preview, authenticated administrator in another scope, absent opt-in, ambiguous query, insufficient role and no Job lookup/effect on denial. Existing #901 retry fault regression is reused. Acceptance of this incremental change requires existing CI on the new HEAD.

## #430 Job lease observation (change contract 7586195495)

The accepted #902 single-scope boundary remains unchanged (main bc5dd985, CI 3/3, 1170/1170). The bounded authorized Job list reads the existing lease expiry for the same environment. For running rows, valid expiry at or before server observation time yields a separate `POSSIBLY_STUCK` finding; absent or invalid expiry yields `UNKNOWN`; valid future expiry yields `NO_FINDING` (not a health guarantee). Other states are `NOT_APPLICABLE`. The response contains only the bounded observation code, not lease token or raw lease data. Preserve persisted Job state and retry eligibility; the UI uses explicit text and does not enable retry for running rows. Older/unknown response codes are displayed as unknown, never healthy. No new storage, scheduled observer, thresholds, mutation or external adapter. Empty Job list is not proof of NO_WORK or MISSED: those require authoritative schedule/occurrence outcomes outside this slice. Recovery Resume remains blocked pending separate authorized evidence. Original 7/10 remains open; this implements part of #3/#10, not full acceptance.

## #430 Job Retry review and outcome safety (change contract 7586702315)

#903 accepted (main 2849aeac, 1171/1171, desktop 200/200). Job UI must invalidate prior review on list refresh or new preview and prevent concurrent preview/execute. Only a well-formed JOB_RETRY preview for the selected resource/scope and reviewed attempt/time, CONTROLLED_CHANGE/REQUIRE_REASON and nonempty policy version enables the existing reason/confirmation form. Denied/HUMAN_GATE, malformed, stale or unavailable preview leaves no active review; explicit text explains the stop. HTTP success alone is not command success: require matching JOB_RETRY execution target and policy version, SUCCESS and PASSED verification with the same nonempty execution ID. A malformed or unverified response is UNKNOWN; lock immediate resend in the current UI session and ask for state/Audit reconciliation. A verified adapter acknowledgement means the retry command was accepted, NOT that the Job finished. Existing server authorization, CSRF, CAS and audit remain authoritative. No external call or new storage; session-local uncertainty is not durable cross-session recovery. NO_WORK/MISSED still requires a trusted schedule/occurrence outcome source. Original 7/10 remains; formal ST and actual service resume remain gated.
