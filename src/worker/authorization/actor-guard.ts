import { authorizeScopedAction } from "./policy";
import type { RolePolicy, ScopeMembership } from "./types";
import { writeAuditSafely } from "../audit/audit-logger";
import type { AuditActorIdentity, AuditLogger, RequestContext } from "../audit/types";

export type ActorActionMode = "read" | "write" | "admin";
export type ActorStatus = "active" | "disabled" | "revoked";
export interface ActorGrant {
  readonly scopeId: string;
  readonly toolId: string;
  readonly action: string;
  readonly mode: ActorActionMode;
}
export type ResolvedActor =
  | { readonly type: "human"; readonly userId: string; readonly status: ActorStatus }
  | { readonly type: "agent"; readonly agentId: string; readonly instanceId: string;
      readonly clientId: string; readonly delegatedUserId: string;
      readonly status: ActorStatus; readonly instanceStatus: ActorStatus;
      readonly userStatus: ActorStatus; readonly clientStatus: ActorStatus;
      readonly consentActive: boolean; readonly credentialActive: boolean;
      readonly expiresAt: number;
      readonly clientGrants: readonly ActorGrant[]; readonly agentGrants: readonly ActorGrant[] }
  | { readonly type: "service"; readonly serviceId: string; readonly role: string;
      readonly status: ActorStatus; readonly credentialActive: boolean;
      readonly expiresAt: number; readonly grants: readonly ActorGrant[] };

export interface ActorResourceInput {
  readonly scopeId: string;
  readonly resourceId: string;
}
export interface ActorActionDefinition {
  readonly toolId: string;
  readonly action: string;
  readonly mode: ActorActionMode;
  readonly userPolicy: RolePolicy;
  readonly servicePolicy?: RolePolicy;
  readonly adminPolicy?: RolePolicy;
}
export interface ActorGuardDependencies {
  // Server adapter must authenticate the credential and load current state on EVERY invocation.
  // Never build this result from tool arguments, unverified token claims or cached grants.
  readonly resolveActor: () => Promise<ResolvedActor | null>;
  readonly loadMembership: (userId: string, scopeId: string) => Promise<ScopeMembership | null>;
  // Must read the authoritative resource, not an index hit or client-declared scope.
  // Resource-specific access (e.g. ownership/ACL) is additive to existing role/scope policy.
  readonly loadResourceAccess: (actor: AuditActorIdentity, input: ActorResourceInput) =>
    Promise<{ readonly scopeId: string; readonly allowed: boolean } | null>;
  readonly loadEgressGrants: (scopeId: string) => Promise<readonly ActorGrant[]>;
  readonly now: () => number;
  readonly audit: AuditLogger;
}
type DenyReason = "invalid_input" | "invalid_action" | "identity_unavailable" |
  "identity_inactive" | "client_scope_denied" | "actor_capability_denied" |
  "egress_denied" | "membership_denied" | "resource_denied" |
  "role_denied" | "admin_denied";
export type ActorAuthorizationDecision =
  | { readonly allowed: true; readonly actor: AuditActorIdentity; readonly role: string }
  | { readonly allowed: false; readonly reason: DenyReason };

const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const isMode = (value: unknown): value is ActorActionMode =>
  value === "read" || value === "write" || value === "admin";
const parseInput = (input: unknown): ActorResourceInput | null => {
  if (input === null || typeof input !== "object" ||
      (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) return null;
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 2 || !keys.includes("scopeId") || !keys.includes("resourceId")) return null;
  const scope = Object.getOwnPropertyDescriptor(input, "scopeId");
  const resource = Object.getOwnPropertyDescriptor(input, "resourceId");
  if (!scope || !resource || !("value" in scope) || !("value" in resource) ||
      !isId(scope.value) || !isId(resource.value)) return null;
  return { scopeId: scope.value, resourceId: resource.value };
};

const identityOf = (actor: ResolvedActor): AuditActorIdentity | null => {
  if (actor.type === "human" && isId(actor.userId))
    return { actorType: "human", actorId: actor.userId };
  if (actor.type === "agent" && isId(actor.agentId) && isId(actor.instanceId) &&
      isId(actor.clientId) && isId(actor.delegatedUserId))
    return { actorType: "agent", actorId: actor.agentId, agentInstanceId: actor.instanceId,
      clientId: actor.clientId, delegatedUserId: actor.delegatedUserId };
  if (actor.type === "service" && isId(actor.serviceId) && isId(actor.role))
    return { actorType: "service", actorId: actor.serviceId };
  return null;
};
const current = (actor: ResolvedActor, now: number): boolean => {
  if (actor.status !== "active") return false;
  if (actor.type === "human") return true;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(actor.expiresAt) ||
      actor.expiresAt <= now || actor.credentialActive !== true) return false;
  return actor.type === "service" || (actor.instanceStatus === "active" &&
    actor.userStatus === "active" && actor.clientStatus === "active" && actor.consentActive === true);
};
const hasGrant = (grants: readonly ActorGrant[], input: ActorResourceInput,
  definition: ActorActionDefinition): boolean =>
  Array.isArray(grants) && grants.some((grant) => grant != null &&
    grant.scopeId === input.scopeId && grant.toolId === definition.toolId &&
    grant.action === definition.action && grant.mode === definition.mode);

const allowsRole = (policy: RolePolicy | undefined, definition: ActorActionDefinition,
  input: ActorResourceInput, resourceScopeId: string, membership: ScopeMembership): boolean =>
  policy !== undefined && Object.hasOwn(policy, definition.action) &&
  Array.isArray(policy[definition.action]) && authorizeScopedAction(policy, {
    action: definition.action, requestedScopeId: input.scopeId,
    resourceScopeId, membership,
  }).allowed;

/** Scope-level metadata discovery only. Never authorizes a resource or execution.
 * Reuses current actor, grant, egress and role rules; callers must run the full
 * authorizeActorAction (including authoritative resource ACL) on every call. */
export async function canDiscoverAgentAction(scopeId: string, definition: ActorActionDefinition,
  dependencies: Pick<ActorGuardDependencies, "resolveActor" | "loadMembership" | "loadEgressGrants" | "now">,
  allowWriteMetadata = false,
): Promise<boolean> {
  if (!isId(scopeId) || !isId(definition.toolId) || !isId(definition.action) || (definition.mode !== "read" && !(allowWriteMetadata && definition.mode === "write")))
    return false;
  const actor = await dependencies.resolveActor();
  if (!actor || actor.type !== "agent" || !identityOf(actor) || !current(actor, dependencies.now()))
    return false;
  // The grant helper only reads scopeId. This is not a resource lookup.
  const scope = { scopeId, resourceId: scopeId };
  if (!hasGrant(actor.clientGrants, scope, definition) || !hasGrant(actor.agentGrants, scope, definition) ||
      !hasGrant(await dependencies.loadEgressGrants(scopeId), scope, definition)) return false;
  const membership = await dependencies.loadMembership(actor.delegatedUserId, scopeId);
  return !!membership && membership.userId === actor.delegatedUserId &&
    allowsRole(definition.userPolicy, definition, scope, scopeId, membership);
}

/** Server-only decision boundary. Definition and dependency adapters are registered by
 * the application, never selected or constructed by a client. Reinvoke for each
 * operation and each search candidate; a successful decision is not a reusable token.
 * Dependency errors propagate (operational failure, never permission granted).
 * Callers retain existing operation-mode, approval, concurrency and mutation guards. */
export const authorizeActorAction = async (
  rawInput: unknown, definition: ActorActionDefinition, dependencies: ActorGuardDependencies,
  context: RequestContext,
): Promise<ActorAuthorizationDecision> => {
  const input = parseInput(rawInput);
  let identity: AuditActorIdentity | null = null;
  const finish = (decision: ActorAuthorizationDecision): ActorAuthorizationDecision => {
    writeAuditSafely(dependencies.audit, {
      ...context, category: "authorization", action: "actor.authorize",
      outcome: decision.allowed ? "success" : "failure",
      ...(identity ? { actorId: identity.actorId, actorIdentity: identity } : {}),
      ...(input ? { scopeId: input.scopeId, resourceId: input.resourceId } : {}),
      ...(!decision.allowed ? { reason: decision.reason } : {}),
      ...(identity?.actorType === "agent" ? { aiTrace: {
        stage: "authorization" as const, agentId: identity.actorId,
        agentInstanceId: identity.agentInstanceId, clientId: identity.clientId,
        delegatedUserId: identity.delegatedUserId, toolId: definition.toolId, operation: definition.action,
        ...(definition.mode === "read" ? { risk: "read" as const } : {}),
        ...(!decision.allowed ? { errorCategory: decision.reason } : {}),
      } } : {}),
    });
    return decision;
  };
  const deny = (reason: DenyReason) => finish({ allowed: false, reason });
  if (!input) return deny("invalid_input");
  if (!isId(definition.toolId) || !isId(definition.action) || !isMode(definition.mode))
    return deny("invalid_action");
  const actor = await dependencies.resolveActor();
  if (!actor) return deny("identity_unavailable");
  identity = identityOf(actor);
  if (!identity) return deny("identity_unavailable");
  if (!current(actor, dependencies.now())) return deny("identity_inactive");
  if (actor.type === "agent") {
    if (!hasGrant(actor.clientGrants, input, definition)) return deny("client_scope_denied");
    if (!hasGrant(actor.agentGrants, input, definition)) return deny("actor_capability_denied");
  } else if (actor.type === "service") {
    if (definition.mode === "admin") return deny("admin_denied");
    if (!hasGrant(actor.grants, input, definition)) return deny("actor_capability_denied");
  }
  if (actor.type !== "human" &&
      !hasGrant(await dependencies.loadEgressGrants(input.scopeId), input, definition))
    return deny("egress_denied");

  const userId = actor.type === "agent" ? actor.delegatedUserId :
    actor.type === "human" ? actor.userId : null;
  const membership = actor.type === "service"
    ? { userId: actor.serviceId, scopeId: input.scopeId, role: actor.role }
    : await dependencies.loadMembership(userId!, input.scopeId);
  if (!membership || membership.userId !== (userId ?? identity.actorId) ||
      membership.scopeId !== input.scopeId) return deny("membership_denied");
  const resource = await dependencies.loadResourceAccess(identity, input);
  if (!resource || resource.allowed !== true || resource.scopeId !== input.scopeId)
    return deny("resource_denied");
  if (!allowsRole(actor.type === "service" ? definition.servicePolicy : definition.userPolicy,
    definition, input, resource.scopeId, membership)) return deny("role_denied");
  if (definition.mode === "admin" &&
      !allowsRole(definition.adminPolicy, definition, input, resource.scopeId, membership))
    return deny("admin_denied");
  return finish({ allowed: true, actor: identity, role: membership.role });
};
