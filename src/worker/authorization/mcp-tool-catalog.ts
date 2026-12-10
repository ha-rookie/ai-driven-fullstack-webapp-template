import {canDiscoverAgentAction} from "./actor-guard";
import {D1AgentRegistry,isCurrentAgent} from "./actor-registry";
import {findScopeMembership} from "./membership";
import {writeAuditSafely} from "../audit/audit-logger";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import {isAiAuditErrorCategory} from "../audit/ai-trace";
import type {AuditActorIdentity,AuditEvent,AuditLogger,RequestContext} from "../audit/types";
import {executeLocalDecisionTriage,triageAction,triageEgressGrants,triageScopeId,
  type LocalDecisionTriageEnv} from "../decision-triage-api";
import {isWorkhubDemoEnabled} from "../workhub-login";
import {executeLocalMcpApproval,localApprovalAction,localApprovalEgressGrants} from "../agent-approval-api";
import {travelSearchAction,travelDraftAction} from "./ai-operation-control";
import {executeLocalMcpTravelSearch,travelSearchEgressGrants,travelSearchScopeId} from "./mcp-travel-search";

import {executeLocalMcpTravelDraft,travelDraftEgressGrants} from "./mcp-travel-draft";

export interface LocalMcpEnv extends LocalDecisionTriageEnv {WORKHUB_MCP_ENABLED?:string}
type ErrorCode="disabled"|"unauthorized"|"forbidden"|"invalid_input"|"rate_limited"|"usage_unconfirmed"|"conflict"|"unavailable";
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
const approvalIdPattern="^[A-Za-z0-9._:-]{1,128}$";
const approvalOutput=()=>({type:"object",additionalProperties:false,
  required:["id","state","revision","resourceId","targetVersion"],
  properties:{id:{type:"string",pattern:approvalIdPattern},state:{enum:["pending","executed"]},
    revision:{type:"integer",minimum:1},resourceId:{type:"string",pattern:"^agent-approval-ref-[A-Za-z0-9._:-]{1,100}$"},
    targetVersion:{type:"integer",minimum:1}}});
const proposalDescriptor=()=>({name:"example_resource.rename.propose",version:2,risk:"write" as const,
  description:"Request a rename for human review; never applies the rename. Reuse the same idempotencyKey for the same pending proposal; conflicts require human reconciliation.",
  inputSchema:{type:"object",additionalProperties:false,required:["scopeId","resourceId","expectedTargetVersion","name","reason","idempotencyKey"],
    properties:{scopeId:{type:"string",const:triageScopeId},resourceId:{type:"string",pattern:"^agent-approval-ref-[A-Za-z0-9._:-]{1,100}$"},
      expectedTargetVersion:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER},name:{type:"string",minLength:1,maxLength:120},
      reason:{type:"string",minLength:1,maxLength:512},idempotencyKey:{type:"string",pattern:"^[A-Za-z0-9._:-]{16,128}$"}}},
  outputSchema:approvalOutput()});
const executeDescriptor=()=>({name:"example_resource.rename.execute",version:1,risk:"write" as const,
  description:"Execute only the fixed previously human-approved rename at the expected proposal revision; never approve or retry automatically.",
  inputSchema:{type:"object",additionalProperties:false,required:["approvalId","expectedRevision"],
    properties:{approvalId:{type:"string",pattern:approvalIdPattern},expectedRevision:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER}}},
  outputSchema:approvalOutput()});
const travelSearchDescriptor=()=>({name:travelSearchAction.toolId,version:1,risk:"read" as const,
  description:"Find authorized Local travel requests using the same current ACL as Web search. Bounded first page only, not an exhaustive listing.",
  inputSchema:{type:"object",additionalProperties:false,required:["text"],properties:{text:{type:"string",minLength:1,maxLength:512}}},
  outputSchema:{type:"object",additionalProperties:false,required:["results","coverage"],properties:{
    coverage:{const:"bounded_first_page"},results:{type:"array",maxItems:20,items:{type:"object",additionalProperties:false,
      required:["resourceType","resourceId","category","title"],properties:{
        resourceType:{const:"workhub.travel_request"},resourceId:{type:"string"},category:{const:"requests"},title:{type:"string"},
        snippet:{type:"string"},actionTarget:{type:"string"},sourceUpdatedAt:{type:"string"}}}}}}});
const travelDraftDescriptor=()=>({name:travelDraftAction.toolId,version:1,risk:"write" as const,
  description:"Create an employee-owned Local travel draft only. Human must review and submit through Web; never starts workflow or approves. Reuse same idempotencyKey for identical unchanged draft.",
  inputSchema:{type:"object",additionalProperties:false,required:["destinationOfficeItemId","startDate","endDate","purpose","idempotencyKey"],
    properties:{destinationOfficeItemId:{type:"string",minLength:1,maxLength:128},startDate:{type:"string",pattern:"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
      endDate:{type:"string",pattern:"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},purpose:{type:"string",minLength:1,maxLength:2000},
      idempotencyKey:{type:"string",pattern:"^[A-Za-z0-9._:-]{16,128}$"}}},
  outputSchema:{type:"object",additionalProperties:false,required:["id","state","version","humanReviewRequired"],
    properties:{id:{type:"string"},state:{const:"draft"},version:{const:1},humanReviewRequired:{const:true}}}});
export type McpToolDescriptor=ReturnType<typeof descriptor>|ReturnType<typeof proposalDescriptor>|ReturnType<typeof executeDescriptor>|ReturnType<typeof travelSearchDescriptor>|ReturnType<typeof travelDraftDescriptor>;
const exact=(raw:unknown,keys:string[]):raw is Record<string,unknown>=>!!raw&&typeof raw==="object"&&
  Object.getPrototypeOf(raw)===Object.prototype&&Reflect.ownKeys(raw).length===keys.length&&
  keys.every(key=>{const d=Object.getOwnPropertyDescriptor(raw,key);return !!d&&"value" in d;});
type ListResult={kind:"ok";tools:readonly McpToolDescriptor[]}|Failure;
type CallResult={kind:"ok";result:unknown}|Failure;
type AgentIdentity=Extract<AuditActorIdentity,{actorType:"agent"}>;
type AuthorizedList={kind:"ok";tools:readonly McpToolDescriptor[];actor:AgentIdentity}|Failure;

/** Server-only reference adapter. The optional HTTP SDK owns framing and schema validation.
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
  async function inspectCatalog():Promise<AuthorizedList>{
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
      const tools:McpToolDescriptor[]=allowed?[descriptor()]:[];
      const approvalAllowed=await canDiscoverAgentAction(triageScopeId,localApprovalAction,{
        resolveActor:async()=>entry.actor,now:Date.now,
        loadMembership:(userId,scopeId)=>findScopeMembership(env.DB,userId,scopeId),
        loadEgressGrants:localApprovalEgressGrants,
      },true);
      if(approvalAllowed)tools.push(proposalDescriptor(),executeDescriptor());
      const searchAllowed=await canDiscoverAgentAction(travelSearchScopeId,travelSearchAction,{
        resolveActor:async()=>entry.actor,now:Date.now,
        loadMembership:(userId,scopeId)=>findScopeMembership(env.DB,userId,scopeId),
        loadEgressGrants:travelSearchEgressGrants,
      });
      if(searchAllowed)tools.push(travelSearchDescriptor());
      const draftAllowed=await canDiscoverAgentAction(travelSearchScopeId,travelDraftAction,{
        resolveActor:async()=>entry.actor,now:Date.now,
        loadMembership:(userId,scopeId)=>findScopeMembership(env.DB,userId,scopeId),
        loadEgressGrants:travelDraftEgressGrants,
      },true);
      if(draftAllowed)tools.push(travelDraftDescriptor());
      return {kind:"ok",tools,actor:{actorType:"agent",actorId:entry.actor.agentId,agentInstanceId:entry.actor.instanceId,
        clientId:entry.actor.clientId,delegatedUserId:entry.actor.delegatedUserId}};
    }catch{return fail("unavailable");}
  }
  async function list():Promise<ListResult>{
    const result=await inspectCatalog();
    return result.kind==="error"?result:{kind:"ok",tools:result.tools};
  }
  async function invoke(name:unknown,args:unknown):Promise<CallResult>{
    try{
      let response:Response;
      if(name===triageAction.toolId){
        response=await executeLocalDecisionTriage(request,env,ctx,audit,args);
      }else if(name===travelSearchAction.toolId){
        response=await executeLocalMcpTravelSearch(request,env,ctx,audit,args);
      }else if(name===travelDraftAction.toolId){
        response=await executeLocalMcpTravelDraft(request,env,ctx,audit,args);
      }else if(name===proposalDescriptor().name){
        if(!exact(args,["scopeId","resourceId","expectedTargetVersion","name","reason","idempotencyKey"])||typeof args.name!=="string"||typeof args.idempotencyKey!=="string")
          return fail("invalid_input");
        response=await executeLocalMcpApproval(request,env,ctx,audit,{kind:"propose",idempotencyKey:args.idempotencyKey,raw:{
          scopeId:args.scopeId,resourceId:args.resourceId,expectedTargetVersion:args.expectedTargetVersion,
          paramsJson:JSON.stringify({name:args.name}),reason:args.reason}});
      }else if(name===executeDescriptor().name){
        if(!exact(args,["approvalId","expectedRevision"])||typeof args.approvalId!=="string")
          return fail("invalid_input");
        response=await executeLocalMcpApproval(request,env,ctx,audit,{kind:"execute",approvalId:args.approvalId,
          raw:{expectedRevision:args.expectedRevision}});
      }else return fail("forbidden");
      if(response.ok){
        if(name===triageAction.toolId||name===travelSearchAction.toolId||name===travelDraftAction.toolId)return {kind:"ok",result:await response.json()};
        const raw=await response.json() as Record<string,unknown>;
        if(raw.state!==(name===proposalDescriptor().name?"pending":"executed"))return fail("unavailable");
        return {kind:"ok",result:{id:raw.id,state:raw.state,revision:raw.revision,resourceId:raw.resourceId,
          targetVersion:raw.targetVersion}};
      }
      if(response.status===400||response.status===413||response.status===422)return fail("invalid_input");
      if(response.status===401)return fail("unauthorized");
      if(response.status===403||response.status===404)return fail("forbidden");
      if(response.status===409)return fail("conflict");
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
  async function call(name:unknown,args:unknown):Promise<CallResult>{
    // Do not touch persistence for disabled or unsafe transport requests.
    const rejection=admission();if(rejection)return rejection;
    const available=await inspectCatalog();
    const actor=available.kind==="ok"?available.actor:undefined;
    const tool=available.kind==="ok"?available.tools.find(t=>t.name===name):undefined;
    const result=available.kind==="error"?available:tool?await invoke(tool.name,args):fail("forbidden");
    // Transport outcome, not proof of an effect or permission to retry.
    // An unauthorized or unknown name is never persisted.
    const category=result.kind==="error"?(isAiAuditErrorCategory(result.code)?result.code:"dependency_failure"):undefined;
    const event:AuditEvent={...ctx,category:"system",action:"mcp.tool.call",
      outcome:result.kind==="ok"?"success":"failure",scopeId:triageScopeId,
      resourceType:"mcp_tool",resourceId:tool?.name??"mcp.tool.call",
      ...(category?{reason:category}:{}),
      ...(actor?{actorId:actor.actorId,actorIdentity:actor,aiTrace:{stage:"tool_call",
        agentId:actor.actorId,agentInstanceId:actor.agentInstanceId,clientId:actor.clientId,
        delegatedUserId:actor.delegatedUserId,toolId:tool?.name??"mcp.tool.call",operation:"mcp.tool.call",
        ...(tool?{risk:tool.risk}:{}),...(category?{errorCategory:category}:{})}}:{})};
    writeAuditSafely(audit,event);
    try{await new D1DurableAuditStore({db:env.DB,environment:"local"}).append(event);}
    catch{return fail("unavailable");}
    return result;
  }
  return {list,call};
}
