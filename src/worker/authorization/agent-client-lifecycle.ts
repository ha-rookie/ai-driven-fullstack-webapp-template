import { decodeAgentGrants } from "./actor-registry";
import { findScopeMembership } from "./membership";
import type { ActorGrant, ResolvedActor } from "./actor-guard";
import { prepareDurableAuditRecord, D1DurableAuditStore } from "../audit/durable-audit-store";
import type { AuditEvent, RequestContext } from "../audit/types";

export type AgentClientChange =
  | { readonly kind:"create";readonly clientId:string;readonly grants:readonly ActorGrant[] }
  | { readonly kind:"replace_grants";readonly clientId:string;readonly expectedGrants:readonly ActorGrant[];readonly grants:readonly ActorGrant[] }
  | { readonly kind:"revoke";readonly clientId:string;readonly expectedGrants:readonly ActorGrant[] };
export interface AgentClientLifecycleOptions {
  readonly db:D1Database;
  readonly environment:"local"|"test";
  /** Explicit project-owned ENVIRONMENT-WIDE management scope, not a target
   * scope taken from a request. A system_admin here may manage all clients. */
  readonly managementScopeId:string;
  /** Current authenticated server identity (e.g. resolveHumanActor).
   * Never accept a caller-asserted user ID or agent delegation. */
  readonly resolveActor:()=>Promise<ResolvedActor|null>;
}
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9._:-]{1,128}$/u.test(v)&&
  !/^(?:sk[-_]|gh[pousr]_|github_pat_|bearer_|AIza|eyJ)/iu.test(v);
function encoded(grants:readonly ActorGrant[]):string{
  const value=decodeAgentGrants(JSON.stringify(grants));
  if(!value)throw new TypeError("invalid grants");
  return JSON.stringify(value);
}
export type AgentClientChangeResult="changed"|"denied"|"conflict";
/** Opt-in local server service; no public route or credential issuance.
 * The caller owns HTTP CSRF/session policy and fixed management scope.
 * Mutation and required audit commit together; a failed batch throws,
 * never reports success or automatically retries. */
export class AgentClientLifecycle {
  constructor(private readonly options:AgentClientLifecycleOptions){
    if(!["local","test"].includes(options.environment)||!id(options.managementScopeId))
      throw new TypeError("invalid management configuration");
  }
  async change(command:AgentClientChange,ctx:RequestContext):Promise<AgentClientChangeResult>{
    const {db,environment,managementScopeId:scopeId}=this.options;
    if(!command||!id(command.clientId)||!["create","replace_grants","revoke"].includes(command.kind))
      throw new TypeError("invalid client change");
    const actor=await this.options.resolveActor();
    const human=actor?.type==="human"&&actor.status==="active"&&id(actor.userId)?actor.userId:null;
    const action="agent_client."+command.kind;
    const common={...ctx,category:"mutation" as const,action,scopeId,resourceType:"agent_client"};
    const base:Omit<AuditEvent,"outcome">={...common,...(human?{actorId:human,actorIdentity:{actorType:"human" as const,actorId:human}}:{})};
    const sink=new D1DurableAuditStore({db,environment});
    if(!human||(await findScopeMembership(db,human,scopeId))?.role!=="system_admin"){
      await sink.append({...base,outcome:"failure",reason:"forbidden"});return "denied";
    }
    const guard="EXISTS(SELECT 1 FROM users u JOIN scope_memberships m ON m.user_id=u.id "+
      "WHERE u.id=? AND u.status='active' AND m.scope_id=? AND m.role='system_admin') "+
      "AND EXISTS(SELECT 1 FROM operation_modes WHERE environment=? AND mode='normal')";
    const guardArgs=[human,scopeId,environment];
    const old=await db.prepare("SELECT status,grants_json FROM agent_clients WHERE environment=? AND id=?")
      .bind(environment,command.clientId).first<{status:string;grants_json:string}>();
    const fail=async(reason:"conflict"|"forbidden"):Promise<AgentClientChangeResult>=>{
      await sink.append({...base,resourceId:command.clientId,outcome:"failure",reason});return reason==="conflict"?"conflict":"denied";
    };
    if(command.kind==="create"&&old)return fail("conflict");
    if(command.kind!=="create"&&(!old||old.status!=="active"||
      JSON.stringify(decodeAgentGrants(old.grants_json))!==encoded(command.expectedGrants)))return fail("conflict");
    const authorized=await db.prepare("SELECT 1 AS allowed WHERE "+guard).bind(...guardArgs).first<{allowed:number}>();
    if(authorized?.allowed!==1)return fail("forbidden");
    const statement=command.kind==="create"?
      db.prepare("INSERT INTO agent_clients(environment,id,status,grants_json) SELECT ?,?,'active',? WHERE "+guard+
        " ON CONFLICT(environment,id) DO NOTHING").bind(environment,command.clientId,encoded(command.grants),...guardArgs):
      db.prepare("UPDATE agent_clients SET status=?,grants_json=? WHERE environment=? AND id=? AND status='active' AND grants_json=? AND "+guard)
        .bind(command.kind==="revoke"?"revoked":"active",command.kind==="revoke"?old!.grants_json:encoded(command.grants),
          environment,command.clientId,old!.grants_json,...guardArgs);
    const receipt=await prepareDurableAuditRecord({...base,resourceId:command.clientId,outcome:"success"},environment);
    // Same D1 batch as existing master-data pattern: if the immediately preceding
    // guarded mutation did not change exactly one row, NOT NULL aborts the batch.
    const audit=db.prepare(`INSERT INTO durable_audit_events(id,environment,occurred_at,request_id,category,action,outcome,
      actor_id,scope_id,resource_type,resource_id,record_json,record_sha256,created_at)
      VALUES(?,CASE WHEN changes()=1 THEN ? ELSE NULL END,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
        receipt.id,environment,receipt.occurredAt,receipt.record.requestId,receipt.record.category,
        receipt.record.action,receipt.record.outcome,human,scopeId,"agent_client",command.clientId,
        receipt.recordJson,receipt.recordSha256,receipt.occurredAt);
    const results=await db.batch([statement,audit]);
    if(results.length!==2||results.some(r=>!r.success||r.meta.changes!==1))throw Error("client change unconfirmed");
    return "changed";
  }
}
