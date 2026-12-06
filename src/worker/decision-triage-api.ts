import {createLocalUsageRequest} from "./authorization/local-usage-meter";
import {createLocalAgentQuotaBoundary,LocalQuotaError} from "./authorization/local-agent-quota";
import {createLocalAiBoundary,sameAiAgent} from "./authorization/ai-operation-control";
import {AIProviderError} from "../server/ai/provider";
import {D1AgentRegistry,isCurrentAgent,registeredAgentDependencies,authorizeActorAction,
  type ActorActionDefinition,type ActorGuardDependencies} from "./authorization";
import {D1OperationModeStore} from "../infrastructure/d1-operation-mode-store";
import {findExampleResourceScopeId} from "../infrastructure/d1-example-resource-scope";
import {D1DurableAuditStore,type AuditLogger,type RequestContext} from "./audit";
import {readJsonBody,apiErrorResponse} from "./http";
import {OperationModeGuard,operationModeRejectionResponse} from "./http/operation-mode";
import {resolveWorkhubRuntimeEnvironment,isWorkhubDemoEnabled} from "./workhub-login";
import {createAuditedDecisionService} from "../server/ai/decision-audit";
import {createLocalInquiryProvider,inquiryDefinition,inquirySafetyRule,localInquiryProviderId,
  localInquiryModelId} from "../server/ai/local-inquiry-provider";

const path="/api/local/decision-triage";
export const triageScopeId="workhub-company";
const scopeId=triageScopeId;
export const triageAction:ActorActionDefinition={toolId:"workhub.inquiry.classify",action:"workhub.inquiry:classify",
  mode:"read",userPolicy:{"workhub.inquiry:classify":["employee"]}};
export const triageEgressGrants: ActorGuardDependencies["loadEgressGrants"]=async(s)=>s===scopeId?
  [{scopeId,toolId:triageAction.toolId,action:triageAction.action,mode:"read"}]:[];
const target=(v:unknown):v is string=>typeof v==="string"&&/^agent-approval-ref-[A-Za-z0-9._:-]{1,100}$/u.test(v);
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const error=(rid:string,status:number,code:string)=>noStore(apiErrorResponse({status,code,
  message:status===503?"Classification unavailable; use ordinary business workflow":"Classification request cannot be completed"},rid));
export function parseTriageInput(raw:unknown):{scopeId:string;resourceId:string;text:string}|null{
  if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)return null;
  const keys=Reflect.ownKeys(raw);
  if(keys.length!==3||!["scopeId","resourceId","text"].every(k=>keys.includes(k)))return null;
  const value=(k:string)=>Object.getOwnPropertyDescriptor(raw,k)?.value as unknown;
  const s=value("scopeId"),r=value("resourceId"),t=value("text");
  if(s!==scopeId||!target(r)||typeof t!=="string"||!t.trim()||t.length>8192)return null;
  return {scopeId:s,resourceId:r,text:t};
}
export interface LocalDecisionTriageEnv {
  DB:D1Database; RUNTIME_ENVIRONMENT?:string; WORKHUB_DEMO_MODE?:string; WORKHUB_DECISION_PROVIDER_MODE?:string;
}
function transportRejection(request:Request,env:LocalDecisionTriageEnv,rid:string):Response|null{
  const url=new URL(request.url);
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    (env.RUNTIME_ENVIRONMENT!==undefined&&env.RUNTIME_ENVIRONMENT!=="local"))return error(rid,404,"not_found");
  const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
  if(environment!=="local"||!isWorkhubDemoEnabled(environment,env.WORKHUB_DEMO_MODE))return error(rid,404,"not_found");
  if(request.method!=="POST")return error(rid,405,"method_not_allowed");
  if(url.search)return error(rid,400,"invalid_input");
  if(request.headers.has("cookie"))return error(rid,403,"forbidden");
  return null;
}
/** HTTP framing only. The trusted MCP adapter invokes the same execution boundary. */
export async function handleLocalDecisionTriageApi(request:Request,env:LocalDecisionTriageEnv,
  ctx:RequestContext,audit:AuditLogger):Promise<Response|null>{
  if(new URL(request.url).pathname!==path)return null;
  try{
    const rejected=transportRejection(request,env,ctx.requestId);
    if(rejected)return rejected;
    const body=await readJsonBody(request,{maxBytes:65536});
    if(!body.ok)return error(ctx.requestId,body.status,body.code);
    return await executeLocalDecisionTriage(request,env,ctx,audit,body.value);
  }catch{return error(ctx.requestId,503,"classification_unavailable");}
}
export async function executeLocalDecisionTriage(request:Request,env:LocalDecisionTriageEnv,
  ctx:RequestContext,audit:AuditLogger,raw:unknown):Promise<Response>{
  const rid=ctx.requestId;
  const quota=createLocalAgentQuotaBoundary(env.DB,ctx,"workhub.inquiry.classify");
  const usage=createLocalUsageRequest(env.DB,ctx);
  const finish=async(response:Response,settled:boolean)=>quota.finish(await usage.finish(response,settled),settled);
  try{
    const rejected=transportRejection(request,env,rid);
    if(rejected)return rejected;
    const input=parseTriageInput(raw);
    if(!input)return error(rid,400,"invalid_input");
    const environment="local";
    const db=env.DB,registry=new D1AgentRegistry(db,environment),now=()=>Date.now();
    const sink=new D1DurableAuditStore({db,environment});
    if(!isCurrentAgent(await registry.resolve(request),now())){
      await sink.append({requestId:rid,method:request.method,path:ctx.path,category:"authentication",
        action:"agent.authenticate",outcome:"failure",reason:"identity_unavailable"});
      return error(rid,401,"authentication_required");
    }
    const mode=new OperationModeGuard(new D1OperationModeStore(db,environment),{environment,retryAfterSeconds:30});
    const permitted=await mode.check(request);
    if(!permitted.allowed)return operationModeRejectionResponse(permitted,rid);
    const policy:Omit<ActorGuardDependencies,"resolveActor"|"loadMembership">={now,audit,
      loadResourceAccess:async(_actor,t)=>({scopeId:t.scopeId,allowed:t.scopeId===scopeId&&target(t.resourceId)&&
        await findExampleResourceScopeId(db,t.resourceId)===scopeId}),
      loadEgressGrants:triageEgressGrants};
    const deps=registeredAgentDependencies(request,registry,db,policy);
    const resource={scopeId:input.scopeId,resourceId:input.resourceId};
    const auth=await authorizeActorAction(resource,triageAction,deps,ctx);
    if(!auth.allowed||auth.actor.actorType!=="agent")return error(rid,403,"forbidden");
    const actor=auth.actor;
    const control=createLocalAiBoundary(env,mode,request);
    const check=async(stage:"start"|"provider_invoke"|"provider_publish")=>{
      const current=await control.check("workhub.inquiry.classify",stage,resource,deps,ctx);
      return current.allowed&&sameAiAgent(actor,current.actor);
    };
    if(!(await check("start")))return error(rid,403,"forbidden");
    await quota.enter(actor,resource.scopeId);
    usage.observe(actor,resource.scopeId,triageAction.toolId);
    const authorize=async()=>{
      quota.assertDeadline();
      return check("start");
    };
    const enabled=env.WORKHUB_DECISION_PROVIDER_MODE===undefined||env.WORKHUB_DECISION_PROVIDER_MODE==="local";
    const service=createAuditedDecisionService(inquiryDefinition,{[localInquiryProviderId]:()=>{
      const adapter=createLocalInquiryProvider();
      return {decide:async(r,signal)=>{
        quota.assertDeadline();
        if(!(await check("provider_invoke")))throw new AIProviderError("unavailable");
        if(signal.aborted)throw new AIProviderError("timeout");
        return usage.invoke(()=>adapter.decide(r,signal));
      }};
    }},
      enabled?{provider:localInquiryProviderId,model:localInquiryModelId,timeoutMs:1000}:{},
      {sink,request:ctx,actor,...resource,toolId:triageAction.toolId,operation:triageAction.action,
        authorizeProviderPublication:async()=>{quota.assertDeadline();return check("provider_publish");}});
    const result=await service.decide(input.text,{authorize,rule:()=>inquirySafetyRule(input.text)});
    quota.assertDeadline();
    if(result.route==="reject")return finish(error(rid,403,"forbidden"),true);
    if(!(await check("start")))return finish(error(rid,403,"forbidden"),true);
    if(result.source==="provider"&&!(await check("provider_publish")))return finish(error(rid,503,"classification_unavailable"),true);
    quota.assertDeadline();
    return finish(noStore(Response.json(result)),true);
  }catch(e){
    // This reference adapter is synchronous, network-free classification only.
    // No asynchronous business mutation survives the settled request.
    return finish(e instanceof LocalQuotaError?e.response:error(rid,503,"classification_unavailable"),true);
  }
}
