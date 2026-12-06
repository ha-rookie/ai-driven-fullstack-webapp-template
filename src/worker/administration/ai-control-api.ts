import {reconcileApprovedRenameUsage} from "../authorization/local-usage-meter";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import {D1AgentQuotaStore} from "../../infrastructure/d1-agent-quota-store";
import {D1OperationModeStore,AI_OPERATION_KEYS,isAiControlAgentId,type AiOperationKey} from "../../infrastructure/d1-operation-mode-store";
import {isSafeOperationMetadata} from "../../domain/operation-mode";
import {findScopeMembership,resolveHumanActor} from "../authorization";
import {prepareDurableAuditRecord} from "../audit/durable-audit-store";
import type {RequestContext} from "../audit";
import type {SessionPolicy} from "../auth";
import {apiErrorResponse,readJsonBody,requireCsrfProtection,csrfGuardFailureResponse} from "../http";
import {OperationModeGuard,operationModeRejectionResponse} from "../http/operation-mode";
import {isWorkhubDemoEnabled} from "../workhub-login";

const path="/api/admin/ai-control",scopeId="workhub-company";
export async function handleLocalAiControlApi(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_DEMO_MODE?:string},
  ctx:RequestContext,sessionPolicy:SessionPolicy):Promise<Response|null>{
  const url=new URL(request.url);
  if(url.pathname!==path)return null;
  const error=(status:number,code:string)=>{
    const r=apiErrorResponse({status,code,message:"AI control request cannot be completed; reload current state"},ctx.requestId);
    r.headers.set("cache-control","no-store");return r;
  };
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    (env.RUNTIME_ENVIRONMENT!==undefined&&env.RUNTIME_ENVIRONMENT!=="local")||
    !isWorkhubDemoEnabled("local",env.WORKHUB_DEMO_MODE))return error(404,"not_found");
  if(request.method!=="GET"&&request.method!=="PATCH")return error(405,"method_not_allowed");
  const query=[...url.searchParams.entries()];
  if(query.length>1||(query.length===1&&(request.method!=="GET"||!((query[0][0]==="agentId"&&isAiControlAgentId(query[0][1]))||(query[0][0]==="quota"&&query[0][1]==="unresolved")))))
    return error(400,"invalid_request");
  const requestedAgent=query[0]?.[0]==="agentId"?query[0][1]:undefined;
  const quotaList=query[0]?.[0]==="quota";
  if(request.headers.has("authorization"))return error(403,"forbidden");
  try{
    const db=env.DB,environment="local",store=new D1OperationModeStore(db,environment);
    const actor=await resolveHumanActor(request,db,new Date(),sessionPolicy);
    if(!actor)return error(401,"authentication_required");
    if(actor.type!=="human"||actor.status!=="active"||
      (await findScopeMembership(db,actor.userId,scopeId))?.role!=="system_admin")return error(403,"forbidden");
    const mode=await new OperationModeGuard(store,{environment,retryAfterSeconds:30}).check(request);
    if(!mode.allowed)return operationModeRejectionResponse(mode,ctx.requestId);
    const view=async()=>Response.json({state:await store.readAiControl()},{headers:{"cache-control":"no-store"}});
    const agentView=async(agentId:string)=>{
      const state=await store.readAiAgentControl(agentId);
      return state?Response.json({state},{headers:{"cache-control":"no-store"}}):error(404,"not_found");
    };
    const quota=new D1AgentQuotaStore(db,environment);
    if(request.method==="GET")return quotaList?Response.json({items:await quota.unresolved()},{headers:{"cache-control":"no-store"}}):requestedAgent?agentView(requestedAgent):view();
    const csrf=await requireCsrfProtection(request);
    if(!csrf.allowed)return csrfGuardFailureResponse(csrf,ctx.requestId);
    const body=await readJsonBody(request,{maxBytes:4096});
    if(!body.ok)return error(body.status,body.code);
    const v=body.value;
    if(!v||typeof v!=="object"||Object.getPrototypeOf(v)!==Object.prototype)return error(400,"invalid_request");
    const cmd=v as Record<string,unknown>;
    if(cmd.key==="usage_reconcile"){
      if(Object.keys(cmd).sort().join(",")!=="approvalId,key,reason,targetEnvironment"||
        cmd.targetEnvironment!=="local"||typeof cmd.approvalId!=="string"||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(cmd.approvalId)||
        !isSafeOperationMetadata(cmd.reason,200))return error(400,"invalid_request");
      try{
        const result=await reconcileApprovedRenameUsage(db,environment,scopeId,cmd.approvalId);
        await new D1DurableAuditStore({db,environment}).append({...ctx,category:"mutation",
          action:"ai_control.usage_reconcile",outcome:"success",actorId:actor.userId,
          actorIdentity:{actorType:"human",actorId:actor.userId},scopeId,
          resourceType:"agent_approval",resourceId:cmd.approvalId,reason:cmd.reason});
        return Response.json(result,{headers:{"cache-control":"no-store"}});
      }catch{return error(503,"usage_reconciliation_unconfirmed");}
    }
    if(cmd.key==="quota_reconcile"){
      if(Object.keys(cmd).sort().join(",")!=="expectedExpiresAtMs,key,leaseId,reason,targetEnvironment"||
        cmd.targetEnvironment!=="local"||typeof cmd.leaseId!=="string"||!/^[A-Za-z0-9._:-]{1,128}$/u.test(cmd.leaseId)||
        typeof cmd.expectedExpiresAtMs!=="number"||!Number.isSafeInteger(cmd.expectedExpiresAtMs)||cmd.expectedExpiresAtMs<1||
        !isSafeOperationMetadata(cmd.reason,200))return error(400,"invalid_request");
      const receipt=await prepareDurableAuditRecord({...ctx,category:"mutation",action:"ai_control.quota_reconcile",
        outcome:"success",actorId:actor.userId,actorIdentity:{actorType:"human",actorId:actor.userId},
        scopeId,resourceType:"agent_quota_reservation",resourceId:cmd.leaseId,reason:cmd.reason},environment);
      const audit=db.prepare(`INSERT INTO durable_audit_events(id,environment,occurred_at,request_id,category,action,outcome,
        actor_id,scope_id,resource_type,resource_id,record_json,record_sha256,created_at)
        VALUES(?,CASE WHEN changes()=1 THEN ? ELSE NULL END,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
        receipt.id,environment,receipt.occurredAt,receipt.record.requestId,receipt.record.category,receipt.record.action,
        receipt.record.outcome,actor.userId,scopeId,"agent_quota_reservation",cmd.leaseId,receipt.recordJson,receipt.recordSha256,receipt.occurredAt);
      try{await quota.reconcile({leaseId:cmd.leaseId,expectedExpiresAtMs:cmd.expectedExpiresAtMs,actorId:actor.userId,scopeId},audit);}
      catch{return error(503,"quota_reconciliation_unconfirmed");}
      return Response.json({released:true},{headers:{"cache-control":"no-store"}});
    }
    const individual=cmd.key==="agent";
    if(Object.keys(cmd).sort().join(",")!==(individual?"agentId,enabled,expectedVersion,key,reason,targetEnvironment":"enabled,expectedVersion,key,reason,targetEnvironment")||
      cmd.targetEnvironment!=="local"||(individual?!isAiControlAgentId(cmd.agentId):!AI_OPERATION_KEYS.includes(cmd.key as AiOperationKey))||
      typeof cmd.enabled!=="boolean"||typeof cmd.expectedVersion!=="number"||!Number.isSafeInteger(cmd.expectedVersion)||
      cmd.expectedVersion<1||!isSafeOperationMetadata(cmd.reason,200))return error(400,"invalid_request");
    const key=cmd.key as AiOperationKey,agentId=individual?cmd.agentId as string:undefined;
    const before=await store.readAiControl();
    if(before.version!==cmd.expectedVersion)return error(409,"ai_control_conflict");
    if(agentId){
      const current=await store.readAiAgentControl(agentId);
      if(!current)return error(404,"not_found");
      if(current.version!==cmd.expectedVersion||current.status!==(cmd.enabled?"disabled":"active"))
        return error(409,"ai_control_conflict");
    }else if(before[key]===cmd.enabled)return error(409,"ai_control_conflict");
    const resourceType=agentId?"agent_identity":"ai_operation_control",resourceId=agentId??key;
    const receipt=await prepareDurableAuditRecord({...ctx,category:"mutation",action:cmd.enabled?"ai_control.resume":"ai_control.stop",
      outcome:"success",actorId:actor.userId,actorIdentity:{actorType:"human",actorId:actor.userId},
      scopeId,resourceType,resourceId,reason:cmd.reason},environment);
    const audit=db.prepare(`INSERT INTO durable_audit_events(id,environment,occurred_at,request_id,category,action,outcome,
      actor_id,scope_id,resource_type,resource_id,record_json,record_sha256,created_at)
      VALUES(?,CASE WHEN changes()=1 THEN ? ELSE NULL END,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      receipt.id,environment,receipt.occurredAt,receipt.record.requestId,receipt.record.category,receipt.record.action,
      receipt.record.outcome,actor.userId,scopeId,resourceType,resourceId,receipt.recordJson,receipt.recordSha256,receipt.occurredAt);
    try{
      const input={enabled:cmd.enabled,expectedVersion:cmd.expectedVersion,actorId:actor.userId,scopeId,reason:cmd.reason};
      if(agentId)await store.updateAiAgentControl({...input,agentId},audit);
      else await store.updateAiControl({...input,key},audit);
    }catch{
      if((await store.readAiControl()).version!==cmd.expectedVersion)return error(409,"ai_control_conflict");
      return error(503,"ai_control_unconfirmed");
    }
    return agentId?await agentView(agentId):await view();
  }catch{return error(503,"ai_control_unavailable");}
}
