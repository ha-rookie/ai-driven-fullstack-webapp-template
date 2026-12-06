import { hashSessionToken, resolveApplicationSession, type SessionPolicy } from "../auth";
import { findScopeMembership } from "./membership";
import type { ActorGrant, ActorGuardDependencies, ActorStatus, ResolvedActor } from "./actor-guard";
import { isRuntimeEnvironment, type RuntimeEnvironment } from "../../shared/runtime";

type AgentActor = Extract<ResolvedActor, { type: "agent" }>;
export interface RegisteredAgent {
  readonly connectionId: string;
  readonly actor: AgentActor;
}

interface RegistryRow {
  connectionId: string;
  agentId: string;
  instanceId: string;
  clientId: string;
  userId: string;
  agentStatus: ActorStatus;
  connectionStatus: ActorStatus;
  clientStatus: ActorStatus;
  userStatus: ActorStatus;
  consent: number;
  credentialStatus: string;
  expiresAt: number;
  clientGrants: string;
  agentGrants: string;
  credentialGrants: string;
}
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const isStatus = (value: unknown): value is ActorStatus =>
  value === "active" || value === "disabled" || value === "revoked";

export function decodeAgentGrants(raw: string): readonly ActorGrant[] | null {
  if (typeof raw !== "string" || raw.length > 32768) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(decoded) || decoded.length > 100) return null;
  const grants: ActorGrant[] = [];
  for (const value of decoded as unknown[]) {
    if (!value || typeof value !== "object") return null;
    const grant = value as Record<string, unknown>;
    if (Object.keys(grant).length !== 4 || !isId(grant.scopeId) ||
        !isId(grant.toolId) || !isId(grant.action) ||
        (grant.mode !== "read" && grant.mode !== "write" && grant.mode !== "admin")) return null;
    grants.push({ scopeId: grant.scopeId, toolId: grant.toolId, action: grant.action, mode: grant.mode });
  }
  return grants;
}
const sameGrant = (a: ActorGrant, b: ActorGrant): boolean =>
  a.scopeId === b.scopeId && a.toolId === b.toolId && a.action === b.action && a.mode === b.mode;

/** Separate bearer-only adapter: no cookie fallback, no arbitrary subject claims.
 * Opaque credentials must be independently provisioned using 32 random bytes
 * (the existing generateSessionToken format); only SHA-256 hash is stored.
 * Use a fresh authoritative database read for every invocation, never cache it.
 */
export class D1AgentRegistry {
  constructor(private readonly db: D1Database, readonly environment: RuntimeEnvironment) {
    if (!isRuntimeEnvironment(environment)) throw new TypeError("Invalid actor environment");
  }

  async resolve(request: Request): Promise<RegisteredAgent | null> {
    const header = request.headers.get("authorization");
    const match = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i);
    if (!match) return null;
    const hash = await hashSessionToken(match[1]);
    const row = await this.db.prepare(`
      SELECT c.id AS connectionId,a.id AS agentId,c.instance_id AS instanceId,
        cl.id AS clientId,u.id AS userId,a.status AS agentStatus,
        c.status AS connectionStatus,cl.status AS clientStatus,u.status AS userStatus,
        c.consent_active AS consent,k.status AS credentialStatus,k.expires_at AS expiresAt,
        cl.grants_json AS clientGrants,a.grants_json AS agentGrants,k.grants_json AS credentialGrants
      FROM agent_credentials k
      JOIN agent_connections c ON c.environment=k.environment AND c.id=k.connection_id
      JOIN agent_identities a ON a.environment=c.environment AND a.id=c.agent_id
      JOIN agent_clients cl ON cl.environment=c.environment AND cl.id=c.client_id
      JOIN users u ON u.id=c.user_id
      WHERE k.environment=? AND k.token_hash=?
    `).bind(this.environment, hash).first<RegistryRow>();
    if (!row || ![row.connectionId,row.agentId,row.instanceId,row.clientId,row.userId].every(isId) ||
        ![row.agentStatus,row.connectionStatus,row.clientStatus,row.userStatus].every(isStatus) ||
        !Number.isSafeInteger(row.expiresAt) || ![0,1].includes(row.consent) ||
        !["active","revoked"].includes(row.credentialStatus)) return null;
    const client = decodeAgentGrants(row.clientGrants);
    const agent = decodeAgentGrants(row.agentGrants);
    const credential = decodeAgentGrants(row.credentialGrants);
    if (!client || !agent || !credential) return null;
    return {
      connectionId: row.connectionId,
      actor: {
        type: "agent", agentId: row.agentId, instanceId: row.instanceId,
        clientId: row.clientId, delegatedUserId: row.userId, status: row.agentStatus,
        instanceStatus: row.connectionStatus, userStatus: row.userStatus,
        clientStatus: row.clientStatus, consentActive: row.consent === 1,
        credentialActive: row.credentialStatus === "active", expiresAt: row.expiresAt,
        clientGrants: client.filter((grant) => credential.some((item) => sameGrant(grant,item))),
        agentGrants: agent,
      },
    };
  }
  /** Trusted server composition only: the OAuth resource adapter has already
   * authenticated the access token and selected a registered mapping. Never
   * pass identifiers from tool arguments or use this as a public API. */
  async resolveOAuthConnection(binding: {
    readonly connectionId: string; readonly userId: string; readonly clientId: string;
  }, expiresAt: number, tokenGrants: readonly ActorGrant[]): Promise<RegisteredAgent | null> {
    if (![binding.connectionId,binding.userId,binding.clientId].every(isId) ||
        !Number.isSafeInteger(expiresAt)) return null;
    const row = await this.db.prepare(`
      SELECT c.id AS connectionId,a.id AS agentId,c.instance_id AS instanceId,
        cl.id AS clientId,u.id AS userId,a.status AS agentStatus,
        c.status AS connectionStatus,cl.status AS clientStatus,u.status AS userStatus,
        c.consent_active AS consent,cl.grants_json AS clientGrants,a.grants_json AS agentGrants
      FROM agent_connections c
      JOIN agent_identities a ON a.environment=c.environment AND a.id=c.agent_id
      JOIN agent_clients cl ON cl.environment=c.environment AND cl.id=c.client_id
      JOIN users u ON u.id=c.user_id
      WHERE c.environment=? AND c.id=? AND c.user_id=? AND c.client_id=?
    `).bind(this.environment,binding.connectionId,binding.userId,binding.clientId)
      .first<Omit<RegistryRow,"credentialStatus"|"expiresAt"|"credentialGrants">>();
    if (!row || row.connectionId !== binding.connectionId || row.userId !== binding.userId ||
        row.clientId !== binding.clientId ||
        ![row.agentId,row.instanceId].every(isId) ||
        ![row.agentStatus,row.connectionStatus,row.clientStatus,row.userStatus].every(isStatus) ||
        ![0,1].includes(row.consent)) return null;
    const client = decodeAgentGrants(row.clientGrants), agent = decodeAgentGrants(row.agentGrants);
    if (!client || !agent) return null;
    return {connectionId:row.connectionId,actor:{
      type:"agent",agentId:row.agentId,instanceId:row.instanceId,
      clientId:row.clientId,delegatedUserId:row.userId,status:row.agentStatus,
      instanceStatus:row.connectionStatus,clientStatus:row.clientStatus,userStatus:row.userStatus,
      consentActive:row.consent===1,credentialActive:true,expiresAt,
      clientGrants:client.filter(grant=>tokenGrants.some(item=>sameGrant(grant,item))),
      agentGrants:agent,
    }};
  }
}

export interface AgentRequestRegistry {
  readonly environment: RuntimeEnvironment;
  resolve(request: Request): Promise<RegisteredAgent | null>;
}

export const isCurrentAgent = (entry: RegisteredAgent | null, now: number): entry is RegisteredAgent => {
  const actor = entry?.actor;
  return !!actor && Number.isSafeInteger(now) && actor.expiresAt > now &&
    actor.status === "active" && actor.instanceStatus === "active" &&
    actor.clientStatus === "active" && actor.userStatus === "active" &&
    actor.consentActive && actor.credentialActive;
};

/** Existing human session path stays separate from agent bearer authentication. */
export const resolveHumanActor = async (request: Request, db: D1Database,
  now: Date, policy?: SessionPolicy): Promise<ResolvedActor | null> => {
  const session = await resolveApplicationSession(request, db, now, policy);
  return session ? { type: "human", userId: session.user.id, status: "active" } : null;
};

export const registeredAgentDependencies = (
  request: Request, registry: AgentRequestRegistry, db: D1Database,
  policy: Omit<ActorGuardDependencies, "resolveActor" | "loadMembership">,
): ActorGuardDependencies => ({
  ...policy,
  resolveActor: async () => (await registry.resolve(request))?.actor ?? null,
  loadMembership: (userId, scopeId) => findScopeMembership(db, userId, scopeId),
});
