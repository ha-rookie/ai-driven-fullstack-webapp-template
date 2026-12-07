import {createWorkhubTravelSearchPorts} from "../workhub-business-api";
import {WORKHUB_TRAVEL_RESOURCE_TYPE} from "../../reference/workhub/travel-request";
import {D1OperationModeStore} from "../../infrastructure/d1-operation-mode-store";
import {OperationModeGuard} from "../http/operation-mode";
import {apiErrorResponse} from "../http/api-error";
import {D1DurableAuditStore,type AuditEvent,type AuditLogger,type RequestContext} from "../audit";
import {SearchRequestError,InMemorySearchCursorCodec} from "../search";
import {createLocalAiBoundary,sameAiAgent,travelSearchAction} from "./ai-operation-control";
import {D1AgentRegistry,isCurrentAgent,registeredAgentDependencies} from "./actor-registry";
import {searchWithRegisteredAgent,AgentSearchDenied} from "./actor-search";
import type {ActorGuardDependencies} from "./actor-guard";
import {createLocalAgentQuotaBoundary,LocalQuotaError} from "./local-agent-quota";
import {createLocalUsageRequest} from "./local-usage-meter";
import {isWorkhubDemoEnabled} from "../workhub-login";

export const travelSearchScopeId="workhub-company";
export const travelSearchEgressGrants:ActorGuardDependencies["loadEgressGrants"]=async scope=>
  scope===travelSearchScopeId?[{scopeId:scope,toolId:travelSearchAction.toolId,action:travelSearchAction.action,mode:"read"}]:[];
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const fail=(ctx:RequestContext,status:number,code:string)=>noStore(apiErrorResponse({status,code,message:"Search request cannot be completed"},ctx.requestId));
const queryText=(raw:unknown):string|null=>{
  if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)return null;
  const keys=Reflect.ownKeys(raw),field=Object.getOwnPropertyDescriptor(raw,"text");
  if(keys.length!==1||!field||!("value" in field)||typeof field.value!=="string"||!field.value.trim()||field.value.length>512)return null;
  return field.value;
};

/** Local-only MCP adapter; no query DSL, cursor, totals, export, or external provider.
 * Use the normal Web ACL/hydration and current agent capability intersection.
 * Scope-level admission is distinct from each resource's authorization. */
export async function executeLocalMcpTravelSearch(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_MCP_ENABLED?:string;WORKHUB_DEMO_MODE?:string},
  ctx:RequestContext,audit:AuditLogger,raw:unknown):Promise<Response>{
  const url=new URL(request.url);
  if(env.RUNTIME_ENVIRONMENT!=="local"||env.WORKHUB_MCP_ENABLED!=="true"||
    !isWorkhubDemoEnabled("local",env.WORKHUB_DEMO_MODE)||
    !["http:","https:"].includes(url.protocol)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    url.pathname!=="/api/local/mcp"||request.method!=="POST"||url.search||url.hash||url.username||url.password||
    request.headers.has("cookie")||(request.headers.has("origin")&&request.headers.get("origin")!==url.origin))
    return fail(ctx,403,"forbidden");
  const text=queryText(raw);
  if(text===null)return fail(ctx,400,"invalid_input");
  const db=env.DB,registry=new D1AgentRegistry(db,"local");
  const scopeId=travelSearchScopeId,scopeTarget={scopeId,resourceId:scopeId};
  const quota=createLocalAgentQuotaBoundary(db,ctx,"workhub.travel.search");
  const usage=createLocalUsageRequest(db,ctx);
  const sink=new D1DurableAuditStore({db,environment:"local"});
  const events:AuditEvent[]=[];
  const actorPolicy={now:Date.now,loadEgressGrants:travelSearchEgressGrants,
    audit:{write:(event:AuditEvent)=>{audit.write(event);events.push(event);}}};
  let response:Response;
  try{
    if(!isCurrentAgent(await registry.resolve(request),Date.now()))return fail(ctx,401,"authentication_required");
    const mode=new OperationModeGuard(new D1OperationModeStore(db,"local"),{environment:"local",retryAfterSeconds:30});
    const control=createLocalAiBoundary(env,mode,request);
    const deps=registeredAgentDependencies(request,registry,db,{...actorPolicy,
      loadResourceAccess:async(_actor,target)=>({scopeId,allowed:target.scopeId===scopeId&&target.resourceId===scopeId})});
    const admitted=await control.check("workhub.travel.search","start",scopeTarget,deps,ctx);
    if(!admitted.allowed)response=fail(ctx,403,"forbidden");
    else{
      const actor=admitted.actor;
      await quota.enter(actor,scopeId);
      usage.observe(actor,scopeId,travelSearchAction.toolId);
      const check=async()=>{
        quota.assertDeadline();
        const next=await control.check("workhub.travel.search","start",scopeTarget,deps,ctx);
        if(!next.allowed||!sameAiAgent(actor,next.actor))throw new AgentSearchDenied();
      };
      const ports=createWorkhubTravelSearchPorts(db,"local");
      await check();
      const result=await usage.invoke(()=>searchWithRegisteredAgent({
        request,db,registry,scopeId,context:ctx,
        query:{text,categories:["requests"],limit:20},
        policy:{definitionFor:type=>type===WORKHUB_TRAVEL_RESOURCE_TYPE?travelSearchAction:null,
          userAuthorization:ports.authorization,actorPolicy,
          loadResourceAccess:async(type,identity,target)=>({scopeId,allowed:type===WORKHUB_TRAVEL_RESOURCE_TYPE&&
            identity.actorType==="agent"&&target.scopeId===scopeId&&
            await ports.canRead(identity.delegatedUserId,target.resourceId)})},
        provider:{search:async input=>{await check();return ports.provider.search(input);}},
        hydrator:ports.hydrator,cursorCodec:new InMemorySearchCursorCodec(),
      }));
      await check();
      // No raw provider cursor, candidate count, other categories or hidden result hints.
      response=noStore(Response.json({results:result.results.map(r=>({
        resourceType:r.resourceType,resourceId:r.resourceId,category:r.category,title:r.title,
        ...(r.snippet===undefined?{}:{snippet:r.snippet}),
        ...(r.actionTarget===undefined?{}:{actionTarget:r.actionTarget}),
        ...(r.sourceUpdatedAt===undefined?{}:{sourceUpdatedAt:r.sourceUpdatedAt})
      })),coverage:"bounded_first_page"}));
    }
  }catch(error){
    response=error instanceof LocalQuotaError?error.response:error instanceof SearchRequestError?fail(ctx,400,"invalid_input"):
      error instanceof AgentSearchDenied?fail(ctx,403,"forbidden"):fail(ctx,503,"search_unavailable");
  }
  try{for(const event of events)await sink.append(event);}
  catch{response=fail(ctx,503,"search_unavailable");}
  return quota.finish(await usage.finish(response,true),true);
}
