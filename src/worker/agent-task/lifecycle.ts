import type {AiEffectGate} from "../authorization/ai-operation-control";
import {createAsyncJobEnvelope,executeAsyncJob,sha256AsyncJobPayload,
  type AsyncJobEnvelope,type AsyncJobRecord,type AsyncJobStateStore} from "../../shared/async-job/async-job";
import {authorizeActorAction,type ActorActionDefinition,type ActorGuardDependencies} from "../authorization/actor-guard";
import {writeAuditSafely} from "../audit/audit-logger";
import {isAiAuditErrorCategory,type AiAuditErrorCategory} from "../audit/ai-trace";
import type {AuditActorIdentity,RequestContext} from "../audit/types";
import {AgentApprovalError,type AgentApprovalService} from "../authorization/agent-approval";
import type {AgentApprovalRecord,AgentApprovalStore} from "../authorization/agent-approval-store";

type Agent=Extract<AuditActorIdentity,{actorType:"agent"}>;
type Gate="ready"|"waiting_approval"|"released"|"cancelled"|"expired";
export type AgentTaskStatus="queued"|"running"|"waiting_approval"|"completed"|"failed"|"cancelled"|"expired";
type Target={readonly scopeId:string;readonly resourceId:string};
type Payload=Target&{readonly taskId:string;readonly runId:string;readonly toolId:string;readonly action:string};
export interface AgentTaskRecord {
  readonly taskId:string;readonly runId:string;readonly actor:Agent;readonly environment:string;
  readonly target:Target;readonly mode:"read"|"write";readonly revision:number;readonly gate:Gate;
  readonly approvalId?:string;readonly expiresAt:number;readonly updatedAt:string;readonly envelope:AsyncJobEnvelope<Payload>;
}
export interface AgentTaskView {
  readonly taskId:string;readonly runId:string;readonly requesterId:string;readonly agentId:string;
  readonly scopeId:string;readonly resourceId:string;readonly status:AgentTaskStatus;
  readonly revision:number;readonly released:boolean;readonly correlationId:string;readonly approvalId?:string;
  readonly createdAt:string;readonly updatedAt:string;readonly expiresAt:string;
  readonly startedAt?:string;readonly completedAt?:string;readonly retryCount:number;
  readonly lastErrorCategory?:AiAuditErrorCategory;
}
export interface AgentTaskStore {
  get(environment:string,taskId:string):Promise<AgentTaskRecord|null>;
  insertOrGet(record:AgentTaskRecord):Promise<AgentTaskRecord>;
  advance(environment:string,taskId:string,expectedRevision:number,gate:Gate,updatedAt:string):Promise<AgentTaskRecord|null>;
  bindApproval?(environment:string,taskId:string,revision:number,approvalId:string,now:number):Promise<AgentTaskRecord|null>;
  releaseApproved?(environment:string,taskId:string,revision:number,approvalId:string,approvalRevision:number,now:number):Promise<AgentTaskRecord|null>;
}
const identifier=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const sameAgent=(a:Agent,b:Agent)=>a.actorId===b.actorId&&a.agentInstanceId===b.agentInstanceId&&a.clientId===b.clientId&&a.delegatedUserId===b.delegatedUserId;
type ErrorCode="invalid_input"|"forbidden"|"not_found"|"conflict"|"approval_required"|"expired"|"execution_unknown";
export class AgentTaskError extends Error{constructor(readonly code:ErrorCode){super(code);}}
const fail=(code:ErrorCode):never=>{throw new AgentTaskError(code);};
const clone=(r:AgentTaskRecord):AgentTaskRecord=>structuredClone(r);
const scopedKey=(environment:string,id:string):string=>JSON.stringify([environment,id]);
const allowedGate=(from:Gate,to:Gate):boolean=>
  (from==="ready"&&(to==="released"||to==="cancelled"||to==="expired"))||
  (from==="waiting_approval"&&(to==="cancelled"||to==="expired"));

/** Local/test metadata only; execution and attempts belong to #51, not this store. */
export class InMemoryAgentTaskStore implements AgentTaskStore{
  private readonly rows=new Map<string,AgentTaskRecord>();
  private readonly keys=new Map<string,string>();
  private readonly runs=new Set<string>();
  async get(environment:string,taskId:string):Promise<AgentTaskRecord|null>{
    const r=this.rows.get(scopedKey(environment,taskId));return r?clone(r):null;
  }
  async insertOrGet(r:AgentTaskRecord):Promise<AgentTaskRecord>{
    const k=scopedKey(r.environment,r.envelope.idempotencyKey);
    const existing=this.keys.get(k);
    if(existing){const row=this.rows.get(existing);if(!row)return fail("conflict");return clone(row);}
    const id=scopedKey(r.environment,r.taskId),run=scopedKey(r.environment,r.runId);
    if(this.rows.has(id)||this.runs.has(run))return fail("conflict");
    this.rows.set(id,clone(r));this.keys.set(k,id);this.runs.add(run);return clone(r);
  }
  async advance(environment:string,taskId:string,expectedRevision:number,gate:Gate,updatedAt:string):Promise<AgentTaskRecord|null>{
    const key=scopedKey(environment,taskId),r=this.rows.get(key);
    if(!r||r.revision!==expectedRevision||!allowedGate(r.gate,gate)||updatedAt<r.updatedAt)return null;
    const next={...r,revision:r.revision+1,gate,updatedAt};this.rows.set(key,next);return clone(next);
  }
}
export function projectAgentTask(r:AgentTaskRecord,job:AsyncJobRecord|null):AgentTaskView{
  if(job&&(r.gate!=="released"||job.jobId!==r.runId||job.type!==r.envelope.type||
    job.idempotencyKey!==r.envelope.idempotencyKey||job.payloadFingerprint!==r.envelope.payloadFingerprint))return fail("conflict");
  let status:AgentTaskStatus;
  if(r.gate==="ready"||r.gate==="released"){
    switch(job?.state){case "running":status="running";break;case "completed":status="completed";break;
      case "failed":case "dead_letter":status="failed";break;default:status="queued";}
  }else status=r.gate;
  const category=status==="failed"?(isAiAuditErrorCategory(job?.failureCode)?job.failureCode:"dependency_failure"):undefined;
  const end=job?.completedAt??(status==="cancelled"||status==="expired"?r.updatedAt:undefined);
  return {taskId:r.taskId,runId:r.runId,requesterId:r.actor.delegatedUserId,agentId:r.actor.actorId,
    scopeId:r.target.scopeId,resourceId:r.target.resourceId,status,revision:r.revision,released:r.gate==="released",
    correlationId:r.envelope.correlationId??r.taskId,createdAt:r.envelope.requestedAt,updatedAt:job?.updatedAt??r.updatedAt,
    expiresAt:new Date(r.expiresAt).toISOString(),retryCount:Math.max(0,(job?.attempt??0)-1),
    ...(r.approvalId?{approvalId:r.approvalId}:{}),...(job?.startedAt?{startedAt:job.startedAt}:{}),...(end?{completedAt:end}:{}),
    ...(category?{lastErrorCategory:category}:{})};
}
export interface AgentTaskOptions{
  readonly environment:string;readonly definition:ActorActionDefinition;
  readonly store:AgentTaskStore;readonly jobs:AsyncJobStateStore;
  readonly approval?:{readonly store:AgentApprovalStore;readonly service:AgentApprovalService};
  readonly now:()=>number;readonly generateId:()=>string;readonly ttlMs:number;
  /** Trusted server adapter. Must perform reads only; no business mutation or external dispatch. */
  readonly read:(target:Target)=>Promise<void>;
  readonly aiEffectGate?:AiEffectGate;
}
export class AgentTaskService{
  constructor(private readonly options:AgentTaskOptions){
    const d=options.definition;
    if(!identifier(options.environment)||!identifier(d.toolId)||!identifier(d.action)||
      (d.mode!=="read"&&d.mode!=="write")||!Number.isSafeInteger(options.ttlMs)||options.ttlMs<1||options.ttlMs>86400000)fail("invalid_input");
  }
  private time():number{const n=this.options.now();if(!Number.isSafeInteger(n)||n<0||n>8640000000000000-86400000)return fail("invalid_input");return n;}
  private async authorize(target:Target,deps:ActorGuardDependencies,ctx:RequestContext):Promise<Agent>{
    const d=await authorizeActorAction({scopeId:target.scopeId,resourceId:target.resourceId},this.options.definition,deps,ctx);
    if(!d.allowed||d.actor.actorType!=="agent"||
      ![d.actor.actorId,d.actor.agentInstanceId,d.actor.clientId,d.actor.delegatedUserId].every(identifier))return fail("forbidden");
    return d.actor;
  }
  private async load(taskId:string,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskRecord>{
    if(!identifier(taskId))return fail("invalid_input");
    const r=await this.options.store.get(this.options.environment,taskId),d=this.options.definition;
    if(!r||r.environment!==this.options.environment||r.taskId!==taskId||r.mode!==d.mode||
      r.envelope.payload.toolId!==d.toolId||r.envelope.payload.action!==d.action)return fail("not_found");
    const actor=await this.authorize(r.target,deps,ctx);
    if(!sameAgent(actor,r.actor))return fail("not_found");
    return r;
  }
  private async view(r:AgentTaskRecord):Promise<AgentTaskView>{
    return projectAgentTask(r,await this.options.jobs.getByIdempotencyKey(r.envelope.idempotencyKey));
  }
  private audit(r:AgentTaskRecord,deps:ActorGuardDependencies,ctx:RequestContext,action:string,error?:AiAuditErrorCategory,proposal?:AgentApprovalRecord):void{
    const a=r.actor;
    writeAuditSafely(deps.audit,{...ctx,category:"system",action,outcome:error?"failure":"success",
      actorId:a.actorId,actorIdentity:a,scopeId:r.target.scopeId,resourceType:"agent_task",resourceId:r.taskId,
      aiTrace:{stage:"task",agentId:a.actorId,agentInstanceId:a.agentInstanceId,clientId:a.clientId,
        delegatedUserId:a.delegatedUserId,toolId:r.envelope.payload.toolId,operation:r.envelope.payload.action,
        taskId:r.taskId,runId:r.runId,...(proposal?{approvalId:proposal.id,approverId:proposal.approverId}:{}),...(error?{errorCategory:error}:{})}});
  }
  async create(raw:unknown,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)return fail("invalid_input");
    const keys=["scopeId","resourceId","submissionKey"];
    if(Reflect.ownKeys(raw).length!==keys.length||keys.some(k=>{const d=Object.getOwnPropertyDescriptor(raw,k);return !d||!("value" in d);}))return fail("invalid_input");
    const {scopeId,resourceId,submissionKey}=raw as Record<string,unknown>;
    if(!identifier(scopeId)||!identifier(resourceId)||!identifier(submissionKey)||!identifier(ctx.requestId))return fail("invalid_input");
    const target={scopeId,resourceId},actor=await this.authorize(target,deps,ctx),d=this.options.definition;
    const mode=d.mode;if(mode!=="read"&&mode!=="write")return fail("invalid_input");
    const taskId=this.options.generateId(),runId=this.options.generateId(),now=this.time();
    if(!identifier(taskId)||!identifier(runId)||taskId===runId)return fail("invalid_input");
    const key="agent-task:"+await sha256AsyncJobPayload(JSON.stringify([this.options.environment,actor.actorId,actor.agentInstanceId,actor.clientId,actor.delegatedUserId,submissionKey]));
    const envelope=await createAsyncJobEnvelope({type:"agent.task",jobId:runId,idempotencyKey:key,correlationId:ctx.requestId,
      clock:{now:()=>new Date(now)},payload:{taskId,runId,...target,toolId:d.toolId,action:d.action}});
    const proposed:AgentTaskRecord={taskId,runId,actor,environment:this.options.environment,target,mode,
      revision:1,gate:mode==="write"?"waiting_approval":"ready",expiresAt:now+this.options.ttlMs,updatedAt:new Date(now).toISOString(),envelope};
    await this.options.aiEffectGate?.(target,"start",actor,deps,ctx);
    const actual=await this.options.store.insertOrGet(proposed);
    if(actual.environment!==proposed.environment||!sameAgent(actual.actor,actor)||actual.target.scopeId!==scopeId||
      actual.target.resourceId!==resourceId||actual.mode!==mode||actual.envelope.payload.toolId!==d.toolId||
      actual.envelope.payload.action!==d.action||actual.envelope.idempotencyKey!==key)return fail("conflict");
    this.audit(actual,deps,ctx,"agent_task.submit");return this.view(actual);
  }
  async get(taskId:string,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    return this.view(await this.load(taskId,deps,ctx));
  }
  private async advance(r:AgentTaskRecord,revision:number,gate:Gate,now:number):Promise<AgentTaskRecord>{
    if(revision!==r.revision||!allowedGate(r.gate,gate))return fail("conflict");
    const next=await this.options.store.advance(r.environment,r.taskId,revision,gate,new Date(now).toISOString());
    if(!next)return fail("conflict");return next;
  }
  async cancel(taskId:string,revision:number,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    const r=await this.load(taskId,deps,ctx),now=this.time();
    if(now>=r.expiresAt)return fail("expired");
    const next=await this.advance(r,revision,"cancelled",now);this.audit(next,deps,ctx,"agent_task.cancel");return this.view(next);
  }
  async expire(taskId:string,revision:number,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    const r=await this.load(taskId,deps,ctx),now=this.time();
    if(now<r.expiresAt)return fail("conflict");
    const next=await this.advance(r,revision,"expired",now);this.audit(next,deps,ctx,"agent_task.expire");return this.view(next);
  }
  private async proposal(r:AgentTaskRecord,id:string):Promise<AgentApprovalRecord>{
    if(!identifier(id)||!this.options.approval||r.mode!=="write")return fail("approval_required");
    const p=await this.options.approval.store.get(r.environment,id);
    if(!p||p.environment!==r.environment||p.id!==id||!sameAgent(p.agent,r.actor)||
      p.requesterId!==r.actor.delegatedUserId||p.scopeId!==r.target.scopeId||p.resourceId!==r.target.resourceId||
      p.toolId!==r.envelope.payload.toolId||p.action!==r.envelope.payload.action)return fail("not_found");
    return p;
  }
  async bindApproval(taskId:string,revision:number,id:string,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    const r=await this.load(taskId,deps,ctx),now=this.time(),p=await this.proposal(r,id);
    if(now>=r.expiresAt||now>=p.expiresAt)return fail("expired");
    if(r.gate!=="waiting_approval"||r.approvalId||r.revision!==revision||
      (p.state!=="pending"&&p.state!=="approved")||!this.options.store.bindApproval)return fail("conflict");
    await this.options.aiEffectGate?.(r.target,"start",r.actor,deps,ctx);
    const next=await this.options.store.bindApproval(r.environment,r.taskId,revision,id,now);
    if(!next)return fail("conflict");
    this.audit(next,deps,ctx,"agent_task.bind_approval",undefined,p);return this.view(next);
  }
  async executeApproved(taskId:string,revision:number,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    const r=await this.load(taskId,deps,ctx),now=this.time();
    if(r.gate!=="waiting_approval"||r.revision!==revision)return fail("conflict");
    const approval=this.options.approval;
    if(!approval||!r.approvalId||!this.options.store.releaseApproved)return fail("approval_required");
    const p=await this.proposal(r,r.approvalId);
    if(now>=r.expiresAt||now>=p.expiresAt)return fail("expired");
    if(p.state!=="approved"||p.decidedBy!==p.approverId||p.approverId===p.requesterId)return fail("approval_required");
    await this.options.aiEffectGate?.(r.target,"execute",r.actor,deps,ctx);
    const released=await this.options.store.releaseApproved(r.environment,r.taskId,revision,p.id,p.revision,now);
    if(!released)return fail("conflict");
    return this.run(released,deps,ctx,async()=>{
      const result=await approval.service.execute(p.id,p.revision,deps,ctx);
      if(result.id!==p.id||result.state!=="executed")return fail("execution_unknown");
    },p);
  }
  async executeRead(taskId:string,revision:number,deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentTaskView>{
    const r=await this.load(taskId,deps,ctx),now=this.time();
    if(r.mode!=="read"||r.gate==="waiting_approval")return fail("approval_required");
    if(now>=r.expiresAt)return fail("expired");
    await this.options.aiEffectGate?.(r.target,"execute",r.actor,deps,ctx);
    const released=await this.advance(r,revision,"released",now);
    return this.run(released,deps,ctx,()=>this.options.read(released.target));
  }
  private async run(released:AgentTaskRecord,deps:ActorGuardDependencies,ctx:RequestContext,
    handler:()=>Promise<void>,proposal?:AgentApprovalRecord):Promise<AgentTaskView>{
    this.audit(released,deps,ctx,"agent_task.release",undefined,proposal);
    try{
      const result=await executeAsyncJob({envelope:released.envelope,store:this.options.jobs,
        retryPolicy:{maxAttempts:1,baseDelayMs:1000,maxDelayMs:1000},leaseMs:30000,
        clock:{now:()=>new Date(this.time())},
        classifyError:error=>({retryable:false,code:error instanceof AgentTaskError||error instanceof AgentApprovalError?error.code:"dependency_failure"}),
        handler:async()=>{
          if(!sameAgent(await this.authorize(released.target,deps,ctx),released.actor))return fail("forbidden");
          if(this.time()>=released.expiresAt)return fail("expired");
          await this.options.aiEffectGate?.(released.target,"execute",released.actor,deps,ctx);
          await handler();
        }});
      if(result.kind!=="completed"&&result.kind!=="failed"&&result.kind!=="dead_letter")return fail("execution_unknown");
      const view=await this.view(released);
      this.audit(released,deps,ctx,"agent_task.run",view.lastErrorCategory,proposal);
      return view;
    }catch{
      this.audit(released,deps,ctx,"agent_task.run","execution_unknown",proposal);
      return fail("execution_unknown");
    }
  }
}
