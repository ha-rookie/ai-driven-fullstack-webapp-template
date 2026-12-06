import { renameExampleResource, loadExampleResource } from "../../infrastructure/d1-example-resource-store";
import { findExampleResourceScopeId } from "../../infrastructure/d1-example-resource-scope";
import { createIdempotencyRecord, completeIdempotencyRecord } from "../../infrastructure/d1-idempotency-store";
import type { AgentProposalSnapshot } from "./agent-approval-store";

export const approvedRenameAction="example_resource:write";
export function validApprovedRenameParams(value:unknown):value is {name:string}{
  if(!value||typeof value!=="object"||Object.getPrototypeOf(value)!==Object.prototype)return false;
  const p=value as {name?:unknown};
  return Object.keys(p).length===1&&typeof p.name==="string"&&p.name===p.name.trim()&&
    p.name.length>0&&p.name.length<=120;
}
const hash=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(value)))).map(b=>b.toString(16).padStart(2,"0")).join("");
/** Reuse the exact execution identity for measurement-only reconciliation.
 * This helper does not claim, mutate or replay the approved action. */
export async function approvedRenameExecutionIdentity(p:Readonly<AgentProposalSnapshot>){
  const key="agent-approval:"+await hash(JSON.stringify([p.environment,"agent-approval:"+p.id]));
  const fingerprint=await hash(JSON.stringify([p.environment,p.id,p.scopeId,p.resourceId,
    p.agent.actorId,p.agent.agentInstanceId,p.agent.clientId,p.requesterId,p.approverId,
    p.toolId,p.action,p.policyVersion,p.targetVersion,p.paramsJson,p.reason,p.expiresAt]));
  return {key,actorId:p.requesterId,scopeId:p.scopeId,action:p.action,fingerprint};
}
/** Opt-in neutral example, not mounted as a route. Shared existing business CAS
 * and idempotency storage. Do not expose this callback directly to a client. */
export function createApprovedRenameAdapter(db:D1Database,now:()=>number,enforceAiStop=false){
  return {
    loadTargetVersion:async(target:{scopeId:string;resourceId:string})=>
      await findExampleResourceScopeId(db,target.resourceId)===target.scopeId
        ?(await loadExampleResource(db,target.resourceId))?.version??null:null,
    execute:async(p:Readonly<AgentProposalSnapshot>,executionKey:string,beforeEffect?:()=>Promise<void>):Promise<void>=>{
      if(p.action!==approvedRenameAction||p.toolId!=="example_resource.rename"||
        executionKey!=="agent-approval:"+p.id||p.agent.delegatedUserId!==p.requesterId)
        throw new Error("invalid_approved_rename");
      const params:unknown=JSON.parse(p.paramsJson);
      if(!validApprovedRenameParams(params))throw new Error("invalid_approved_rename");
      const identity=await approvedRenameExecutionIdentity(p);
      const {key,fingerprint}=identity;
      const at=now();
      if(!Number.isSafeInteger(at)||at<0||at>=p.expiresAt)throw new Error("approval_expired");
      const created=await createIdempotencyRecord(db,{...identity,createdAt:new Date(at).toISOString(),
        expiresAt:new Date(at+86400000).toISOString()});
      if(created.kind!=="created")throw new Error("approval_idempotency_conflict");
      // A failure after reservation is never replayed automatically. The approval
      // service records unknown; the idempotency reservation remains evidence.
      await beforeEffect?.();
      const mutationTime=now();
      if(!Number.isSafeInteger(mutationTime)||mutationTime<at||mutationTime>=p.expiresAt)
        throw new Error("approval_expired");
      const changedAt=new Date(mutationTime).toISOString();
      const result=await renameExampleResource(db,{id:p.resourceId,name:params.name,
        expectedVersion:p.targetVersion,changedAt,actorId:p.requesterId,
        approval:{environment:p.environment,proposalId:p.id,scopeId:p.scopeId,
          idempotencyKey:key,fingerprint,action:p.action,now:mutationTime,enforceAiStop}});
      if(!result.ok)throw new Error("approved_rename_conflict");
      const completed=await completeIdempotencyRecord(db,{...identity,changedAt:new Date(now()).toISOString()});
      if(completed.kind!=="updated")throw new Error("approval_idempotency_unknown");
    }
  };
}
