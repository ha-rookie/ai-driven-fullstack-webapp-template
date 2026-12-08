import type {AiEffectGate} from "./ai-operation-control";
import { authorizeActorAction, type ActorActionDefinition, type ActorGuardDependencies,
  type ActorResourceInput } from "./actor-guard";
import { writeAuditSafely } from "../audit/audit-logger";
import type { AuditActorIdentity, RequestContext } from "../audit/types";
import { isAiAuditErrorCategory, type AiAuditErrorCategory, type AiAuditTrace } from "../audit/ai-trace";
import { StaticWorkflowDefinitionRegistry, WorkflowService } from "../workflow/service";
import type { WorkflowStore, WorkflowMutationGate } from "../workflow/types";
import type { AgentApprovalStore, AgentApprovalRecord, AgentApprovalChange,
  AgentProposalSnapshot } from "./agent-approval-store";

export type AgentActionRisk = "read" | "write" | "approval" | "destructive";
export function agentActionPolicy(risk:unknown):"direct"|"human_approval"|"human_only" {
  if(risk==="read")return "direct";
  if(risk==="write"||risk==="approval")return "human_approval";
  return "human_only";
}
const workflowKey="agent_action_approval";
const workflowDefinitions=new StaticWorkflowDefinitionRegistry([{
  key:workflowKey,version:1,steps:[{key:"human_decision",assigneeResolverKey:"fixed_human"}],
}]);
const isId=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9._:-]{1,128}$/u.test(v);
const isVersion=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=1;
const safeText=(v:unknown,max:number):v is string=>typeof v==="string"&&v.trim().length>0&&
  v.length<=max&&![...v].some(c=>{const n=c.charCodeAt(0);return n<32||n===127;});
const inputOf=(p:AgentProposalSnapshot):ActorResourceInput=>({scopeId:p.scopeId,resourceId:p.resourceId});
type AgentIdentity=AgentProposalSnapshot["agent"];
const sameAgent=(a:AgentIdentity,b:AgentIdentity)=>a.actorId===b.actorId&&
  a.agentInstanceId===b.agentInstanceId&&a.clientId===b.clientId&&a.delegatedUserId===b.delegatedUserId;

export type AgentApprovalErrorCode="invalid_input"|"forbidden"|"not_found"|"conflict"|
  "approval_required"|"expired"|"stale_target"|"execution_unknown";
export class AgentApprovalError extends Error {
  constructor(readonly code:AgentApprovalErrorCode){super(code);}
}
const fail=(code:AgentApprovalErrorCode):never=>{throw new AgentApprovalError(code);};
export interface AgentApprovalDefinition {
  readonly risk: AgentActionRisk;
  readonly policyVersion:number;
  readonly action:ActorActionDefinition;
  readonly humanDecision:ActorActionDefinition;
  /** Pure, project-owned schema validation, no mutation or external calls. */
  readonly validateParams:(params:unknown)=>boolean;
}
export interface AgentApprovalOptions {
  readonly environment:string;
  readonly definition:AgentApprovalDefinition;
  readonly store:AgentApprovalStore;
  readonly workflowStore:WorkflowStore;
  readonly mutationGate:WorkflowMutationGate;
  readonly now:()=>number;
  readonly generateId:()=>string;
  readonly ttlMs:number;
  readonly resolveApprover:(target:ActorResourceInput,agent:AgentIdentity)=>Promise<string|null>;
  readonly loadTargetVersion:(target:ActorResourceInput)=>Promise<number|null>;
  /** Trusted business adapter MUST enforce expected target version atomically
   * with mutation, operation mode and existing #38 idempotency using executionKey.
   * Never use request-supplied params or refresh the expected version. */
  readonly execute:(fixed:Readonly<AgentProposalSnapshot>,executionKey:string,beforeEffect?:()=>Promise<void>)=>Promise<void>;
  readonly aiEffectGate?:AiEffectGate;
}

/** Server-only composition, not a public route or a new workflow engine.
 * Construct with trusted project configuration and authenticated request dependencies.
 * Reserve workflowKey for this adapter; never expose generic transitions for it.
 * Workflow success alone is insufficient: the human decision must be recorded here. */
export class AgentApprovalService {
  constructor(private readonly options:AgentApprovalOptions) {
    const d=options.definition;
    if(!isId(options.environment)||!isVersion(d.policyVersion)||
      d.risk!=="write"||d.action.mode!=="write"||d.humanDecision.mode!=="write"||
      d.action.action===d.humanDecision.action||!isVersion(options.ttlMs)||options.ttlMs>86400000)
      fail("invalid_input");
  }
  private now():number {
    const now=this.options.now();
    if(!Number.isSafeInteger(now)||now<0)fail("invalid_input");
    return now;
  }
  private workflow(p:AgentProposalSnapshot):WorkflowService {
    return new WorkflowService({environment:p.environment,store:this.options.workflowStore,
      definitions:workflowDefinitions,assignees:{resolve:async()=>p.approverId},
      mutationGate:this.options.mutationGate,now:()=>new Date(this.now()),generateId:this.options.generateId});
  }
  private async require(id:string):Promise<AgentApprovalRecord>{
    if(!isId(id))return fail("invalid_input");
    const p=await this.options.store.get(this.options.environment,id);
    if(!p||p.environment!==this.options.environment||p.id!==id)return fail("not_found");
    return p;
  }
  private async advance(p:AgentApprovalRecord,change:AgentApprovalChange):Promise<AgentApprovalRecord>{
    const next=await this.options.store.advance(p.environment,p.id,p.revision,change);
    if(!next)return fail("conflict");
    return next;
  }
  private currentDefinition(p:AgentProposalSnapshot):void {
    const d=this.options.definition;
    if(p.policyVersion!==d.policyVersion||p.toolId!==d.action.toolId||p.action!==d.action.action)
      fail("stale_target");
  }
  private async currentTarget(p:AgentProposalSnapshot):Promise<void>{
    this.currentDefinition(p);
    if(await this.options.loadTargetVersion(inputOf(p))!==p.targetVersion)fail("stale_target");
  }
  private async checkExpiry(p:AgentApprovalRecord):Promise<void>{
    const now=this.now();
    if(now<p.expiresAt)return;
    if(p.state==="pending"||p.state==="approved")await this.advance(p,{kind:"expire",now});
    fail("expired");
  }
  private audit(deps:ActorGuardDependencies,ctx:RequestContext,p:AgentProposalSnapshot,
    actor:AuditActorIdentity,action:string,outcome:"success"|"failure",reason?:string):void{
    const stage=action==="agent_approval.propose"?"proposal":action==="agent_approval.execute"?"execution":"decision";
    const approvalOutcome:AiAuditTrace["approvalOutcome"]=outcome==="success"?
      stage==="proposal"?"pending":stage==="execution"||action==="agent_approval.approve"?"approved":
      action==="agent_approval.reject"?"rejected":"revision_required":undefined;
    const errorCategory:AiAuditErrorCategory|undefined=outcome==="failure"?
      isAiAuditErrorCategory(reason)?reason:"dependency_failure":undefined;
    writeAuditSafely(deps.audit,{...ctx,category:"mutation",action,outcome,
      actorId:actor.actorId,actorIdentity:actor,scopeId:p.scopeId,
      resourceType:"agent_action_proposal",resourceId:p.id,...(errorCategory?{reason:errorCategory}:{}),
      aiTrace:{stage,agentId:p.agent.actorId,agentInstanceId:p.agent.agentInstanceId,
        clientId:p.agent.clientId,delegatedUserId:p.requesterId,toolId:p.toolId,operation:p.action,
        risk:this.options.definition.risk,approvalId:p.id,approverId:p.approverId,
        ...(approvalOutcome?{approvalOutcome}:{}),...(errorCategory?{errorCategory}:{})}});
  }
  private async authorize(target:ActorResourceInput,definition:ActorActionDefinition,
    deps:ActorGuardDependencies,ctx:RequestContext):Promise<AuditActorIdentity>{
    const result=await authorizeActorAction(target,definition,deps,ctx);
    if(!result.allowed)return fail("forbidden");
    return result.actor;
  }
  private async boundWorkflow(p:AgentApprovalRecord){
    if(!p.workflowId)return fail("approval_required");
    const w=await this.options.workflowStore.getInstance(p.workflowId,p.environment);
    if(!w||w.id!==p.workflowId||w.environment!==p.environment||w.resourceType!==workflowKey||
      w.resourceId!==p.id||w.definitionKey!==workflowKey||w.definitionVersion!==1||
      w.requesterId!==p.requesterId||w.submissionKey!==p.id)return fail("conflict");
    return w;
  }
  async propose(raw:unknown,deps:ActorGuardDependencies,ctx:RequestContext,idempotencyKey?:string):Promise<AgentApprovalRecord>{
    // Exact plain JSON command; actor/risk/approver/expiry are never client fields.
    if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)return fail("invalid_input");
    const keys=["scopeId","resourceId","expectedTargetVersion","paramsJson","reason"];
    if(Reflect.ownKeys(raw).length!==keys.length||keys.some(k=>{
      const d=Object.getOwnPropertyDescriptor(raw,k);return !d||!("value" in d);
    }))return fail("invalid_input");
    const r=raw as Record<string,unknown>;
    const {scopeId,resourceId,expectedTargetVersion,paramsJson,reason}=r;
    if(!isId(scopeId)||!isId(resourceId)||!isVersion(expectedTargetVersion)||
      typeof paramsJson!=="string"||new TextEncoder().encode(paramsJson).byteLength>8192||
      !safeText(reason,512))return fail("invalid_input");
    let params:unknown;
    try{params=JSON.parse(paramsJson);}catch{return fail("invalid_input");}
    const d=this.options.definition;
    if(!d.validateParams(params))return fail("invalid_input");
    const target={scopeId,resourceId};
    const actor=await this.authorize(target,d.action,deps,ctx);
    if(actor.actorType!=="agent")return fail("forbidden");
    await this.options.mutationGate.assertMutationAllowed();
    const approver=await this.options.resolveApprover(target,actor);
    if(!isId(approver)||approver===actor.delegatedUserId)return fail("forbidden");
    if(idempotencyKey!==undefined&&!/^[A-Za-z0-9._:-]{16,128}$/u.test(idempotencyKey))return fail("invalid_input");
    const id=idempotencyKey===undefined?this.options.generateId():"proposal-"+Array.from(new Uint8Array(
      await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([
        this.options.environment,actor.actorId,actor.agentInstanceId,actor.clientId,actor.delegatedUserId,
        d.action.toolId,idempotencyKey])))),b=>b.toString(16).padStart(2,"0")).join("");
    const expiresAt=this.now()+this.options.ttlMs;
    if(!isId(id)||!Number.isSafeInteger(expiresAt))return fail("invalid_input");
    const p:AgentProposalSnapshot={id,environment:this.options.environment,agent:{...actor},
      requesterId:actor.delegatedUserId,approverId:approver,scopeId,resourceId,toolId:d.action.toolId,
      action:d.action.action,policyVersion:d.policyVersion,targetVersion:expectedTargetVersion,
      paramsJson,reason,expiresAt};
    await this.currentTarget(p);
    await this.options.aiEffectGate?.(target,"start",actor,deps,ctx);
    if(!await this.options.store.create(p)){
      if(idempotencyKey===undefined)return fail("conflict");
      const existing=await this.require(id);
      if(!sameAgent(existing.agent,p.agent)||existing.scopeId!==p.scopeId||existing.resourceId!==p.resourceId||
        existing.targetVersion!==p.targetVersion||existing.paramsJson!==p.paramsJson||existing.reason!==p.reason||
        existing.approverId!==p.approverId||existing.policyVersion!==p.policyVersion||existing.action!==p.action||
        existing.toolId!==p.toolId||existing.state!=="pending"||existing.expiresAt<=this.now())return fail("conflict");
      const w=await this.boundWorkflow(existing);
      if(w.state!=="active"||w.version!==1)return fail("conflict");
      await this.options.aiEffectGate?.(target,"start",actor,deps,ctx);
      return existing;
    }
    const saved=await this.require(id);
    const workflow=await this.workflow(p).start({submissionKey:id,resourceType:workflowKey,resourceId:id,
      definitionKey:workflowKey,definitionVersion:1,requesterId:p.requesterId,requestId:ctx.requestId});
    const bound=await this.advance(saved,{kind:"bind",workflowId:workflow.instance.id});
    this.audit(deps,ctx,p,actor,"agent_approval.propose","success");
    return bound;
  }
  async decide(id:string,expectedRevision:number,decision:"approve"|"reject"|"revise",
    deps:ActorGuardDependencies,ctx:RequestContext):Promise<AgentApprovalRecord>{
    const p=await this.require(id);
    const actor=await this.authorize(inputOf(p),this.options.definition.humanDecision,deps,ctx);
    if(actor.actorType!=="human"||actor.actorId!==p.approverId||actor.actorId===p.requesterId)
      return fail("forbidden");
    try{
    await this.options.mutationGate.assertMutationAllowed();
    if(!isVersion(expectedRevision)||p.revision!==expectedRevision||p.state!=="pending"||
      (decision!=="approve"&&decision!=="reject"&&decision!=="revise"))return fail("conflict");
    await this.checkExpiry(p);
    this.currentDefinition(p);
    if(decision==="approve")await this.currentTarget(p);
    const w=await this.boundWorkflow(p);
    if(w.state!=="active"||w.version!==1)return fail("conflict");
    const item=await this.options.workflowStore.getOpenWorkItem(w.id,p.environment);
    if(!item||item.assigneePrincipal!==p.approverId||item.version!==1)return fail("conflict");
    const command={instanceId:w.id,actorId:actor.actorId,expectedInstanceVersion:1,
      expectedWorkItemVersion:1,requestId:ctx.requestId};
    const workflow=this.workflow(p);
    if(decision==="approve")await workflow.approve(command);
    else if(decision==="reject")await workflow.reject(command);
    else await workflow.returnForCorrection(command);
    // If the second write fails, the proposal is NOT approved and cannot execute.
    // Durable reconciliation is required; do not synthesize a decision from workflow state.
    const next=await this.advance(p,{kind:decision,actorId:actor.actorId,now:this.now()});
    this.audit(deps,ctx,p,actor,"agent_approval."+decision,"success");
    return next;
    }catch(error){
      const operation=decision==="approve"||decision==="reject"||decision==="revise"?
        "agent_approval."+decision:"agent_approval.decide";
      this.audit(deps,ctx,p,actor,operation,"failure",
        error instanceof AgentApprovalError?error.code:"dependency_failure");
      throw error;
    }
  }
  async execute(id:string,expectedRevision:number,deps:ActorGuardDependencies,
    ctx:RequestContext):Promise<AgentApprovalRecord>{
    const p=await this.require(id);
    const actor=await this.authorize(inputOf(p),this.options.definition.action,deps,ctx);
    if(actor.actorType!=="agent"||!sameAgent(actor,p.agent))return fail("forbidden");
    let claimed:AgentApprovalRecord;
    try{
    await this.options.mutationGate.assertMutationAllowed();
    if(!isVersion(expectedRevision)||p.revision!==expectedRevision)return fail("conflict");
    if(p.state!=="approved"||p.decidedBy!==p.approverId)return fail("approval_required");
    await this.checkExpiry(p);
    await this.currentTarget(p);
    const w=await this.boundWorkflow(p);
    if(w.state!=="completed"||w.version!==2)return fail("approval_required");
    await this.options.aiEffectGate?.(inputOf(p),"execute",p.agent,deps,ctx);
    claimed=await this.advance(p,{kind:"claim",now:this.now()});
    }catch(error){
      this.audit(deps,ctx,p,actor,"agent_approval.execute","failure",
        error instanceof AgentApprovalError?error.code:"dependency_failure");
      throw error;
    }
    try{
      // Recheck after acquiring the one-use claim. The business adapter performs
      // its own atomic target-version check; reads here are not a transaction lock.
      const latest=await this.authorize(inputOf(p),this.options.definition.action,deps,ctx);
      if(latest.actorType!=="agent"||!sameAgent(latest,p.agent))fail("forbidden");
      await this.options.mutationGate.assertMutationAllowed();
      if(this.now()>=p.expiresAt)fail("expired");
      await this.currentTarget(p);
      const fixed=Object.freeze({id:p.id,environment:p.environment,agent:Object.freeze({...p.agent}),
        requesterId:p.requesterId,approverId:p.approverId,scopeId:p.scopeId,resourceId:p.resourceId,
        toolId:p.toolId,action:p.action,policyVersion:p.policyVersion,targetVersion:p.targetVersion,
        paramsJson:p.paramsJson,reason:p.reason,expiresAt:p.expiresAt});
      const beforeEffect=async()=>{await this.options.aiEffectGate?.(inputOf(p),"execute",p.agent,deps,ctx);};
      await beforeEffect();
      await this.options.execute(fixed,"agent-approval:"+p.id,beforeEffect);
      const result=await this.advance(claimed,{kind:"success"});
      this.audit(deps,ctx,p,actor,"agent_approval.execute","success");
      return result;
    }catch{
      // May already have performed a mutation. Never recycle or automatically retry.
      try{await this.advance(claimed,{kind:"unknown"});}catch{/* executing is also terminal for retry */}
      this.audit(deps,ctx,p,actor,"agent_approval.execute","failure","execution_unknown");
      return fail("execution_unknown");
    }
  }
}
