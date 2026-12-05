import assert from "node:assert/strict";
import test from "node:test";
import { authorizeActorAction, type ActorActionDefinition, type ActorGrant,
  type ActorGuardDependencies, type ResolvedActor } from "../src/worker/authorization";
import { toStructuredAuditRecord, type AuditEvent } from "../src/worker/audit";
import { prepareDurableAuditRecord, verifyDurableAuditRecord } from "../src/worker/audit";

const input = { scopeId: "scope-a", resourceId: "record-a" };
const context = { requestId: "request-a", method: "POST", path: "/synthetic-tool" };
const definition: ActorActionDefinition = {
  toolId: "record.get", action: "record:read", mode: "read",
  userPolicy: { "record:read": ["reader", "editor"] },
  servicePolicy: { "record:read": ["registered-reader"] },
};
const grant: ActorGrant = { scopeId: input.scopeId, toolId: definition.toolId,
  action: definition.action, mode: definition.mode };
const agent = {
  type: "agent", agentId: "agent-a", instanceId: "instance-a", clientId: "client-a",
  delegatedUserId: "user-a", status: "active", instanceStatus: "active",
  userStatus: "active", clientStatus: "active", consentActive: true,
  credentialActive: true, expiresAt: 2000, clientGrants: [grant], agentGrants: [grant],
} as const satisfies ResolvedActor;
const fixture = () => {
  let actor: ResolvedActor | null = agent;
  let role = "reader";
  let memberUser = "user-a";
  let memberScope = input.scopeId;
  let resourceScope = input.scopeId;
  let resourceAllowed = true;
  let egress: readonly ActorGrant[] = [grant];
  const events: AuditEvent[] = [];
  let resolutions = 0;
  const dependencies: ActorGuardDependencies = {
    resolveActor: async () => { resolutions++; return actor; },
    loadMembership: async () => ({ userId: memberUser, scopeId: memberScope, role }),
    loadResourceAccess: async () => ({ scopeId: resourceScope, allowed: resourceAllowed }),
    loadEgressGrants: async () => egress,
    now: () => 1000,
    audit: { write: (event) => { events.push(event); } },
  };
  return { dependencies, events, run: (args: unknown = input, def = definition) =>
    authorizeActorAction(args, def, dependencies, context),
    setActor: (value: ResolvedActor | null) => { actor = value; },
    setRole: (value: string) => { role = value; },
    setMemberUser: (value: string) => { memberUser = value; },
    setMemberScope: (value: string) => { memberScope = value; },
    setResourceScope: (value: string) => { resourceScope = value; },
    setResourceAllowed: (value: boolean) => { resourceAllowed = value; },
    setEgress: (value: readonly ActorGrant[]) => { egress = value; },
    resolutions: () => resolutions };
};

test("human, delegated agent and service are distinct; service uses separate policy", async () => {
  const f = fixture();
  assert.equal((await f.run()).allowed, true);
  f.setActor({ type: "human", userId: "user-a", status: "active" });
  assert.deepEqual(await f.run(), { allowed: true, actor: { actorType: "human", actorId: "user-a" }, role: "reader" });
  f.setActor({ type: "service", serviceId: "service-a", role: "registered-reader",
    status: "active", credentialActive: true, expiresAt: 2000, grants: [grant] });
  assert.equal((await f.run()).allowed, true);
  assert.deepEqual(await f.run(input, { ...definition, servicePolicy: {} }),
    { allowed: false, reason: "role_denied" });
});

test("each delegated permission intersection is mandatory, not a union", async () => {
  const f = fixture();
  f.setActor({ ...agent, clientGrants: [] });
  assert.deepEqual(await f.run(), { allowed: false, reason: "client_scope_denied" });
  f.setActor({ ...agent, agentGrants: [{ ...grant, toolId: "different" }] });
  assert.deepEqual(await f.run(), { allowed: false, reason: "actor_capability_denied" });
  f.setActor(agent);
  f.setEgress([]);
  assert.deepEqual(await f.run(), { allowed: false, reason: "egress_denied" });
  f.setEgress([grant]);
  f.setRole("unrelated-admin");
  assert.deepEqual(await f.run(), { allowed: false, reason: "role_denied" });
});

test("current membership and resource ACL cannot be replaced by stale search candidate or role", async () => {
  const f = fixture();
  assert.equal((await f.run()).allowed, true);
  f.setResourceAllowed(false);
  assert.deepEqual(await f.run(), { allowed: false, reason: "resource_denied" });
  f.setResourceAllowed(true);
  f.setResourceScope("scope-b");
  assert.deepEqual(await f.run(), { allowed: false, reason: "resource_denied" });
  f.setResourceScope(input.scopeId);
  f.setMemberUser("user-b");
  assert.deepEqual(await f.run(), { allowed: false, reason: "membership_denied" });
  f.setMemberUser("user-a");
  f.setMemberScope("scope-b");
  assert.deepEqual(await f.run(), { allowed: false, reason: "membership_denied" });
});

test("revocation, consent withdrawal, expiry, disabled instance/user/client and scope shrink are fresh per invocation", async () => {
  const f = fixture();
  assert.equal((await f.run()).allowed, true);
  const revoked: ResolvedActor[] = [
    { ...agent, status: "revoked" }, { ...agent, status: "disabled" },
    { ...agent, instanceStatus: "disabled" }, { ...agent, userStatus: "disabled" },
    { ...agent, clientStatus: "revoked" }, { ...agent, consentActive: false },
    { ...agent, credentialActive: false }, { ...agent, expiresAt: 1000 },
  ];
  for (const actor of revoked) {
    f.setActor(actor);
    assert.deepEqual(await f.run(), { allowed: false, reason: "identity_inactive" });
  }
  f.setActor({ ...agent, clientGrants: [] });
  assert.equal((await f.run()).allowed, false);
  assert.equal(f.resolutions(), 10);
});

test("read capability cannot authorize write and admin requires separate current user policy", async () => {
  const f = fixture();
  const write = { ...definition, mode: "write" as const };
  assert.equal((await f.run(input, write)).allowed, false);
  const admin = { ...definition, mode: "admin" as const };
  const adminGrant = { ...grant, mode: "admin" as const };
  f.setActor({ ...agent, clientGrants: [adminGrant], agentGrants: [adminGrant] });
  f.setEgress([adminGrant]);
  assert.deepEqual(await f.run(input, admin), { allowed: false, reason: "admin_denied" });
  const protectedAdmin = { ...admin, adminPolicy: { "record:read": ["administrator"] } };
  assert.deepEqual(await f.run(input, protectedAdmin), { allowed: false, reason: "admin_denied" });
  f.setRole("administrator");
  const registered = { ...protectedAdmin, userPolicy: { "record:read": ["administrator"] } };
  assert.equal((await f.run(input, registered)).allowed, true);
});

test("self-asserted user, agent, tenant, role and unexpected inputs fail before resolving actor", async () => {
  const f = fixture();
  for (const args of [null, [], { ...input, delegatedUserId: "user-b" },
    { ...input, tenantId: "scope-b" }, { ...input, role: "administrator" },
    { ...input, agentId: "agent-b" }, { ...input, scopeId: "" }]) {
    assert.deepEqual(await f.run(args), { allowed: false, reason: "invalid_input" });
  }
  assert.equal(f.resolutions(), 0);
  f.setActor(null);
  assert.deepEqual(await f.run(), { allowed: false, reason: "identity_unavailable" });
});

test("audit preserves actor metadata in structured and durable JSON, not arbitrary fields", async () => {
  const f = fixture();
  await f.run();
  const event = f.events[0];
  assert.equal(event.actorId, "agent-a");
  assert.deepEqual(event.actorIdentity, { actorType: "agent", actorId: "agent-a",
    agentInstanceId: "instance-a", clientId: "client-a", delegatedUserId: "user-a" });
  const structured = toStructuredAuditRecord(event, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(structured.actorIdentity, event.actorIdentity);
  const durable = await prepareDurableAuditRecord(event, "local");
  const verified = await verifyDurableAuditRecord(durable.recordJson, durable.recordSha256);
  assert.deepEqual(verified.actorIdentity, event.actorIdentity);
  f.setActor({ ...agent, status: "revoked" });
  await f.run();
  assert.equal(f.events[1].outcome, "failure");
  assert.equal(f.events[1].reason, "identity_inactive");
  assert.deepEqual(f.events[1].actorIdentity, event.actorIdentity);
});

test("dependency failure cannot become authorization success", async () => {
  const f = fixture();
  await assert.rejects(authorizeActorAction(input, definition, {
    ...f.dependencies, resolveActor: async () => { throw new Error("unavailable"); },
  }, context), /unavailable/);
});
