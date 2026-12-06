# Authorization Design

## Purpose

Define the technology-specific authorization baseline for this Full-stack Template.

Authentication establishes **who the caller is**. Authorization decides **what an authenticated caller may do within a resource scope**. These responsibilities remain separate.

## Boundary

```text
Authenticated User
        ↓
Scope Membership
        ↓
Role-based Policy
        ↓
Resource Scope Guard
        ↓
Authorization Decision
```

The authorization foundation does not choose product-specific role names or permissions.

## Persistence

`migrations/0003_authorization_foundation.sql` adds:

```text
resource_scopes
  id
  name
  created_at
  updated_at

scope_memberships
  scope_id
  user_id
  role
  created_at
  updated_at
```

A membership is unique per `(scope_id, user_id)`.

`role` is a non-empty string. The database deliberately does not constrain it to names such as `admin`, `member`, or any product-specific vocabulary. Projects define their own role names and policy mapping.

Deleting a user or resource scope cascades its memberships.

## Pure policy

Authorization policy is independent of D1 and HTTP.

A project provides an Action → allowed roles mapping, for example:

```text
resource:read  → reader, editor
resource:write → editor
```

Those names are examples only. They are not built into the authorization core.

`authorizeScopedAction(...)` fails closed when:

- no membership exists
- membership belongs to another scope
- the resource belongs to another scope
- the action has no configured policy
- the membership role is not allowed for the action

Only an explicit matching policy returns `allowed: true`.

## Resource scope guard

Authorization must verify both:

1. the caller has membership for the requested scope
2. the target resource actually belongs to that same scope

This prevents a valid membership in one scope from being reused against a resource owned by another scope.

The baseline passes `requestedScopeId` and `resourceScopeId` separately so that this check cannot disappear inside UI assumptions.

## D1 adapter

`findScopeMembership(...)` is the persistence adapter. It loads only:

```text
scopeId
userId
role
```

It contains no role semantics. The pure policy decides whether that role is sufficient for the requested action.

## Reusable HTTP guard

Issue #62 adds a reusable HTTP-boundary composition layer without moving authorization semantics out of the pure policy.

```text
requireAuthenticatedUser(request, db)
        ↓
Authenticated application user
        ↓
trusted resource-scope lookup by the endpoint
        ↓
requireScopedAuthorization(...)
        ├─ findScopeMembership(...)
        └─ authorizeScopedAction(...)
                 ↓
        allow or generic 403
```

The guard responsibilities are intentionally narrow:

- `requireAuthenticatedUser(...)` resolves the application session and returns a unified `401 authentication_required` result when no valid session exists
- `requireScopedAuthorization(...)` loads membership for the requested scope and delegates membership / role / requested-scope / resource-scope decisions to `authorizeScopedAction(...)`
- denied authorization returns a generic `403 forbidden` response contract while the detailed deny reason remains available for Audit
- an unconfigured action remains deny-by-default
- D1 or other dependency failures are not converted into authentication/authorization denials; they propagate to the endpoint and remain `503` operational failures

The HTTP guard must not trust a role, membership, or resource-scope value supplied by the client. `resourceScopeId` must come from a trusted server-side lookup or equivalent protected persistence boundary.

## HTTP boundary

The Example Resource API uses the reusable guard for its protected endpoints.

HTTP mapping remains:

- missing or invalid application session → `401 Unauthorized`
- authenticated caller denied by authorization policy → `403 Forbidden`
- authentication or authorization dependency failure → `503 Service Unavailable`

The API response does not expose internal policy reasons such as `role_required` or `resource_scope_mismatch`. Those bounded reasons are retained for Audit and tests.

The authorization core itself continues to return structured decisions rather than creating `Response` objects. HTTP response generation belongs to the HTTP guard/boundary layer.

## Deliberate exclusions

The baseline does not include:

- system-wide super-admin bypass
- fixed application roles
- dynamic permission tables
- an RBAC administration UI
- ABAC or a policy engine
- invitation flows
- product-specific resource types

Those capabilities should be added only when a real application requires them.


## Agent Identity and Authorization (#278 Phase 1)

The provider-neutral server boundary `authorizeActorAction` extends (does not replace)
the existing role/scope policy. A registered server adapter supplies the authenticated
actor, current registration / consent / credential / revocation state, current
membership and resource-specific access, and project egress policy. It must read
current state for every operation, including every candidate returned from a search
index. No request argument or unverified claim can establish actor identity.

- Human: current user identity, membership and resource policy.
- Agent: agent identity, instance, registered client and delegated user are distinct.
  Only delegated agents are admitted by this slice. Intersect current user resource
  access, registered client grant, agent/tool grant and project egress grant.
- Service: independent registered service role, exact service grant, egress and
  resource-specific access; separate service policy. Admin is denied.
- Grants are exact scope/tool/action/mode tuples; read is not write or admin.
  Admin additionally requires a separate explicit current user admin role policy.
  A successful authorization is not a durable permission, credential or approval.

The only untrusted tool input at this boundary is `scopeId` and `resourceId`
(bounded opaque identifiers); the registered action and dependencies are trusted
server composition, not passed from a client. Resource scope comes from the
authoritative resource, not a search index or UI. Missing/disabled/revoked/expired
context, consent withdrawal and scope shrink deny; source failures propagate as
operational failures. Decisions carry bounded actor metadata to the existing Audit
event and allowlisted structured/durable JSON, without tokens, headers or payload.
The existing best-effort authorization audit contract is unchanged. Mutation audit,
operation mode, approval and concurrency remain separate mandatory boundaries as
applicable; this decision does not execute a tool or change data.

Phase 1 has no registered live credentials, token verifier, persistent identity
store, actual MCP transport, user-facing endpoint, or modification of the existing
search consumer. Its synthetic adapter tests are not evidence of real IdP/Host
compatibility, end-to-end revocation or stale-index integration. Those require
separate in-scope integration and evidence. No Remote D1, deployments or delivery.


## Agent registry and current search authorization (#278 Phase 2)

Migration 0042 adds environment-scoped agent identities, clients, delegated
connections and hash-only opaque credentials. Agent identity, instance, client
and delegated user are distinct; foreign keys prevent cross-environment links
and delete the delegated connection/credential when its user is removed.
Only trusted provisioning may register or change these rows. No issue-time
credential, live registry, enrollment/admin endpoint or MCP transport is added.

The separate registered-agent bearer adapter uses the existing 32-byte random
opaque token format and SHA-256 hash primitive, with no session-cookie fallback.
Human access continues through the existing application session resolver.
For every invocation the adapter joins the current agent/client/connection/
credential/user rows and intersects current client grants with credential grants.
Status, consent, expiry, missing state, malformed grants and current membership
are checked by the existing actor guard. Do not cache registry state. Production
composition must choose the authoritative D1 binding and consistency policy; a
decision is not a transactional lock against later changes. Do not reuse browser
session tokens as agent credentials. The opaque bearer adapter is a local/test
reference, not an OAuth authorization server, public credential issuance flow
or evidence of compatibility with any external Host. Those remain gated.

The opt-in registered-agent search adapter composes the existing #305
SearchApplicationService and its normal user authorization, provider, hydrator,
cursor and projection ports. The user is derived from the registered connection,
not client input; the cursor is separately bound to connection/agent/instance/
client/user/environment. For every candidate, intersect current user
authorization with actor and egress grants and a trusted current resource ACL.
Recheck before hydration and before returning results. Bound candidate count at
100; no new search engine, no endpoint and no direct DB tool. This conservative
reference makes extra per-candidate reads; performance and batching require
separate measurement before production exposure. Local SQLite + real search
service integration tests are not remote Host or deployed endpoint evidence.


## OAuth resource-server profile and Host interoperability (#278 Phase 3)

Decision 2026-12-06: for delegated remote HTTP MCP, use an external authorization
server supporting authorization code + S256 PKCE. Do not implement a new
authorization server in the template. Client credentials alone represent the
service/client, not delegated human identity; keep them separate from this
registered-user profile. The local opaque bearer path remains explicitly separate.

Reviewed sources:
- MCP 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- RFC 6750, 7662, 8707, 9728, 9700: https://www.rfc-editor.org/
- ChatGPT / OpenAI Host: https://developers.openai.com/plugins/build/auth
- Claude Code: https://code.claude.com/docs/en/mcp

Both Host contracts support remote HTTP OAuth. MCP requires protected-resource
discovery and an authorization server discovery mechanism. The newer revision
prefers Client ID Metadata Documents; DCR is legacy compatibility. ChatGPT
documents CIMD/DCR/preconfigured clients and resource indicators; Claude Code
documents remote HTTP OAuth and preconfigured client credentials. Actual
registration mode, AS metadata, redirect URIs, PKCE, issuer binding (RFC9207),
scope hierarchy/step-up, refresh, and Host-specific tool challenges must be
validated with the selected AS/Host when implementing #273. No provider is fixed.

The opt-in OAuthAgentResource provides RFC9728 resource metadata and RFC6750
HTTP challenges, calls a pinned HTTPS RFC7662 introspection endpoint with
separate server authentication, validates current active state, issuer, exact
single-resource audience, expiry, optional nbf, subject/client and scope.
This deliberately strict reference profile requires fields that RFC7662 permits
an AS to omit; incompatible providers must not silently bypass checks.
A protected project mapping binds issuer/sub/client to an existing connection,
user and client; the AS registration must guarantee delegated-user grants
rather than client-credentials grants for this profile. No implicit user linking.
Read current registry/user/consent and intersect configured token-scope grant
mapping with registered client and agent grants; the normal actor guard still
requires current resource membership, resource ACL and egress policy.
Search uses the same request-resolver interface. No token cache, token forwarding
to tools, automatic enrollment or public endpoint activation. Synthetic test
transport proves local request/response shape and fail-closed integration,
not live ChatGPT/Claude/other Host interoperability. Actual Host login and
end-to-end OAuth flow remain unverified; #278 B4 is not closed on documentation
or fixture evidence alone. No remote resources or credentials are used.


### Opt-in read-only OAuth HTTP composition (#278 Phase 4)

The OAuthReadHttp handler matches only its configured HTTPS resource and RFC9728
metadata URLs. Metadata GET and resource POST are distinct. Query credentials,
unexpected routes/methods, malformed or oversized JSON and unauthorized actions
cannot reach the registered read-only callback. Existing actor authorization
uses current registry state, membership, resource ACL and egress policy; the
callback receives only validated resource identifiers and audited actor/role,
never the bearer token or raw Request. Public failures use generic 400/401/403/
405/413/503 responses and no-store; unknown routes return null for application
composition. No live route registration, new AS, SDK dependency or write/approval
capability is introduced. Existing product service constraints and output
projection remain mandatory. The decision is not a transaction lock.

Local tests drive a test-only in-process Fetch authorization server through
RFC9728 discovery, RFC8414 AS metadata, authorization-code redirect/state/issuer,
PKCE S256, resource-bound single-use token exchange, bearer authentication,
current D1 registry and a guarded read callback. Wrong verifier/resource/client,
token revocation, consent withdrawal, grant shrink, malformed request and AS
outage are tested. These are local protocol/integration fixtures, not official
SDK execution, browser/Host login, deployed MCP transport or production AS.
The SDK v2 OAuth contract is documented at
https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth . The local execution
environment could not resolve npm registry DNS, so installing and locking the
actual SDK is deferred. Preserve #273 transport and #279 approval sequencing;
actual SDK/Host compatibility evidence is still required for B4.


### Official MCP SDK host-side OAuth integration (#278 Phase 5)

An opt-in reference client in examples/reuse/agent-oauth-client.ts composes the
official @modelcontextprotocol/client 2.4.0 SDK auth and challenge parser.
The host supplies its protected resource URL, OAuth provider/storage, bounded
fetch adapter, browser hand-off and trusted pending callback state. SDK drives
discovery, PKCE, resource indicator, issuer validation and token exchange;
the example validates the expected metadata route and callback state/origin
and does not duplicate these protocol mechanisms. The provider owns secure
storage and one-time login session lifecycle. No worker runtime dependency or
live endpoint is added.

The execution environment cannot resolve npm registry DNS. The seven new
dev-only package-lock entries were assembled from the official MCP servers
lockfile at e849e7cd19678b358ec1cd0465a74e122b6443c1 and cross-checked with the
official inspector lockfile at 20660ba5501e9a2637f46301782fdb4c595cad7e
(same-version integrity records agree; servers versions selected where
different). Existing lock entries are unchanged; all new artifacts are
registry.npmjs.org URLs with SHA-512 integrity. Existing Lockfile Integrity CI
must verify npm ci --ignore-scripts, npm ls and unchanged manifests, plus
existing supply-chain and required test gates. No assertion of npm-generated
lockfile or successful installation before those gates.

Two SDK-driven tests extend the existing in-process AS/resource fixture:
SDK discovery/PKCE and callback exchange, authorized resource read and
revocation; state and issuer mismatch denial. This exercises actual SDK
OAuth code only when CI passes. It does not exercise MCP JSON-RPC transport,
external AS or a real ChatGPT/Claude Code login. #273 remains separate; B4
completion depends on evidence of the required Host compatibility, not merely
a local SDK test or source review. No real credentials or external requests.


### Human approval for Agent actions (#279 Phase 1)

Risk is a server-registered contract: read follows existing authorization,
write and approval require human approval, destructive is human-only.
Only write is executable in this initial opt-in reference boundary.
Use the existing Actor Guard and WorkflowService with a reserved single-step
human workflow definition (no generic workflow transition access, no agent
delegation of approval). The requester is the agent's authenticated delegated
user; the fixed approver must be a different authorized human.

An insert-only proposal fixes environment, agent/instance/client/requester,
scope/target, action/tool/policy version, expected target version, validated
bounded JSON parameters, reason, expiry and approver. The server binds its
workflow instance. The decision requires the observed proposal revision,
current human authorization, the exact assigned human and original workflow
versions. Reject/return are non-executable; revision means a NEW proposal.
Workflow completion alone does not authorize execution. If binding/decision
writes fail after workflow persistence, the proposal remains non-executable
and requires reconciliation; no synthesized approval or automatic retry.

The execution guard checks the same current Agent identity and scope,
approved state/decision, exact bound completed workflow, definition version,
expiry and authoritative target version, then atomically claims the approved
proposal. It checks current authorization again before invoking only the
registered business adapter with a frozen snapshot and stable execution key.
The adapter MUST enforce the fixed expected target version and operation mode
at its mutation boundary and reuse existing #38 idempotency. Preflight reads
do not replace an atomic business CAS. Failure after claim is unknown (or
stuck executing if persistence fails); never recycle a claim or retry blindly.
Audit uses existing actor identity/correlation and proposal ID; excludes
parameter/reason bodies and downstream exception text.

This Phase 1 implements the reusable service/store port and an in-memory
reference with single-process atomic transitions. It is NOT a distributed
or durable approval store, deployed route, human UI, or production mutation.
Phase 2 must implement durable D1 constraints/CAS and reconcile workflow
binding, decision and execution outcome failures, including current actor
revocation, expiry and duplicate execution across instances. Phase 3 exposes
authenticated human-only decision API/UI with origin/CSRF/mutation and audit
guards and browser acceptance. No external Host, AS, remote database or delivery.


### Durable Agent approval (#279 Phase 2)
Migration 0043 adds environment-keyed immutable proposal snapshots, a fixed
workflow binding, independent human decision and monotonically increasing
revision. D1 UPDATE RETURNING predicates enforce state, revision, expiry,
assigned approver and recorded WorkflowService transition/work item evidence.
The one-use claim is shared across store instances; no claim recycling.
The read-only inspect contract distinguishes interrupted binding/decision,
workflow mismatch and unconfirmed execution without fabricating approval.
Interrupted workflow and proposal writes remain non-executable; authorized
manual reconciliation is required. No automatic promotion or retry.

The opt-in example approved rename composes the existing example resource CAS
and #38 D1 idempotency store. A bounded stable key/fingerprint is derived from
the fixed proposal, never from caller-supplied mutation parameters. The
existing rename update additionally predicates on current scope, normal
operation mode, claimed proposal, target version, fixed name, expiry and
idempotency reservation. The resource and change record remain in one D1
batch. Idempotency reservation, business batch and approval/outcome updates
are separate boundaries: after uncertainty leave the claim non-reusable and
reservation as evidence. This is at-most-once invocation with explicit
unknown outcomes, NOT distributed exactly-once. No route registration or
external effects; no remote migration. Local SQL integration tests exercise
real workflow, approval, business CAS and idempotency SQL via isolated SQLite;
the required CI applies all migrations to Local D1. Human API/UI and
operator reconciliation UX are subsequent scope.

### Local Workerd Human Approval Reference (#279 Phase 3)

The local-only Worker composition at /api/local/agent-approvals combines the existing D1 registry, Actor Guard, workflow, approval store, operation mode, business CAS and idempotency. It accepts only loopback local demo requests, never Preview or Production. Bearer-only propose/execute and session-only human list/decide are separated; mixed credentials are refused; human mutations require session CSRF. The local Workhub reference uses a dedicated synthetic resource prefix, fixed project scope and manager/employee policy; the reusable core does not choose these roles. List results are bounded and reauthorized individually. The local Ren panel shows fixed proposal and observed revision, requires explicit confirmation, never auto-replays a mutation, and reloads state after conflict/unknown. The existing worker CORS/security boundary applies. Durable audit append uses the shared allow-listed D1 sink; failure after committed state yields unavailable, never a rollback claim or automatic retry. Browser E2E uses ephemeral random local bearer credential hash and real Worker requests, real human login/UI and D1 evidence, not mocked success. This is a local reference implementation, not real Host integration or release authorization.
