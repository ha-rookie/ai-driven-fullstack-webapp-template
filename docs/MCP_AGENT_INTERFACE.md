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
