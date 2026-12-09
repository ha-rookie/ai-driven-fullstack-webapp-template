import {D1AgentQuotaStore,type QuotaExecutionReference} from "../../infrastructure/d1-agent-quota-store";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import type {AuditActorIdentity,RequestContext} from "../audit/types";
import {apiErrorResponse} from "../http/api-error";
import {createAgentRateLimiter,quotaRejectionAudit,quotaRejectionResponse,
  type QuotaLease,type QuotaPolicy,type QuotaSubject,type QuotaRejection} from "./agent-rate-limit";
import {sameAiAgent} from "./ai-operation-control";

type Agent=Extract<AuditActorIdentity,{actorType:"agent"}>;
type Tool="example_resource.rename"|"workhub.inquiry.classify"|"workhub.travel.search"|"workhub.travel.createDraft";
const limit=(burst:number,quota:number,concurrency:number)=>({burst,quota,concurrency});
const policy=(read:boolean):QuotaPolicy=>({burstWindowSeconds:10,rollingWindowSeconds:60,leaseSeconds:30,
  limits:{agent:limit(read?16:64,read?8:64,2),user:limit(5000,5000,16),
    service:limit(5000,5000,16),tenant:limit(100000,100000,64),tool:limit(50000,50000,32)}});
/** Transport-neutral error; only the HTTP adapter translates it into Response.
 * Future MCP composition maps the same typed rejection without changing policy. */
export class AgentQuotaAdmissionError extends Error{
  constructor(readonly rejection?:QuotaRejection){super(rejection?"rate_limited":"quota_unavailable");}
}
/** Trusted Local/Test composition shared by REST and future MCP handlers.
 * Caller retains current authorization, emergency stop, and effect fences.
 * Never use caller-provided quota policy, actor, scope or lease. */
export function createLocalAgentQuotaSession(db:D1Database,ctx:RequestContext,toolId:Tool,environment:"local"|"test"="local"){
  if(toolId!=="example_resource.rename"&&toolId!=="workhub.inquiry.classify"&&toolId!=="workhub.travel.search"&&toolId!=="workhub.travel.createDraft")throw new AgentQuotaAdmissionError();
  const risk=toolId==="example_resource.rename"||toolId==="workhub.travel.createDraft"?"write":"read";
  const store=new D1AgentQuotaStore(db,environment);
  const limiter=createAgentRateLimiter(store,{[risk]:policy(risk==="read")});
  const sink=new D1DurableAuditStore({db,environment});
  let lease:QuotaLease|undefined,owner:Agent|undefined,tenantId:string|undefined,reference:QuotaExecutionReference|undefined;
  let closed=false,ready=false;
  function assertDeadline(){
    if(closed||!lease||!ready||Date.now()>=lease.expiresAtMs)throw new AgentQuotaAdmissionError();
  }
  return {
    setExecutionReference(ref:QuotaExecutionReference){
      if(closed||lease||reference||risk!=="write")throw new AgentQuotaAdmissionError();
      reference={...ref};
    },
    async enter(actor:Agent,scopeId:string):Promise<void>{
      if(closed)throw new AgentQuotaAdmissionError();
      if(lease){
        if(!owner||!sameAiAgent(owner,actor)||tenantId!==scopeId)throw new AgentQuotaAdmissionError();
        assertDeadline();return;
      }
      const subject:QuotaSubject={actor:{...actor},tenantId:scopeId,toolId,risk};
      const decision=await limiter.acquire(subject);
      if(decision.kind==="unavailable")throw new AgentQuotaAdmissionError();
      if(decision.kind==="reject"){
        try{await sink.append(quotaRejectionAudit(subject,decision,ctx));}
        catch{throw new AgentQuotaAdmissionError();}
        throw new AgentQuotaAdmissionError(decision);
      }
      lease=decision.lease;owner={...actor};tenantId=scopeId;
      if(reference){
        try{await store.bindExecution(lease,reference,actor,scopeId);}
        catch{
          // Binding occurs before release/claim or effect. No business execution
          // has begun, so the owner can safely release this failed admission.
          await limiter.release(lease);closed=true;throw new AgentQuotaAdmissionError();
        }
      }
      ready=true;assertDeadline();
    },
    assertDeadline,
    /** Only the trusted caller can report known settlement; no force release. */
    async settle(settled:boolean):Promise<boolean>{
      if(!settled){closed=true;return true;}
      if(closed)return false;
      closed=true;
      return !lease||await limiter.release(lease);
    },
  };
}
export class LocalQuotaError extends Error{
  constructor(readonly response:Response){super("quota admission unavailable");}
}
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
/** HTTP adapter only; no separate limiter or policy. */
export function createLocalAgentQuotaBoundary(db:D1Database,ctx:RequestContext,toolId:Tool){
  const session=createLocalAgentQuotaSession(db,ctx,toolId);
  const unavailable=()=>noStore(apiErrorResponse({status:503,code:"quota_unavailable",
    message:"Execution limit unavailable; check current state before any new action"},ctx.requestId));
  const convert=(e:unknown)=>new LocalQuotaError(e instanceof AgentQuotaAdmissionError&&e.rejection?
    noStore(quotaRejectionResponse(e.rejection,ctx.requestId)):unavailable());
  return {
    setExecutionReference:session.setExecutionReference,
    async enter(actor:Agent,scopeId:string){
      try{await session.enter(actor,scopeId);}catch(e){throw convert(e);}
    },
    assertDeadline(){try{session.assertDeadline();}catch(e){throw convert(e);}},
    async finish(response:Response,settled:boolean):Promise<Response>{
      return await session.settle(settled)?response:unavailable();
    },
  };
}
