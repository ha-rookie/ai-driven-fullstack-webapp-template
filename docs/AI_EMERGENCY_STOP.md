# AI Administration & Emergency Stop (#282)

Phase 1 contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/282#issuecomment-7455209786
Reuse Gate #319: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/282#issuecomment-5976529760

## Control boundary

Reuse RuntimeConfigReader, EnvironmentFeatureFlagProvider, #278 Actor Guard and current registry state, #43 OperationModeGuard, #44/#280 Audit, #279 Approval and #281 Task lifecycle. No second flag engine, admin plane, operation mode engine or audit store. This slice adds a server-only policy for the existing Local/Test synthetic tools; no new public routes or remotely enabled feature. Only registered tool/action/mode combinations are accepted. The policy must not be called with client-selected control identifiers or stages. The trusted caller must use the same request/target/dependencies on each recheck and retain the existing service authorization, mutation, revision, approval and idempotency boundaries.

Fixed environment-scoped flag keys: ai_global, ai_tool_example_rename, ai_tool_inquiry_classify, ai_provider_local_score. Use existing FEATURE_FLAG__LOCAL__... or FEATURE_FLAG__TEST__... settings contract. Missing defaults true only in Local/Test to preserve current synthetic reference; blank or invalid configured values fail closed. Preview/Production/unknown environment never enables this local control. No fallback between environments. Existing authoritative agent/instance/client/user status, consent, credential expiry and intersected grants/membership/resource access are evaluated through Actor Guard each time; no duplicate agent status store. Settings are server-owned and reevaluated on every boundary check, not cached decisions. Phase 1 does not mutate any actual configuration.

## Stages

* start: new proposal or task admission, and initial classification admission; requires global and registered tool enabled.
* execute: approved/read task release, proposal execution and recheck just before effect; requires global and tool enabled. An earlier allow is not an execution permit.
* provider_invoke / provider_publish: only for local inquiry classifier, requires global, tool and registered provider enabled. If provider is stopped, do not call it or publish its result; use deterministic rule or audited no_decision in the surrounding service. No automatic fallback provider.
* inspect / cleanup: existing rename task inspection and cancel/expire only; independent of AI flags, but still require current agent authorization and Operation Mode. No execution or release through cleanup. Human approval list/reject remains on existing human path (not agent control); ordinary human business routes must not consult AI flags. Disabled/revoked agent cannot bypass identity rules for cleanup; authorized operator/human workflow remains separate.
* OperationModeGuard still applies, including read-only blocking POST and maintenance blocking all requests. Unknown stage/tool or dependency failure is denied. The result is advisory to the trusted service boundary, not a reusable token.

## Stopping running and waiting tasks

No automatic cancellation of a business mutation that may already have committed. Check at admission, release, job invocation, mutation boundary and provider-result publication. A running request that observes a stop before its next guarded step must not start that step. Already committed work is not rolled back by a stop; uncertain execution follows existing terminal/unknown handling and never auto-retries. Waiting approvals remain waiting or expire/cancel according to existing lifecycle; approval is not permission to bypass a stop. Resume permits only new, explicitly authorized attempts under current state, approval/expiry and revision checks, never replay of released/unknown jobs. Provider results obtained before stop observation are discarded rather than returned after a denied recheck. A check alone does not guarantee atomic stop-versus-commit across independent transactions; the following integration slice must define the final durable guard and concurrency semantics before accepting no-new-start in real runtime.

## Acceptance / next integration

Phase 1 implements reusable policy and contract tests, not live stop/resume. The subsequent functional slice connects existing Local API and service boundaries (#279/#281/#283), extends existing administration/config persistence as needed (do not create a second control plane), implements audited stop/resume with authorization, version/reason/actor/time, and proves actual Workerd same-runtime stop/resume and ordinary business continuity. A static setting or pure contract test is not proof of live stopping. No Remote D1, real environment config changes, real provider, charges, delivery, Export or new audit store. MCP transport and conditional supplemental requirements remain separate (#273); original nine criteria remain unchanged.

## Phase 2 — wired Local execution boundaries

Contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/282#issuecomment-7456076284

The three existing Local routes construct the common control from fixed environment-scoped settings, never request parameters. The task service checks admission immediately before insert, binding, release and job handler; the approval service checks proposal insert, claim and effect, including immediately before the rename adapter's mutation call. Rechecks compare the current full agent identity to the previously authorized owner. Human approval decisions and task inspection/cleanup retain existing permissions and operation-mode checks independently of AI flags. The inquiry route checks start, wraps the provider's invocation and rejects publication after a denied provider check; provider-only stop yields audited no_decision. No automatic fallback or replay. Static configuration is not live audited stop/resume. These checks are not atomic with a concurrent persisted stop and commit; durable control and atomic admission/effect fence are Phase 3, not accepted here. No actual config or environment change.
