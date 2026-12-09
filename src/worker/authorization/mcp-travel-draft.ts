import {createWorkhubTravelDraftPorts} from "../workhub-business-api";
import {TravelRequestError} from "../../reference/workhub/travel-request";
import {D1OperationModeStore} from "../../infrastructure/d1-operation-mode-store";
import {OperationModeGuard} from "../http/operation-mode";
import {apiErrorResponse} from "../http/api-error";
import {D1DurableAuditStore,type AuditEvent,type AuditLogger,type RequestContext} from "../audit";
import {sha256Text} from "../audit/durable-audit-store";
import {createLocalAiBoundary,sameAiAgent,travelDraftAction} from "./ai-operation-control";
import {D1AgentRegistry,isCurrentAgent,registeredAgentDependencies} from "./actor-registry";
import type {ActorGuardDependencies} from "./actor-guard";
import {createLocalAgentQuotaBoundary,LocalQuotaError} from "./local-agent-quota";
import {createLocalUsageRequest} from "./local-usage-meter";
import {isWorkhubDemoEnabled} from "../workhub-login";

const scopeId="workhub-company";
export const travelDraftEgressGrants:ActorGuardDependencies["loadEgressGrants"]=async scope=>
  scope===scopeId?[{scopeId,toolId:travelDraftAction.toolId,action:travelDraftAction.action,mode:"write"}]:[];
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const fail=(ctx:RequestContext,status:number,code:string)=>noStore(apiErrorResponse({status,code,message:"Draft request cannot be completed"},ctx.requestId));
const keys=["destinationOfficeItemId","startDate","endDate","purpose","idempotencyKey"] as const;
function parse(raw:unknown){
  if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype||Reflect.ownKeys(raw).length!==keys.length)return null;
  const fields:Record<string,string>={};
  for(const key of keys){
    const d=Object.getOwnPropertyDescriptor(raw,key);
    if(!d||!("value" in d)||typeof d.value!=="string")return null;
    fields[key]=d.value;
  }
  if(!/^[A-Za-z0-9._:-]{1,128}$/u.test(fields.destinationOfficeItemId)||
    !/^\d{4}-\d{2}-\d{2}$/u.test(fields.startDate)||!/^\d{4}-\d{2}-\d{2}$/u.test(fields.endDate)||
    !fields.purpose.trim()||fields.purpose.length>2000||[...fields.purpose].some(c=>{const n=c.charCodeAt(0);return (n<32||n===127)&&![9,10,13].includes(n);})||
    !/^[A-Za-z0-9._:-]{16,128}$/u.test(fields.idempotencyKey))return null;
  return {destinationOfficeItemId:fields.destinationOfficeItemId,startDate:fields.startDate,endDate:fields.endDate,
    purpose:fields.purpose.trim(),idempotencyKey:fields.idempotencyKey};
}
class DraftDenied extends Error{}
/** Only a draft, never a submitted workflow or final approval. */
export async function executeLocalMcpTravelDraft(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_MCP_ENABLED?:string;WORKHUB_DEMO_MODE?:string},
  ctx:RequestContext,audit:AuditLogger,raw:unknown):Promise<Response>{
  const url=new URL(request.url);
  if(env.RUNTIME_ENVIRONMENT!=="local"||env.WORKHUB_MCP_ENABLED!=="true"||
    !isWorkhubDemoEnabled("local",env.WORKHUB_DEMO_MODE)||
    !["http:","https:"].includes(url.protocol)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    url.pathname!=="/api/local/mcp"||request.method!=="POST"||url.search||url.hash||url.username||url.password||
    request.headers.has("cookie")||(request.headers.has("origin")&&request.headers.get("origin")!==url.origin))
    return fail(ctx,403,"forbidden");
  const input=parse(raw);
  if(!input)return fail(ctx,400,"invalid_input");
  const db=env.DB,registry=new D1AgentRegistry(db,"local");
  const quota=createLocalAgentQuotaBoundary(db,ctx,"workhub.travel.createDraft"),usage=createLocalUsageRequest(db,ctx);
  const sink=new D1DurableAuditStore({db,environment:"local"}),events:AuditEvent[]=[];
  const actorPolicy={now:Date.now,loadEgressGrants:travelDraftEgressGrants,
    audit:{write:(event:AuditEvent)=>{audit.write(event);events.push(event);}}};
  let response:Response,settled=true;
  try{
    if(!isCurrentAgent(await registry.resolve(request),Date.now()))return fail(ctx,401,"authentication_required");
    const mode=new OperationModeGuard(new D1OperationModeStore(db,"local"),{environment:"local",retryAfterSeconds:30});
    const control=createLocalAiBoundary(env,mode,request),target={scopeId,resourceId:scopeId};
    const deps=registeredAgentDependencies(request,registry,db,{...actorPolicy,
      loadResourceAccess:async(_actor,t)=>({scopeId,allowed:t.scopeId===scopeId&&t.resourceId===scopeId})});
    const admission=await control.check("workhub.travel.createDraft","start",target,deps,ctx);
    if(!admission.allowed)throw new DraftDenied();
    const actor=admission.actor;
    await quota.enter(actor,scopeId);
    usage.observe(actor,scopeId,travelDraftAction.toolId);
    const check=async()=>{
      quota.assertDeadline();
      const next=await control.check("workhub.travel.createDraft","start",target,deps,ctx);
      if(!next.allowed||!sameAiAgent(actor,next.actor))throw new DraftDenied();
    };
    const id="mcp-travel-"+await sha256Text(JSON.stringify(["local",actor.actorId,actor.agentInstanceId,
      actor.clientId,actor.delegatedUserId,travelDraftAction.toolId,input.idempotencyKey]));
    const ports=createWorkhubTravelDraftPorts(db,id,actor.actorId);
    const command={principalId:actor.delegatedUserId,destinationOfficeItemId:input.destinationOfficeItemId,
      startDate:input.startDate,endDate:input.endDate,purpose:input.purpose};
    if(!(await ports.offices()).some(office=>office.item.id===command.destinationOfficeItemId))
      throw new TravelRequestError("office_unavailable","office unavailable");
    await check();
    let replay=false;
    const draft=await usage.invoke(async()=>{
      try{return await ports.create(command);}
      catch(e){
        if(!(e instanceof TravelRequestError)||e.code!=="conflict")throw e;
        await check();
        let old;
        try{old=await ports.get(actor.delegatedUserId);}catch{throw e;}
        if(old.status!=="draft"||old.version!==1||old.destinationOfficeItemId!==command.destinationOfficeItemId||
          old.startDate!==command.startDate||old.endDate!==command.endDate||old.purpose!==command.purpose)throw e;
        replay=true;return old;
      }
    });
    // Durable outcome has no purpose, key or credential. No fake rollback on failure.
    const event:AuditEvent={...ctx,category:"mutation",action:travelDraftAction.toolId,outcome:"success",
      actorId:actor.actorId,actorIdentity:actor,scopeId,resourceType:"workhub.travel_request",resourceId:draft.id,
      reason:replay?"draft_replayed":"draft_created"};
    await sink.append(event);
    await ports.refresh();
    await check();
    response=noStore(Response.json({id:draft.id,state:"draft",version:1,humanReviewRequired:true}));
  }catch(e){
    settled=e instanceof DraftDenied||e instanceof LocalQuotaError||e instanceof TravelRequestError;
    response=e instanceof LocalQuotaError?e.response:e instanceof DraftDenied?fail(ctx,403,"forbidden"):
      e instanceof TravelRequestError?fail(ctx,e.code==="conflict"?409:400,e.code):fail(ctx,503,"draft_unavailable");
  }
  try{for(const event of events)await sink.append(event);}
  catch{settled=false;response=fail(ctx,503,"draft_unavailable");}
  return quota.finish(await usage.finish(response,settled),settled);
}
