import {canDiscoverAgentAction} from "./actor-guard";
import {D1AgentRegistry,isCurrentAgent} from "./actor-registry";
import {findScopeMembership} from "./membership";
import {writeAuditSafely} from "../audit/audit-logger";
import type {AuditLogger,RequestContext} from "../audit/types";
import {executeLocalDecisionTriage,triageAction,triageEgressGrants,triageScopeId,
  type LocalDecisionTriageEnv} from "../decision-triage-api";
import {isWorkhubDemoEnabled} from "../workhub-login";

export interface LocalMcpEnv extends LocalDecisionTriageEnv {WORKHUB_MCP_ENABLED?:string}
type ErrorCode="disabled"|"unauthorized"|"forbidden"|"invalid_input"|"rate_limited"|"usage_unconfirmed"|"unavailable";
type Failure={kind:"error";code:ErrorCode;retryAfterSeconds?:number};
const fail=(code:ErrorCode):Failure=>({kind:"error",code});
const descriptor=()=>({
  name:triageAction.toolId,version:1,risk:"read" as const,
  description:"Classify a local inquiry for review; does not change business data.",
  inputSchema:{type:"object",additionalProperties:false,required:["scopeId","resourceId","text"],
    properties:{scopeId:{type:"string",const:triageScopeId},resourceId:{type:"string",pattern:"^agent-approval-ref-[A-Za-z0-9._:-]{1,100}$"},
      text:{type:"string",minLength:1,maxLength:8192}}},
  outputSchema:{type:"object",additionalProperties:false,required:["decisionId","version","correlationId","route","source","threshold"],
    properties:{decisionId:{type:"string"},version:{type:"integer"},correlationId:{type:"string"},
      route:{enum:["auto","human_review","no_decision","reject"]},source:{enum:["rule","provider","none"]},
      choice:{enum:["incident","account","billing","other"]},probability:{type:"number",minimum:0,maximum:1},
      alternatives:{type:"array",maxItems:4,items:{type:"object",additionalProperties:false,required:["choice","probability"],
        properties:{choice:{enum:["incident","account","billing","other"]},probability:{type:"number",minimum:0,maximum:1}}}},
      providerId:{type:"string"},modelId:{type:"string"},threshold:{type:"number",minimum:0,maximum:1},
      errorCategory:{enum:["not_configured","invalid_request","unauthorized","rate_limited","timeout","unavailable","invalid_response"]}}}
});
export type McpToolDescriptor=ReturnType<typeof descriptor>;
type ListResult={kind:"ok";tools:readonly McpToolDescriptor[]}|Failure;
type CallResult={kind:"ok";result:unknown}|Failure;

/** Server-only reference adapter. No route or protocol is mounted here.
 * The future official SDK owns framing, input size and schema validation.
 * Neither metadata discovery nor an earlier successful call grants execution. */
export function createLocalMcpToolCatalog(request:Request,env:LocalMcpEnv,
  ctx:RequestContext,audit:AuditLogger){
  function admission():Failure|null{
    const url=new URL(request.url);
    if(env.RUNTIME_ENVIRONMENT!=="local"||env.WORKHUB_MCP_ENABLED!=="true"||
      !isWorkhubDemoEnabled("local",env.WORKHUB_DEMO_MODE)||
      !["http:","https:"].includes(url.protocol)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
      url.pathname!=="/api/local/mcp")return fail("disabled");
    if(request.method!=="POST"||url.search||url.hash||url.username||url.password)return fail("invalid_input");
    const origin=request.headers.get("origin");
    if(request.headers.has("cookie")||(origin!==null&&origin!==url.origin))return fail("forbidden");
    return null;
  }
  const denied=()=>writeAuditSafely(audit,{...ctx,category:"authorization",action:"actor.authorize",
    outcome:"failure",reason:"mcp_tool_denied"});
  async function list():Promise<ListResult>{
    const rejection=admission();if(rejection)return rejection;
    try{
      const registry=new D1AgentRegistry(env.DB,"local");
      const entry=await registry.resolve(request);
      if(!isCurrentAgent(entry,Date.now())){denied();return fail("unauthorized");}
      const allowed=await canDiscoverAgentAction(triageScopeId,triageAction,{
        resolveActor:async()=>entry.actor,now:Date.now,
        loadMembership:(userId,scopeId)=>findScopeMembership(env.DB,userId,scopeId),
        loadEgressGrants:triageEgressGrants,
      });
      return {kind:"ok",tools:allowed?[descriptor()]:[]};
    }catch{return fail("unavailable");}
  }
  async function call(name:unknown,args:unknown):Promise<CallResult>{
    const available=await list();
    if(available.kind==="error")return available;
    if(name!==triageAction.toolId||available.tools.length!==1){denied();return fail("forbidden");}
    try{
      const response=await executeLocalDecisionTriage(request,env,ctx,audit,args);
      if(response.ok)return {kind:"ok",result:await response.json()};
      if(response.status===400||response.status===413||response.status===422)return fail("invalid_input");
      if(response.status===401)return fail("unauthorized");
      if(response.status===403||response.status===404)return fail("forbidden");
      if(response.status===429){
        const seconds=Number(response.headers.get("retry-after"));
        return {kind:"error",code:"rate_limited",...(Number.isSafeInteger(seconds)&&seconds>0?{retryAfterSeconds:seconds}:{})};
      }
      if(response.status===503){
        const body:unknown=await response.json();
        if(body&&typeof body==="object"&&"error" in body&&body.error&&typeof body.error==="object"&&
          "code" in body.error&&body.error.code==="usage_unconfirmed")return fail("usage_unconfirmed");
      }
      return fail("unavailable");
    }catch{return fail("unavailable");}
  }
  return {list,call};
}
