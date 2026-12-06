import {D1AsyncJobStateStore} from "../../shared/async-job";
import {D1DurableAuditStore} from "../audit/durable-audit-store";
import type {AuditEvent,RequestContext} from "../audit/types";
import {AgentApprovalService,type AgentApprovalOptions} from "../authorization/agent-approval";
import {D1AgentApprovalStore} from "../authorization/d1-agent-approval-store";
import {createApprovedRenameAdapter,approvedRenameAction,validApprovedRenameParams} from "../authorization/agent-approved-rename";
import type {ActorGuardDependencies} from "../authorization/actor-guard";
import {D1WorkflowStore} from "../workflow/d1-store";
import {D1AgentTaskStore} from "./d1-store";
import {AgentTaskService,AgentTaskError} from "./lifecycle";

export interface LocalApprovedTaskOptions{
  readonly db:D1Database;readonly environment:"local"|"test";
  readonly definition:AgentApprovalOptions["definition"];
  readonly mutationGate:AgentApprovalOptions["mutationGate"];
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
  const approvalStore=new D1AgentApprovalStore(db),adapter=createApprovedRenameAdapter(db,now);
  const approval=new AgentApprovalService({...options,definition:{...definition,validateParams:validApprovedRenameParams},
    store:approvalStore,workflowStore:new D1WorkflowStore(db),loadTargetVersion:adapter.loadTargetVersion,execute:adapter.execute});
  const task=new AgentTaskService({environment,definition:definition.action,store:new D1AgentTaskStore(db),
    jobs:new D1AsyncJobStateStore({db,environment}),approval:{store:approvalStore,service:approval},now,generateId,ttlMs,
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
