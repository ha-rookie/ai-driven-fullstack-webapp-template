import {createLocalUsageRequest,reconcileApprovedRenameUsage} from "./authorization/local-usage-meter";
import {createLocalAgentQuotaBoundary,LocalQuotaError} from "./authorization/local-agent-quota";
import {createLocalAiBoundary,sameAiAgent} from "./authorization/ai-operation-control";
import { AgentApprovalService, AgentApprovalError, D1AgentApprovalStore, D1AgentRegistry,
  authorizeActorAction, findScopeMembership, registeredAgentDependencies, resolveHumanActor,
  type ActorGuardDependencies, type ActorActionDefinition, type AgentApprovalRecord } from "./authorization";
import { D1WorkflowStore } from "./workflow/d1-store";
import { D1OperationModeStore } from "../infrastructure/d1-operation-mode-store";
import { findExampleResourceScopeId } from "../infrastructure/d1-example-resource-scope";
import { createApprovedRenameAdapter, approvedRenameAction, validApprovedRenameParams } from "./authorization/agent-approved-rename";
import { D1DurableAuditStore, type AuditEvent, type AuditLogger, type RequestContext } from "./audit";
import { readJsonBody, apiErrorResponse, requireCsrfProtection, csrfGuardFailureResponse } from "./http";
import { OperationModeGuard, operationModeRejectionResponse } from "./http/operation-mode";
import { resolveWorkhubRuntimeEnvironment, isWorkhubDemoEnabled } from "./workhub-login";
import { DEFAULT_SESSION_POLICY, type SessionPolicy } from "./auth";

const prefix="/api/local/agent-approvals";
const scopeId="workhub-company";
const approverId="workhub-demo-ren";
export const localApprovalAction:ActorActionDefinition={toolId:"example_resource.rename",action:approvedRenameAction,mode:"write",
  userPolicy:{[approvedRenameAction]:["employee"]}};
const action=localApprovalAction;
export const localApprovalEgressGrants:ActorGuardDependencies["loadEgressGrants"]=async(scope)=>scope===scopeId?
  [{scopeId,toolId:action.toolId,action:action.action,mode:"write"}]:[];
const humanDecision:ActorActionDefinition={toolId:"example_resource.approval",action:"example_resource:approve",mode:"write",
  userPolicy:{"example_resource:approve":["manager"]}};
const isId=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9._:-]{1,128}$/u.test(v);
const isTarget=(id:string)=>id.startsWith("agent-approval-ref-")&&isId(id);
const json=(value:unknown)=>Response.json(value,{headers:{"cache-control":"no-store"}});
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const error=(rid:string,status:number,code:string)=>noStore(apiErrorResponse({status,code,
  message:status===503?"Approval service unavailable; check current state before any new action":"Approval request cannot be completed"},rid));
const publicRecord=(p:AgentApprovalRecord)=>({id:p.id,state:p.state,revision:p.revision,
  resourceId:p.resourceId,requesterId:p.requesterId,agentId:p.agent.actorId,approverId:p.approverId,
  targetVersion:p.targetVersion,paramsJson:p.paramsJson,reason:p.reason,expiresAt:p.expiresAt,
  decidedBy:p.decidedBy});
const statusFor=(code:string)=>code==="invalid_input"?400:code==="forbidden"||code==="not_found"?403:
  code==="execution_unknown"?503:409;

/** Local Reference composition only. No external provider, credential issuance,
 * MCP transport, production activation or product-wide approval role. */
export async function handleLocalAgentApprovalApi(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_DEMO_MODE?:string},
  ctx:RequestContext,sessionPolicy:SessionPolicy,audit:AuditLogger):Promise<Response|null>{
  const url=new URL(request.url);
  if(url.pathname!==prefix&&!url.pathname.startsWith(prefix+"/"))return null;
  return runLocalAgentApproval(request,env,ctx,sessionPolicy,audit,url.pathname.slice(prefix.length));
}

type ApprovalEnv={DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_DEMO_MODE?:string};
type AgentApprovalCommand={kind:"propose";raw:unknown;idempotencyKey:string}|{kind:"execute";approvalId:string;raw:unknown};
/** Internal MCP entrypoint: only server-selected agent commands; never human decisions. */
export async function executeLocalMcpApproval(request:Request,env:ApprovalEnv&{WORKHUB_MCP_ENABLED?:string},
  ctx:RequestContext,audit:AuditLogger,command:AgentApprovalCommand):Promise<Response>{
  const url=new URL(request.url),origin=request.headers.get("origin");
  if(env.RUNTIME_ENVIRONMENT!=="local"||env.WORKHUB_MCP_ENABLED!=="true"||
    url.pathname!=="/api/local/mcp"||request.method!=="POST"||
    request.headers.has("cookie")||url.search||url.hash||url.username||url.password||
    (origin!==null&&origin!==url.origin))return error(ctx.requestId,403,"forbidden");
  if(command.kind==="execute"&&!isId(command.approvalId))return error(ctx.requestId,400,"invalid_request");
  return runLocalAgentApproval(request,env,ctx,DEFAULT_SESSION_POLICY,audit,
    command.kind==="propose"?"/propose":"/"+command.approvalId+"/execute",command);
}

async function runLocalAgentApproval(request:Request,env:ApprovalEnv,ctx:RequestContext,
  sessionPolicy:SessionPolicy,audit:AuditLogger,tail:string,command?:AgentApprovalCommand):Promise<Response>{
  const url=new URL(request.url);
  const rid=ctx.requestId;
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    (env.RUNTIME_ENVIRONMENT!==undefined&&env.RUNTIME_ENVIRONMENT!=="local"))return error(rid,404,"not_found");
  const quota=createLocalAgentQuotaBoundary(env.DB,ctx,"example_resource.rename");
  const usage=createLocalUsageRequest(env.DB,ctx);
  const finish=async(response:Response,settled:boolean)=>quota.finish(await usage.finish(response,settled),settled);
  try{
    const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
    if(environment!=="local"||!isWorkhubDemoEnabled(environment,env.WORKHUB_DEMO_MODE))
      return error(rid,404,"not_found");
    if(url.search)return error(rid,400,"invalid_request");
    const match=tail.match(/^\/([A-Za-z0-9._:-]{1,128})\/(decide|execute)$/u);
    const list=tail===""&&request.method==="GET";
    const propose=tail==="/propose"&&request.method==="POST";
    const decide=match?.[2]==="decide"&&request.method==="POST";
    const execute=match?.[2]==="execute"&&request.method==="POST";
    if(!list&&!propose&&!decide&&!execute)return error(rid,405,"method_not_allowed");
    const agentPath=propose||execute;
    const db=env.DB,registry=new D1AgentRegistry(db,environment);
    const store=new D1AgentApprovalStore(db,true),now=()=>Date.now();
    // Mixed credentials are rejected; neither path can fall back to the other.
    if(agentPath?request.headers.has("cookie"):request.headers.has("authorization"))
      return error(rid,403,"forbidden");
    const resolveActor=agentPath?async()=>(await registry.resolve(request))?.actor??null:
      ()=>resolveHumanActor(request,db,new Date(now()),sessionPolicy);
    const initial=await resolveActor();
    if(!initial){
      if(agentPath)await new D1DurableAuditStore({db,environment}).append({
        requestId:rid,method:request.method,path:ctx.path,category:"authentication",action:"agent.authenticate",
        outcome:"failure",reason:"identity_unavailable"});
      return error(rid,401,"authentication_required");
    }
    if(!agentPath&&initial.type!=="human")return error(rid,403,"forbidden");
    if(!agentPath&&initial.type==="human"&&initial.userId!==approverId)return error(rid,403,"forbidden");
    const mode=new OperationModeGuard(new D1OperationModeStore(db,environment),{environment,retryAfterSeconds:30});
    const allowed=await mode.check(request);
    if(!allowed.allowed)return operationModeRejectionResponse(allowed,rid);
    if(!agentPath){
      const csrf=await requireCsrfProtection(request);
      if(!csrf.allowed)return noStore(csrfGuardFailureResponse(csrf,rid));
    }
    const events:AuditEvent[]=[];
    const policy:Omit<ActorGuardDependencies,"resolveActor"|"loadMembership">={
      now,audit:{write:event=>{audit.write(event);if(event.action.startsWith("agent_approval.")||(agentPath&&event.action==="actor.authorize"))events.push(event);}},
      loadResourceAccess:async(_actor,target)=>({scopeId:target.scopeId,allowed:target.scopeId===scopeId&&
        isTarget(target.resourceId)&&await findExampleResourceScopeId(db,target.resourceId)===scopeId}),
      loadEgressGrants:localApprovalEgressGrants,
    };
    const deps:ActorGuardDependencies=agentPath?registeredAgentDependencies(request,registry,db,policy):
      {...policy,resolveActor,loadMembership:(id,scope)=>findScopeMembership(db,id,scope)};
    const control=createLocalAiBoundary(env,mode,request);
    const adapter=createApprovedRenameAdapter(db,now,true);
    const service=new AgentApprovalService({environment,store,workflowStore:new D1WorkflowStore(db),
      definition:{risk:"write",policyVersion:1,action,humanDecision,validateParams:validApprovedRenameParams},
      now,generateId:()=>crypto.randomUUID(),ttlMs:600000,
      mutationGate:{assertMutationAllowed:async()=>{if(!(await mode.check(request)).allowed)throw Error("operation_mode");}},
      aiEffectGate:async(t,stage,actor,d,c)=>{
        const decision=await control.check("example_resource.rename",stage,t,d,c);
        if(!decision.allowed||!sameAiAgent(actor,decision.actor))throw new AgentApprovalError("forbidden");
        await quota.enter(actor,t.scopeId);
        usage.observe(actor,t.scopeId,propose?"agent_approval.propose":"agent_approval.execute");
      },resolveApprover:async()=>approverId,loadTargetVersion:adapter.loadTargetVersion,execute:adapter.execute});
    if(list){
      const member=await findScopeMembership(db,approverId,scopeId);
      if(member?.role!=="manager")return error(rid,403,"forbidden");
      const rows=await db.prepare("SELECT id FROM agent_approval_proposals WHERE environment=? AND approver_id=? AND scope_id=? ORDER BY CASE WHEN state='pending' THEN 0 WHEN state IN ('initializing','executing','unknown') THEN 1 ELSE 2 END,expires_at DESC,id LIMIT 25")
        .bind(environment,approverId,scopeId).all<{id:string}>();
      const items=[];
      for(const row of rows.results??[]){
        const p=await store.get(environment,row.id);
        if(!p||p.approverId!==approverId||p.toolId!==action.toolId||p.action!==action.action)continue;
        const auth=await authorizeActorAction({scopeId:p.scopeId,resourceId:p.resourceId},humanDecision,deps,ctx);
        if(auth.allowed&&auth.actor.actorType==="human"&&auth.actor.actorId===p.approverId){
          const reconciliation=await store.inspect(environment,p.id);
          if(reconciliation==="not_found")continue;
          items.push({...publicRecord(p),reconciliation});
        }
      }
      return json({items});
    }
    const body=command?{ok:true as const,value:command.raw}:await readJsonBody(request,{maxBytes:16384});
    if(!body.ok)return error(rid,body.status,body.code);
    let result:AgentApprovalRecord|undefined,failed:unknown;
    try{
      if(propose)result=await service.propose(body.value,deps,ctx,command?.kind==="propose"?command.idempotencyKey:undefined);
      else{
        const v=body.value;
        if(!v||typeof v!=="object"||Array.isArray(v))return error(rid,400,"invalid_request");
        const command=v as Record<string,unknown>;
        if(Object.keys(command).length!==(decide?2:1)||typeof command.expectedRevision!=="number"||
          !Number.isSafeInteger(command.expectedRevision)||command.expectedRevision<1)return error(rid,400,"invalid_request");
        const id=match![1];
        if(decide){
          const d=command.decision;
          if(d!=="approve"&&d!=="reject"&&d!=="revise")return error(rid,400,"invalid_request");
          result=await service.decide(id,command.expectedRevision,d,deps,ctx);
        }else{
          quota.setExecutionReference({kind:"approval",id,revision:command.expectedRevision});
          result=await service.execute(id,command.expectedRevision,deps,ctx);
        }
      }
    }catch(e){failed=e;}
    // Persist the existing allow-listed audit records, including uncertain
    // execution. Do not falsely report mutation rollback if this append fails.
    const sink=new D1DurableAuditStore({db,environment});
    for(const event of events)await sink.append(event);
    if(failed!==undefined){
      if(failed instanceof LocalQuotaError)return finish(failed.response,false);
      if(failed instanceof AgentApprovalError)return finish(error(rid,statusFor(failed.code),failed.code),failed.code!=="execution_unknown");
      return finish(error(rid,503,"approval_unavailable"),false);
    }
    if(!result)return error(rid,503,"approval_unavailable");
    if(decide&&initial.type==="human")usage.observe({actorType:"human",actorId:initial.userId},result.scopeId,"agent_approval.decide");
    if(execute&&result.state==="executed"){
      try{await reconcileApprovedRenameUsage(db,environment,result.scopeId,result.id);}
      catch{usage.markUnconfirmed();}
    }
    return finish(json(publicRecord(result)),true);
  }catch{return finish(error(rid,503,"approval_unavailable"),false);} 
}
