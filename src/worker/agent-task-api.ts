import {createLocalUsageRequest,reconcileApprovedRenameUsage} from "./authorization/local-usage-meter";
import {createLocalAgentQuotaBoundary,LocalQuotaError} from "./authorization/local-agent-quota";
import {createLocalAiBoundary,sameAiAgent} from "./authorization/ai-operation-control";
import {D1AgentRegistry,isCurrentAgent,registeredAgentDependencies,type ActorActionDefinition,type ActorGuardDependencies} from "./authorization";
import {D1OperationModeStore} from "../infrastructure/d1-operation-mode-store";
import {findExampleResourceScopeId} from "../infrastructure/d1-example-resource-scope";
import {approvedRenameAction,validApprovedRenameParams} from "./authorization/agent-approved-rename";
import {createLocalApprovedTask} from "./agent-task/local-approved-task";
import {AgentTaskError} from "./agent-task/lifecycle";
import {D1DurableAuditStore,type AuditLogger,type RequestContext} from "./audit";
import {readJsonBody,apiErrorResponse} from "./http";
import {OperationModeGuard,operationModeRejectionResponse} from "./http/operation-mode";
import {resolveWorkhubRuntimeEnvironment,isWorkhubDemoEnabled} from "./workhub-login";

const prefix="/api/local/agent-tasks",scopeId="workhub-company";
const action:ActorActionDefinition={toolId:"example_resource.rename",action:approvedRenameAction,mode:"write",
  userPolicy:{[approvedRenameAction]:["employee"]}};
const humanDecision:ActorActionDefinition={toolId:"example_resource.approval",action:"example_resource:approve",mode:"write",
  userPolicy:{"example_resource:approve":["manager"]}};
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const target=(v:unknown):v is string=>id(v)&&v.startsWith("agent-approval-ref-");
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const json=(v:unknown)=>noStore(Response.json(v));
const error=(rid:string,status:number,code:string)=>noStore(apiErrorResponse({status,code,
  message:status===503?"Task service unavailable; check current state before any new action":"Task request cannot be completed"},rid));
const statusFor=(code:string)=>code==="invalid_input"?400:code==="forbidden"||code==="not_found"?403:
  code==="execution_unknown"?503:409;

export function parseAgentTaskQuery(params:URLSearchParams){
  const allowed=["scopeId","resourceId","limit","after"];
  if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1))throw new AgentTaskError("invalid_input");
  const scope=params.get("scopeId"),resourceId=params.get("resourceId"),raw=params.get("limit"),after=params.get("after");
  const limit=raw===null?20:/^(?:[1-9]|1[0-9]|2[0-5])$/u.test(raw)?Number(raw):0;
  if(!id(scope)||!target(resourceId)||limit===0||(after!==null&&!id(after)))throw new AgentTaskError("invalid_input");
  return {scopeId:scope,resourceId,limit,...(after!==null?{after}:{})};
}
function command(raw:unknown,bind:boolean):{expectedRevision:number;approvalId?:string}{
  if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)throw new AgentTaskError("invalid_input");
  const r=raw as Record<string,unknown>;
  if(Object.keys(r).length!==(bind?2:1)||typeof r.expectedRevision!=="number"||
    !Number.isSafeInteger(r.expectedRevision)||r.expectedRevision<1||
    (bind&&!id(r.approvalId)))throw new AgentTaskError("invalid_input");
  return {expectedRevision:r.expectedRevision,...(bind?{approvalId:r.approvalId as string}:{})};
}
/** Local reference only; no public/prod activation or generic resume. */
export async function handleLocalAgentTaskApi(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_DEMO_MODE?:string},ctx:RequestContext,audit:AuditLogger):Promise<Response|null>{
  const url=new URL(request.url);
  if(url.pathname!==prefix&&!url.pathname.startsWith(prefix+"/"))return null;
  const rid=ctx.requestId;
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    (env.RUNTIME_ENVIRONMENT!==undefined&&env.RUNTIME_ENVIRONMENT!=="local"))return error(rid,404,"not_found");
  const quota=createLocalAgentQuotaBoundary(env.DB,ctx,"example_resource.rename");
  const usage=createLocalUsageRequest(env.DB,ctx);
  const finish=async(response:Response,settled:boolean)=>quota.finish(await usage.finish(response,settled),settled);
  try{
    const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
    if(environment!=="local"||!isWorkhubDemoEnabled(environment,env.WORKHUB_DEMO_MODE))return error(rid,404,"not_found");
    const tail=url.pathname.slice(prefix.length),m=tail.match(/^\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:\/(bind|execute|cancel|expire))?$/u);
    const list=tail===""&&request.method==="GET",create=tail===""&&request.method==="POST";
    const detail=!!m&&!m[2]&&request.method==="GET",mutate=!!m&&!!m[2]&&request.method==="POST";
    if(!list&&!create&&!detail&&!mutate)return error(rid,405,"method_not_allowed");
    if(!list&&url.search)return error(rid,400,"invalid_input");
    if(request.headers.has("cookie"))return error(rid,403,"forbidden");
    const db=env.DB,registry=new D1AgentRegistry(db,environment),now=()=>Date.now();
    if(!isCurrentAgent(await registry.resolve(request),now())){
      await new D1DurableAuditStore({db,environment}).append({requestId:rid,method:request.method,path:prefix,
        category:"authentication",action:"agent.authenticate",outcome:"failure",reason:"identity_unavailable"});
      return error(rid,401,"authentication_required");
    }
    const mode=new OperationModeGuard(new D1OperationModeStore(db,environment),{environment,retryAfterSeconds:30});
    const allowed=await mode.check(request);
    if(!allowed.allowed)return operationModeRejectionResponse(allowed,rid);
    const policy:Omit<ActorGuardDependencies,"resolveActor"|"loadMembership">={now,audit,
      loadResourceAccess:async(_actor,t)=>({scopeId:t.scopeId,allowed:t.scopeId===scopeId&&target(t.resourceId)&&
        await findExampleResourceScopeId(db,t.resourceId)===scopeId}),
      loadEgressGrants:async(scope)=>scope===scopeId?[{scopeId,toolId:action.toolId,action:action.action,mode:"write"}]:[]};
    const deps=registeredAgentDependencies(request,registry,db,policy);
    const control=createLocalAiBoundary(env,mode,request);
    const service=createLocalApprovedTask({db,environment,enforceAiStop:true,definition:{risk:"write",policyVersion:1,action,humanDecision,
      validateParams:validApprovedRenameParams},now,generateId:()=>crypto.randomUUID(),ttlMs:600000,
      mutationGate:{assertMutationAllowed:async()=>{if(!(await mode.check(request)).allowed)throw new Error("operation_mode");}},
      aiEffectGate:async(t,stage,actor,d,c)=>{
        const decision=await control.check("example_resource.rename",stage,t,d,c);
        if(!decision.allowed||!sameAiAgent(actor,decision.actor))throw new AgentTaskError("forbidden");
        await quota.enter(actor,t.scopeId);
        usage.observe(actor,t.scopeId,"agent_task."+(create?"create":m![2]));
      },resolveApprover:async()=>"workhub-demo-ren"});
    if(list)return json(await service.query(parseAgentTaskQuery(url.searchParams),deps,ctx));
    if(detail)return json(await service.get(m![1],deps,ctx));
    const body=await readJsonBody(request,{maxBytes:4096});
    if(!body.ok)return error(rid,body.status,body.code);
    if(create)return finish(json(await service.create(body.value,deps,ctx)),true);
    const cmd=command(body.value,m![2]==="bind"),taskId=m![1],revision=cmd.expectedRevision;
    switch(m![2]){
      case "bind":return finish(json(await service.bindApproval(taskId,revision,cmd.approvalId!,deps,ctx)),true);
      case "execute":{
        quota.setExecutionReference({kind:"task",id:taskId,revision});
        const result=await service.executeApproved(taskId,revision,deps,ctx);
        if(result.status==="completed"){
          try{if(!result.approvalId)throw Error("missing approval receipt");
            await reconcileApprovedRenameUsage(db,environment,result.scopeId,result.approvalId);}
          catch{usage.markUnconfirmed();}
        }
        return finish(json(result),result.status==="completed"||!result.released);
      }
      case "cancel":return json(await service.cancel(taskId,revision,deps,ctx));
      case "expire":return json(await service.expire(taskId,revision,deps,ctx));
      default:return error(rid,405,"method_not_allowed");
    }
  }catch(e){
    if(e instanceof LocalQuotaError)return finish(e.response,false);
    if(e instanceof AgentTaskError)return finish(error(rid,statusFor(e.code),e.code==="not_found"?"forbidden":e.code),e.code!=="execution_unknown");
    return finish(error(rid,503,"task_unavailable"),false);
  }
}
