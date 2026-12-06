import {D1AsyncJobStateStore} from "../../shared/async-job";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import type {AuditEvent,RequestContext} from "../audit/types";
import {AgentApprovalService,type AgentApprovalOptions} from "../authorization/agent-approval";
import {D1AgentApprovalStore} from "../authorization/d1-agent-approval-store";
import {createApprovedRenameAdapter,approvedRenameAction,validApprovedRenameParams} from "../authorization/agent-approved-rename";
import {authorizeActorAction,type ActorGuardDependencies} from "../authorization/actor-guard";
import {D1WorkflowStore} from "../workflow/d1-store";
import {D1AgentTaskStore} from "./d1-store";
import {AgentTaskService,AgentTaskError} from "./lifecycle";

export interface LocalApprovedTaskOptions{
  readonly db:D1Database;readonly environment:"local"|"test";
  readonly definition:AgentApprovalOptions["definition"];
  readonly mutationGate:AgentApprovalOptions["mutationGate"];
  readonly enforceAiStop?:boolean;
  readonly aiEffectGate?:AgentApprovalOptions["aiEffectGate"];
  readonly resolveApprover:AgentApprovalOptions["resolveApprover"];
  readonly now:()=>number;readonly generateId:()=>string;readonly ttlMs:number;
}
/** Local/test reference for the existing approved rename adapter; not an HTTP route.
 * Never construct options from client input. #279 and #38 remain authoritative. */
export function createLocalApprovedTask(options:LocalApprovedTaskOptions){
  const {db,environment,definition,now,generateId,ttlMs}=options;
  if((environment!=="local"&&environment!=="test")||definition.risk!=="write"||
    definition.action.toolId!=="example_resource.rename"||definition.action.action!==approvedRenameAction)
    throw new AgentTaskError("invalid_input");
  const approvalStore=new D1AgentApprovalStore(db,options.enforceAiStop),adapter=createApprovedRenameAdapter(db,now,options.enforceAiStop);
  const approval=new AgentApprovalService({...options,definition:{...definition,validateParams:validApprovedRenameParams},
    store:approvalStore,workflowStore:new D1WorkflowStore(db),loadTargetVersion:adapter.loadTargetVersion,execute:adapter.execute});
  const store=new D1AgentTaskStore(db,options.enforceAiStop);
  const task=new AgentTaskService({environment,definition:definition.action,store,
    jobs:new D1AsyncJobStateStore({db,environment}),approval:{store:approvalStore,service:approval},now,generateId,ttlMs,
    aiEffectGate:options.aiEffectGate,
    read:async()=>{throw new AgentTaskError("forbidden");}});
  const sink=new D1DurableAuditStore({db,environment,clock:{now:()=>new Date(now())}});
  // Persist via the existing sink; no pretend atomicity across business/job/audit.
  // On audit failure report uncertainty, never retry the action automatically.
  const execute=async<T>(deps:ActorGuardDependencies,fn:(d:ActorGuardDependencies)=>Promise<T>):Promise<T>=>{
    const events:AuditEvent[]=[];
    const wrapped={...deps,audit:{write:(e:AuditEvent)=>{
      if(e.action.startsWith("agent_task.")||e.action.startsWith("agent_approval.")||e.action==="actor.authorize")events.push(e);
      try{deps.audit.write(e);}catch{/* best-effort secondary logger */}
    }}};
    const outcome=await fn(wrapped).then(
      value=>({ok:true as const,value}),error=>({ok:false as const,error}));
    try{for(const e of events)await sink.append(e);}
    catch{throw new AgentTaskError("execution_unknown");}
    if(!outcome.ok)throw outcome.error;
    return outcome.value;
  };
  return {
    query:(input:{scopeId:string;resourceId:string;limit:number;after?:string},deps:ActorGuardDependencies,ctx:RequestContext)=>
      execute(deps,async d=>{
        if(!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>25)throw new AgentTaskError("invalid_input");
        const auth=await authorizeActorAction({scopeId:input.scopeId,resourceId:input.resourceId},definition.action,d,ctx);
        if(!auth.allowed||auth.actor.actorType!=="agent")throw new AgentTaskError("forbidden");
        const ids=await store.queryIds(environment,auth.actor,input.scopeId,input.resourceId,
          definition.action.toolId,definition.action.action,input.limit+1,input.after);
        const items=[];
        for(const id of ids.slice(0,input.limit)){
          const item=await task.get(id,d,ctx);
          if(item.scopeId!==input.scopeId||item.resourceId!==input.resourceId)throw new AgentTaskError("conflict");
          items.push(item);
        }
        return {items,nextCursor:ids.length>input.limit?ids[input.limit-1]:null};
      }),
    create:(raw:unknown,deps:ActorGuardDependencies,ctx:RequestContext)=>execute(deps,d=>task.create(raw,d,ctx)),
    get:(id:string,deps:ActorGuardDependencies,ctx:RequestContext)=>execute(deps,d=>task.get(id,d,ctx)),
    bindApproval:(id:string,rev:number,proposalId:string,deps:ActorGuardDependencies,ctx:RequestContext)=>
      execute(deps,d=>task.bindApproval(id,rev,proposalId,d,ctx)),
    executeApproved:(id:string,rev:number,deps:ActorGuardDependencies,ctx:RequestContext)=>
      execute(deps,d=>task.executeApproved(id,rev,d,ctx)),
    cancel:(id:string,rev:number,deps:ActorGuardDependencies,ctx:RequestContext)=>execute(deps,d=>task.cancel(id,rev,d,ctx)),
    expire:(id:string,rev:number,deps:ActorGuardDependencies,ctx:RequestContext)=>execute(deps,d=>task.expire(id,rev,d,ctx)),
  };
}
