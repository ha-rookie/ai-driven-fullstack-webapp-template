import {D1UsageLedger} from "../../infrastructure/d1-usage-ledger";
import {lookupIdempotencyRecord} from "../../infrastructure/d1-idempotency-store";
import {createUsageMeter,UsageMeterError,type UsageOutcome,type UsageSubject} from "../../server/usage/usage-meter";
import {D1AgentApprovalStore} from "./d1-agent-approval-store";
import {approvedRenameAction,approvedRenameExecutionIdentity} from "./agent-approved-rename";
import {apiErrorResponse} from "../http/api-error";
import type {RequestContext} from "../audit/types";

/** A trusted request attempt has its own ID, never a caller-supplied correlation ID.
 * Only authorized admitted operations opt in. No payload, token estimate or billing.
 * Settlement does not execute an operation and cannot retry it. */
export function createLocalUsageRequest(db:D1Database,ctx:RequestContext){
  const meter=createUsageMeter(new D1UsageLedger(db,"local"),"local");
  const occurrenceId=crypto.randomUUID(),occurredAt=new Date().toISOString();
  let observed:{subject:UsageSubject;tenantId:string;action:string}|undefined;
  let unconfirmed=false;
  return {
    observe(subject:UsageSubject,tenantId:string,action:string){
      const next={subject:{...subject},tenantId,action};
      if(observed&&JSON.stringify(observed)!==JSON.stringify(next))throw new UsageMeterError("invalid");
      observed=next;
    },
    async invoke<T>(fn:()=>Promise<T>):Promise<T>{
      if(!observed)throw new UsageMeterError("invalid");
      const observation={...observed,occurrenceId:crypto.randomUUID(),unit:"tool_invocation" as const,
        quantity:1,occurredAt:new Date().toISOString(),execution:{kind:"request" as const,id:occurrenceId}};
      const outcome=await fn().then(value=>({ok:true as const,value}),error=>({ok:false as const,error}));
      try{await meter.record({...observation,outcome:outcome.ok?"success":"failure"});}
      catch{unconfirmed=true;throw new UsageMeterError("unavailable");}
      if(!outcome.ok)throw outcome.error;
      return outcome.value;
    },
    markUnconfirmed(){unconfirmed=true;},
    async finish(response:Response,settled:boolean):Promise<Response>{
      if(observed){
        const outcome:UsageOutcome=settled?(response.ok?"success":response.status>=500?"unknown":"failure"):"unknown";
        try{await meter.record({...observed,occurrenceId,occurredAt,unit:"request",quantity:1,outcome,
          execution:{kind:"request",id:occurrenceId}});}
        catch{unconfirmed=true;}
      }
      if(!unconfirmed)return response;
      const r=apiErrorResponse({status:503,code:"usage_unconfirmed",
        message:"Usage recording unconfirmed; inspect existing execution state, do not replay a mutation"},ctx.requestId);
      r.headers.set("cache-control","no-store");return r;
    }
  };
}

/** Exact terminal proof only. Neither Task retry nor Approval execute is called.
 * Scope is supplied by the trusted authorized composition. Missing/unknown
 * or expired evidence never becomes a synthetic success. */
export async function reconcileApprovedRenameUsage(db:D1Database,environment:"local"|"test",
  tenantId:string,approvalId:string){
  const p=await new D1AgentApprovalStore(db).get(environment,approvalId);
  if(!p||p.scopeId!==tenantId||p.state!=="executed"||p.decidedBy!==p.approverId||
    p.toolId!=="example_resource.rename"||p.action!==approvedRenameAction)
    throw new UsageMeterError("unavailable");
  const identity=await approvedRenameExecutionIdentity(p);
  const receipt=await lookupIdempotencyRecord(db,identity);
  if(!receipt||receipt.state!=="completed"||receipt.fingerprint!==identity.fingerprint)
    throw new UsageMeterError("unavailable");
  const change=await db.prepare(`SELECT created_at AS occurredAt FROM example_resource_changes
    WHERE resource_id=? AND version=? AND change_kind='rename' AND created_at>=? AND created_at<=?`)
    .bind(p.resourceId,p.targetVersion+1,receipt.createdAt,receipt.updatedAt).first<{occurredAt:string}>();
  if(!change)throw new UsageMeterError("unavailable");
  const meter=createUsageMeter(new D1UsageLedger(db,environment),environment);
  const base={tenantId,subject:p.agent,action:p.toolId,occurrenceId:p.id,quantity:1,
    outcome:"success" as const,occurredAt:change.occurredAt,execution:{kind:"approval" as const,id:p.id}};
  // Two independent units, not a single total. A partial append can be repaired
  // with the identical authoritative observation, preserving the first record.
  const business=await meter.record({...base,unit:"business_action"});
  const tool=await meter.record({...base,unit:"tool_invocation"});
  return {business:business.kind,tool:tool.kind};
}
