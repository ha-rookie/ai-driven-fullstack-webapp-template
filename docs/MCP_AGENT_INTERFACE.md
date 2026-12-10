# Optional MCP Agent Interface

Issue #273, Phase 1 change contract:
https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/273#issuecomment-7465523501

MCP is an optional transport adapter, not a new authorization or application layer.
The SDK owns protocol framing, negotiation, transport and schema machinery.
The official v2 server SDK (2.4.0 candidate) supports web-standard per-request HTTP
via createMcpHandler. Existing client SDK 2.4.0 is a dev dependency. The server
dependency, verified lockfile and Workerd compatibility are pending; no handcrafted
JSON-RPC, new public route or dependency change is included in this slice.

The server-owned Local reference catalog exposes one nonmutating tool,
workhub.inquiry.classify, version 1. Input is the exact existing triage contract;
output is the existing bounded DecisionResult (not an operation authorization).
No Resource or Prompt capability, dynamic arbitrary tool registration, external
provider, write or destructive operation. Catalog metadata is not a permission
token. Scope is fixed by composition, not derived from client claims. Discovery
requires current registered bearer identity, client/credential and agent grants,
egress permission and current delegated membership/role. No resource is fetched
during listing; every actual call rechecks discovery and the existing full
resource authorization, operation mode, emergency stop, quota, audit and usage
boundaries. A tool can remain discoverable during an operational stop, but
cannot execute. No raw credential, free-form input or result is written to audit
by the catalog. Unknown or unauthorized tool names receive the same generic
denial; errors use fixed categories. No adapter-layer duplicate business
metering, no automatic replay after an unconfirmed response.

The catalog is server-only and unmounted. Its reference boundary requires
explicit Local runtime and WORKHUB_MCP_ENABLED=true, the fixed loopback MCP path,
POST, no cookie/query, and absent or exact same-origin Origin. No actual runtime
setting is changed. Existing REST remains independent of the MCP flag.
The same triage execution function is used by both REST and the catalog;
the SDK adapter will map structured results without implementing business logic.
Discovery transport admission, real MCP tools/list and tools/call, SDK
interoperability, real Host/AS, and optional Write/Approval remain subsequent
acceptance gates. No production, remote D1, credentials, billing, export or delivery.

## Phase 2: HTTP transport

Change contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/273#issuecomment-7465811495

Pin official server SDK 2.4.0 (Apache-2.0), with published package metadata and integrity from the official servers repository lockfile blob c0812b5dbc3c6d4e26222a7be85be4e2e8c5bf93. Reuse identical core/zod dependencies; npm ci must independently verify the downloaded artifacts. The server SDK owns the HTTP protocol and both modern and stateless legacy framing. Mount only /api/local/mcp, explicitly enabled in Local, with a fresh authorized tool list and fresh server per request, strict loopback Host/Origin, bearer-only and bounded 65536-byte SDK body. No session state, credentials or remote changes. Use existing input/output schema through SDK fromJsonSchema; actual invocation repeats the catalog authorization and shared service guard. No raw request/result audit duplication. Test using official client over the real HTTP handler with SQLite and fresh request context; this is not actual external host or deployed runtime verification.

## Phase 3: human-approved reference rename

Change contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/273#issuecomment-7468851199

The former unmounted/SDK pending descriptions above are historical. #893 integrated the transport on main5f573caa. Extend the optional Local catalog with `example_resource.rename.propose` and `example_resource.rename.execute` only. Both require the existing rename write grant, current employee membership, egress, and the shared approval service; metadata is not authority. SDK annotations mark them non-read-only, non-destructive, non-idempotent; no human-decision tool exists. Proposal returns only bounded id/state/revision/resourceId/targetVersion; the prior target name/version are not altered by proposal. An approved execution uses the saved proposal, current human approval, expected revision, target CAS, operation mode, AI stop, quota, durable audit and existing usage/idempotency. Uncertain proposals must not be retried automatically; proposal creation is not yet idempotent. No direct rename, arbitrary DB operations, approval delegation or provider/Host/AS connection. 

Browser E2E serves the existing default Local Workerd configuration using explicit Vite serve-only mode `mcp-e2e` (Cloudflare programmatic vars: https://developers.cloudflare.com/workers/vite-plugin/reference/programmatic-configuration/). The mode is excluded from builds and rejects alternate Cloudflare configuration selection; only non-secret Local flags are injected. Real SDK HTTP + Local D1 + existing human UI tests cover classification, read-only grant discovery, pre-approval denial, human decision and one persisted effect. Generic business search/read tools (#305) remain a separate next functional slice. Actual external hosts and broader #273 original acceptance remain open.

### Isolated Local browser harness

The initial #894 MCP Workerd scenario passed, but changing the shared 4173 server to explicit Local invalidated the existing undeclared-runtime Master rejection test. Preserve the original 4173 root runtime and its default D1 state; use a separate loopback 4174 MCP opt-in server and fixed .wrangler/mcp-e2e-state path. Vite persistState and Wrangler --local --persist-to point to the same isolated state (https://developers.cloudflare.com/workers/local-development/local-data/). Only the MCP E2E uses that server. No remote data, changed Master rejection contract or new production settings.

## Phase 4: read-only persisted business search (#305)

Change contract: https://github.com/ha-rookie/ai-driven-fullstack-webapp-template/issues/273#issuecomment-7469579489

The #894 transport/approval slice was accepted with all six CI and actual Workerd SDK + human UI E2E. The new fixed Local tool `workhub.travel.search` accepts only a bounded text query, and has its own `workhub.travel:search` read grant at the server-owned `workhub-company` scope. Web search and MCP share the existing D1 provider, current owner/assigned approver/delegation ACL and authoritative TravelRequest hydration ports. The registered-agent #305 adapter performs the additional client/agent/credential/current user/egress checks before provider access, on candidates, before hydration and on results. Local AI global stop and the independent `ai_tool_travel_search` configuration flag plus existing operation mode and read quota are checked at admission and publication. The existing D1 global control applies to this tool; there is no new persisted per-tool admin toggle. Existing rename/triage switches remain independent. Use existing durable audit and usage ledger (request + invocation, no raw query, credential, returned text, estimated tokens, billing or external send). Return only authorized, currently hydrated travel search metadata from the first bounded 20 candidates. No cursors, unauthorized counts, arbitrary category/filter, export, direct DB access, cross-tenant lookup or claim of exhaustive result coverage. A zero means no authorized result in this bounded page. The separate 4174 actual Workerd scenario uses ordinary human draft creation/search and official MCP SDK with current ACL changes, denied grants, global stop and no business mutation. No remote operations, migration, new dependency or external Host/AS. Proposal creation idempotency remains the next functional slice, not covered by the existing approved-effect idempotency.

## Proposal idempotency v2

MCP rename.propose requires a stable caller idempotencyKey (16–128 ASCII ID characters). Derive a SHA-256 proposal ID from environment, authenticated agent/instance/client/delegated user, tool and key. Reuse existing insert-only proposal PK and workflow submission key; no new store or migration. Identical pending bound nonexpired proposal can be returned after fresh authorization, target, mode, stop and quota checks; changed payload, interrupted initialization or terminal state fails closed. Concurrent loser may conflict until the winner binds. No automatic recovery or execution retry. REST unkeyed contract unchanged. Existing Workerd E2E checks identical replay, changed payload rejection and single persisted proposal. Earlier non-idempotent MCP description is superseded.

## Human recovery visibility

The existing authorized Local human approval list includes initializing records and exposes the existing D1AgentApprovalStore.inspect classification. The human panel marks binding/decision interruption, execution unconfirmed and workflow mismatch, shows the proposal reference ID and manual evidence guidance, and withholds decision controls for nonconsistent records. Initializing can mean an in-flight operation, not proof of failure. No new state, retry, auto-reconciliation, rollback or privilege. Existing store and command CAS remain authoritative; classification is a read snapshot, not execution authority. The existing real Workerd approval E2E includes an interrupted initialization fixture, unauthorized employee denial, manager visibility, no decision button and unchanged state/revision. Actual travel draft MCP creation and external Host/AS remain separate scope.

## Business Draft-first: Local travel draft

The fixed `workhub.travel.createDraft` write capability creates only an employee-owned unsubmitted TravelRequest using the existing human TravelRequestService and search projection. The requester must review/edit and submit through the existing human session/CSRF/versioned Web API, then the existing manager Workflow; MCP cannot submit/approve or trigger delivery. This is a draft-only capability, not an exception for approval-required final actions. Distinct current client/agent/credential grant, employee membership, fixed scope, operation mode, global and tool stop, write quota, audit and usage. A deterministic scoped ID from the caller key reuses the existing insert-only PK; exact unchanged v1 draft replay only, changed input or edited/submitted record conflicts. Atomic Local global stop/active-agent/employee fence at insertion; no new store or migration. Purpose is the business reason in the draft; audit does not copy raw purpose or key. No external Host/AS, export or remote operation.

## Terminal MCP call audit

A Local admitted catalog call now records one bounded transport outcome using the existing durable audit sink and request ID. Trusted current actor and authorized tool name/version boundary, fixed error category, no arguments/results/key, and no unauthorized tool name. The tool_call AI trace is searchable by existing client/delegated-user filters; it is not proof of a business effect and does not duplicate usage or business audit. Missing audit receipt returns unavailable, without retry or rollback. SDK framing/schema/unknown-tool rejection before a catalog callback is not a business call; disabled/unsafe transport does not access D1. Existing business-specific audit and authorization remain authoritative. No new store or migration.
