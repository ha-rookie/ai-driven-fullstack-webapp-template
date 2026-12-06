import assert from "node:assert/strict";
import test from "node:test";
import { AgentApprovalService, InMemoryAgentApprovalStore, agentActionPolicy,
  type ActorActionDefinition,type ActorGrant,type ActorGuardDependencies,type ResolvedActor,
  type AgentProposalSnapshot } from "../src/worker/authorization";
import { InMemoryWorkflowStore } from "../src/worker/workflow/in-memory-store";
import type { AuditEvent } from "../src/worker/audit/types";

const action:ActorActionDefinition={toolId:"record.update",action:"record:write",mode:"write",
  userPolicy:{"record:write":["editor"]}};
const humanDecision:ActorActionDefinition={toolId:"record.decide",action:"record:approve",mode:"write",
  userPolicy:{"record:approve":["reviewer"]}};
const grant:ActorGrant={scopeId:"scope-a",toolId:action.toolId,action:action.action,mode:"write"};
const agent={type:"agent",agentId:"agent-a",instanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a",
  status:"active",instanceStatus:"active",userStatus:"active",clientStatus:"active",
  consentActive:true,credentialActive:true,expiresAt:100000,clientGrants:[grant],agentGrants:[grant]} as const satisfies ResolvedActor;
const context={requestId:"request-a",method:"POST",path:"/local-approval"};
const input={scopeId:"scope-a",resourceId:"record-a",expectedTargetVersion:1,
  paramsJson:'{"value":42}',reason:"private review reason"};

function fixture(){
  let now=1000,version=1,actor:ResolvedActor=agent,allowed=true,approver="reviewer-a",blocked=false,uncertain=false,ids=0;
  const events:AuditEvent[]=[],calls:{fixed:Readonly<AgentProposalSnapshot>;key:string}[]=[];
  const store=new InMemoryAgentApprovalStore(),workflowStore=new InMemoryWorkflowStore();
  const deps:ActorGuardDependencies={resolveActor:async()=>actor,now:()=>now,
    loadMembership:async(userId,scopeId)=>({userId,scopeId,role:userId==="user-a"?"editor":"reviewer"}),
    loadResourceAccess:async(_actor,target)=>({scopeId:target.scopeId,allowed}),
    loadEgressGrants:async()=>[grant],audit:{write:e=>{events.push(e);}}};
  const options={environment:"test",definition:{risk:"write" as const,policyVersion:1,action,humanDecision,
    validateParams:(p:unknown)=>!!p&&typeof p==="object"&&Object.keys(p).length===1&&
      typeof (p as {value?:unknown}).value==="number"},store,workflowStore,
    mutationGate:{assertMutationAllowed:()=>{if(blocked)throw new Error("operation mode");}},
    now:()=>now,generateId:()=>"id-"+(++ids),ttlMs:2000,
    resolveApprover:async()=>approver,loadTargetVersion:async()=>version,
    execute:async(fixed:Readonly<AgentProposalSnapshot>,key:string)=>{
      assert.equal(fixed.targetVersion,version);calls.push({fixed,key});
      if(uncertain)throw new Error("private downstream detail");version++;
    }};
  const service=new AgentApprovalService(options);
  const human=(id="reviewer-a")=>{actor={type:"human",userId:id,status:"active"};};
  const propose=()=>service.propose({...input},deps,context);
  const approve=async()=>{const p=await propose();human();const a=await service.decide(p.id,p.revision,"approve",deps,context);actor=agent;return a;};
  return {service,store,workflowStore,deps,events,calls,options,propose,approve,human,
    setActor:(a:ResolvedActor)=>{actor=a;},setTime:(t:number)=>{now=t;},
    setVersion:(v:number)=>{version=v;},setAllowed:(v:boolean)=>{allowed=v;},
    setApprover:(a:string)=>{approver=a;},block:()=>{blocked=true;},uncertain:()=>{uncertain=true;}};
}
test("#279 risk classification fails closed and only write is executable in initial slice",()=>{
  assert.equal(agentActionPolicy("read"),"direct");
  assert.equal(agentActionPolicy("write"),"human_approval");
  assert.equal(agentActionPolicy("approval"),"human_approval");
  assert.equal(agentActionPolicy("destructive"),"human_only");
  assert.equal(agentActionPolicy("unknown"),"human_only");
  const f=fixture();
  assert.throws(()=>new AgentApprovalService({...f.options,definition:{...f.options.definition,risk:"destructive"}}),/invalid_input/);
});
test("#279 fixed proposal, independent human workflow approval and single execution",async()=>{
  const f=fixture();const p=await f.propose();
  assert.equal(p.state,"pending");assert.equal(p.requesterId,"user-a");assert.equal(p.approverId,"reviewer-a");
  await assert.rejects(f.service.execute(p.id,p.revision,f.deps,context),/approval_required/);
  assert.equal(f.calls.length,0);
  f.human();const approved=await f.service.decide(p.id,p.revision,"approve",f.deps,context);
  assert.equal(approved.decidedBy,"reviewer-a");
  assert.equal((await f.workflowStore.getInstance(approved.workflowId!,"test"))?.state,"completed");
  // Modifying returned snapshots cannot change the store.
  Object.assign(approved,{paramsJson:'{"value":999}',reason:"changed"});
  Object.assign(approved.agent,{delegatedUserId:"fake"});
  f.setActor(agent);
  const result=await f.service.execute(approved.id,approved.revision,f.deps,context);
  assert.equal(result.state,"executed");assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].fixed.paramsJson,input.paramsJson);assert.equal(f.calls[0].fixed.reason,input.reason);
  assert.equal(f.calls[0].key,"agent-approval:"+p.id);
  assert.ok(f.events.some(e=>e.action==="agent_approval.approve"&&e.actorIdentity?.actorType==="human"));
  assert.ok(f.events.some(e=>e.action==="agent_approval.execute"&&e.actorIdentity?.actorType==="agent"));
  assert.ok(!JSON.stringify(f.events).includes(input.reason));assert.ok(!JSON.stringify(f.events).includes("paramsJson"));
});
test("#279 rejects agent decision, requester self-approval, forged identity and foreign human",async()=>{
  const f=fixture();const p=await f.propose();
  await assert.rejects(f.service.decide(p.id,p.revision,"approve",f.deps,context),/forbidden/);
  f.human("user-a");await assert.rejects(f.service.decide(p.id,p.revision,"approve",f.deps,context),/forbidden/);
  f.human("other-reviewer");await assert.rejects(f.service.decide(p.id,p.revision,"approve",f.deps,context),/forbidden/);
  f.setActor(agent);f.setApprover("user-a");await assert.rejects(f.propose(),/forbidden/);
  await assert.rejects(f.service.propose({...input,approverId:"user-a"},f.deps,context),/invalid_input/);
  assert.equal(f.calls.length,0);
});
test("#279 reject and revise require a new proposal; workflow state alone cannot authorize execution",async()=>{
  for(const decision of ["reject","revise"] as const){
    const f=fixture();const p=await f.propose();f.human();
    const decided=await f.service.decide(p.id,p.revision,decision,f.deps,context);
    assert.equal(decided.state,decision==="reject"?"rejected":"revision_required");
    f.setActor(agent);
    await assert.rejects(f.service.execute(p.id,decided.revision,f.deps,context),/approval_required/);
    assert.equal(f.calls.length,0);assert.ok(f.events.some(e=>e.action==="agent_approval."+decision));
  }
  const f=fixture();const p=await f.propose();const w=await f.workflowStore.getInstance(p.workflowId!,"test");
  assert.ok(w);
  // Even an independently completed workflow cannot substitute a human decision record.
  Object.assign(w,{state:"completed",version:2});
  await assert.rejects(f.service.execute(p.id,p.revision,f.deps,context),/approval_required/);
});
test("#279 expiry, changed target, stale revision, current actor revocation and operation mode deny",async()=>{
  const a=fixture();const p=await a.approve();a.setTime(3000);
  await assert.rejects(a.service.execute(p.id,p.revision,a.deps,context),/expired/);
  assert.equal((await a.store.get("test",p.id))?.state,"expired");
  const b=fixture();const q=await b.approve();b.setVersion(2);
  await assert.rejects(b.service.execute(q.id,q.revision,b.deps,context),/stale_target/);
  b.setVersion(1);
  await assert.rejects(b.service.execute(q.id,q.revision-1,b.deps,context),/conflict/);
  b.setActor({...agent,consentActive:false});
  await assert.rejects(b.service.execute(q.id,q.revision,b.deps,context),/forbidden/);
  b.setActor({...agent,instanceId:"other-instance"});
  await assert.rejects(b.service.execute(q.id,q.revision,b.deps,context),/forbidden/);
  b.setActor(agent);b.setAllowed(false);
  await assert.rejects(b.service.execute(q.id,q.revision,b.deps,context),/forbidden/);
  b.setAllowed(true);b.block();await assert.rejects(b.service.execute(q.id,q.revision,b.deps,context),/operation mode/);
  assert.equal(a.calls.length+b.calls.length,0);
});
test("#279 concurrent claims allow only one callback and uncertain execution never retries",async()=>{
  const f=fixture();const p=await f.approve();
  const outcomes=await Promise.allSettled([f.service.execute(p.id,p.revision,f.deps,context),
    f.service.execute(p.id,p.revision,f.deps,context)]);
  assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);assert.equal(f.calls.length,1);
  const g=fixture();const q=await g.approve();g.uncertain();
  await assert.rejects(g.service.execute(q.id,q.revision,g.deps,context),/execution_unknown/);
  const stored=await g.store.get("test",q.id);assert.equal(stored?.state,"unknown");
  await assert.rejects(g.service.execute(q.id,stored!.revision,g.deps,context),/approval_required/);
  assert.equal(g.calls.length,1);assert.ok(!JSON.stringify(g.events).includes("private downstream detail"));
});
