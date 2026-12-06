import {D1AgentQuotaStore} from "../../infrastructure/d1-agent-quota-store";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import type {AuditActorIdentity,RequestContext} from "../audit/types";
import {apiErrorResponse} from "../http/api-error";
import {createAgentRateLimiter,quotaRejectionAudit,quotaRejectionResponse,
  type QuotaLease,type QuotaPolicy,type QuotaSubject} from "./agent-rate-limit";
import {sameAiAgent} from "./ai-operation-control";

type Agent=Extract<AuditActorIdentity,{actorType:"agent"}>;
const limit=(burst:number,quota:number,concurrency:number)=>({burst,quota,concurrency});
const policy=(read:boolean):QuotaPolicy=>({burstWindowSeconds:10,rollingWindowSeconds:60,leaseSeconds:30,
  limits:{agent:limit(read?16:64,read?8:64,2),user:limit(5000,5000,16),
    service:limit(5000,5000,16),tenant:limit(100000,100000,64),tool:limit(50000,50000,32)}});
export class LocalQuotaError extends Error{
  constructor(readonly response:Response){super("quota admission unavailable");}
}
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
/** Trusted Local REST composition. One lease per request, not per nested effect.
 * Call enter only after current authorization and emergency-stop checks.
 * Never accept subject, policy, lease or deadline from the request body. */
export function createLocalAgentQuotaBoundary(db:D1Database,ctx:RequestContext,
  toolId:"example_resource.rename"|"workhub.inquiry.classify"){
  const risk=toolId==="example_resource.rename"?"write":"read";
  const limiter=createAgentRateLimiter(new D1AgentQuotaStore(db,"local"),{[risk]:policy(risk==="read")});
  const sink=new D1DurableAuditStore({db,environment:"local"});
  let lease:QuotaLease|undefined,owner:Agent|undefined,tenantId:string|undefined;
  const unavailable=()=>noStore(apiErrorResponse({status:503,code:"quota_unavailable",
    message:"Execution limit unavailable; check current state before any new action"},ctx.requestId));
  function assertDeadline(){
    if(!lease||Date.now()>=lease.expiresAtMs)throw new LocalQuotaError(unavailable());
  }
  return {
    async enter(actor:Agent,scopeId:string):Promise<void>{
      if(lease){
        if(!owner||!sameAiAgent(owner,actor)||tenantId!==scopeId)throw new LocalQuotaError(unavailable());
        assertDeadline();return;
      }
      const subject:QuotaSubject={actor:{...actor},tenantId:scopeId,toolId,risk};
      const decision=await limiter.acquire(subject);
      if(decision.kind==="unavailable")throw new LocalQuotaError(unavailable());
      if(decision.kind==="reject"){
        try{await sink.append(quotaRejectionAudit(subject,decision,ctx));}
        catch{throw new LocalQuotaError(unavailable());}
        throw new LocalQuotaError(noStore(quotaRejectionResponse(decision,ctx.requestId)));
      }
      lease=decision.lease;owner={...actor};tenantId=scopeId;
      assertDeadline();
    },
    assertDeadline,
    /** Call only after known settlement of all effects. Never release on
     * unknown mutation outcomes, or merely because an HTTP timeout elapsed. */
    async finish(response:Response,settled:boolean):Promise<Response>{
      if(!lease||!settled)return response;
      if(!await limiter.release(lease))return unavailable();
      lease=undefined;return response;
    },
  };
}
