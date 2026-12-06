import assert from "node:assert/strict";
import test from "node:test";
import {AgentTaskService,InMemoryAgentTaskStore,projectAgentTask} from "../src/worker/agent-task/lifecycle";
import {InMemoryAsyncJobStateStore} from "../src/shared/async-job";
import {toStructuredAuditRecord} from "../src/worker/audit";
import type {AuditEvent} from "../src/worker/audit/types";
import type {ActorActionDefinition,ActorGrant,ActorGuardDependencies,ResolvedActor} from "../src/worker/authorization/actor-guard";

const ctx={requestId:"req-a",method:"POST",path:"/local-task"};
const command={scopeId:"scope-a",resourceId:"resource-a",submissionKey:"submission-a"};
function fixture(mode:"read"|"write"="read"){
  const definition:ActorActionDefinition={toolId:"record.inspect",action:"record:inspect",mode,userPolicy:{"record:inspect":["member"]}};
  const grant:ActorGrant={scopeId:"scope-a",toolId:definition.toolId,action:definition.action,mode};
  let now=1000,ids=0,calls=0,broken=false;
  const agent={type:"agent",agentId:"agent-a",instanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a",
    status:"active",instanceStatus:"active",clientStatus:"active",userStatus:"active",
    consentActive:true,credentialActive:true,expiresAt:100000,clientGrants:[grant],agentGrants:[grant]} as const satisfies ResolvedActor;
  let actor:ResolvedActor=agent;
  const events:AuditEvent[]=[],store=new InMemoryAgentTaskStore(),jobs=new InMemoryAsyncJobStateStore();
  let onRead:(()=>Promise<void>)|undefined;
  const deps:ActorGuardDependencies={resolveActor:async()=>actor,loadMembership:async(userId,scopeId)=>({userId,scopeId,role:"member"}),
    loadResourceAccess:async(_a,target)=>({scopeId:target.scopeId,allowed:true}),loadEgressGrants:async()=>[grant],now:()=>now,
    audit:{write:e=>{events.push(e);}}};
  const service=new AgentTaskService({environment:"test",definition,store,jobs,ttlMs:2000,now:()=>now,
    generateId:()=>"id-"+(++ids),read:async()=>{calls++;if(broken)throw Error("PRIVATE_DOWNSTREAM");await onRead?.();}});
  return {service,deps,events,store,jobs,create:()=>service.create(command,deps,ctx),calls:()=>calls,
    time:(t:number)=>{now=t;},breakRead:()=>{broken=true;},hold:(fn:()=>Promise<void>)=>{onRead=fn;},
    revoke:()=>{actor={...agent,consentActive:false};},other:()=>{actor={...agent,agentId:"other-agent"};}};
}
test("#281 duplicate submission preserves task/run identity and detects changed target",async()=>{
  const f=fixture();
  const [a,b]=await Promise.all([f.create(),f.create()]);
  assert.equal(a.taskId,b.taskId);assert.equal(a.runId,b.runId);assert.notEqual(a.taskId,a.runId);
  assert.equal(a.status,"queued");assert.equal(a.correlationId,ctx.requestId);
  await assert.rejects(f.service.create({...command,resourceId:"other"},f.deps,ctx),/conflict/);
  await assert.rejects(f.service.create({...command,prompt:"PRIVATE_PROMPT"},f.deps,ctx),/invalid_input/);
  const next=await f.service.create({...command,submissionKey:"submission-b"},f.deps,ctx);
  assert.notEqual(next.taskId,a.taskId);assert.notEqual(next.runId,a.runId);
});
test("#281 existing #51 executes only one read and projects actual running/completed state",async()=>{
  const f=fixture(),task=await f.create();
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;});const blocked=new Promise<void>(r=>{release=r;});
  f.hold(async()=>{entered();await blocked;});
  const execution=f.service.executeRead(task.taskId,task.revision,f.deps,ctx);
  await started;
  try{
    const running=await f.service.get(task.taskId,f.deps,ctx);
    assert.equal(running.status,"running");assert.equal(running.released,true);
    await assert.rejects(f.service.executeRead(task.taskId,task.revision,f.deps,ctx),/conflict/);
    await assert.rejects(f.service.cancel(task.taskId,running.revision,f.deps,ctx),/conflict/);
  }finally{release();}
  const completed=await execution;
  assert.equal(completed.status,"completed");assert.equal(completed.retryCount,0);assert.ok(completed.completedAt);
  assert.equal(f.calls(),1);
  const record=await f.store.get("test",task.taskId);assert.ok(record);
  assert.equal((await f.jobs.getByIdempotencyKey(record.envelope.idempotencyKey))?.state,"completed");
  const traces=f.events.map(e=>toStructuredAuditRecord(e,"2026-12-06T00:00:00.000Z")).filter(e=>e.aiTrace?.stage==="task");
  assert.deepEqual(traces.map(e=>e.action),["agent_task.submit","agent_task.release","agent_task.run"]);
  assert.ok(traces.every(e=>e.aiTrace?.taskId===task.taskId&&e.aiTrace?.runId===task.runId));
});
test("#281 write task remains waiting_approval with no generic execution/resume",async()=>{
  const f=fixture("write"),a=await f.create();
  assert.equal(a.status,"waiting_approval");
  await assert.rejects(f.service.executeRead(a.taskId,a.revision,f.deps,ctx),/approval_required/);
  assert.equal((await f.service.get(a.taskId,f.deps,ctx)).status,"waiting_approval");assert.equal(f.calls(),0);
});
test("#281 cancellation and expiry are distinct terminal pre-release states",async()=>{
  const f=fixture(),a=await f.create();
  const cancelled=await f.service.cancel(a.taskId,a.revision,f.deps,ctx);
  assert.equal(cancelled.status,"cancelled");assert.ok(cancelled.completedAt);
  await assert.rejects(f.service.executeRead(a.taskId,cancelled.revision,f.deps,ctx),/conflict/);
  const b=await f.service.create({...command,submissionKey:"submission-b"},f.deps,ctx);
  await assert.rejects(f.service.expire(b.taskId,b.revision,f.deps,ctx),/conflict/);
  f.time(3000);
  await assert.rejects(f.service.executeRead(b.taskId,b.revision,f.deps,ctx),/expired/);
  const expired=await f.service.expire(b.taskId,b.revision,f.deps,ctx);
  assert.equal(expired.status,"expired");assert.notEqual(expired.status,cancelled.status);
  assert.equal(f.calls(),0);
});
test("#281 unknown read failure is terminal without raw detail or retry",async()=>{
  const f=fixture(),a=await f.create();f.breakRead();
  const result=await f.service.executeRead(a.taskId,a.revision,f.deps,ctx);
  assert.equal(result.status,"failed");assert.equal(result.lastErrorCategory,"dependency_failure");assert.equal(result.retryCount,0);
  assert.equal(f.calls(),1);assert.ok(!JSON.stringify({result,events:f.events}).includes("PRIVATE_DOWNSTREAM"));
  await assert.rejects(f.service.executeRead(a.taskId,result.revision,f.deps,ctx),/conflict/);
  assert.equal(f.calls(),1);
});
test("#281 revoked agent and other owner cannot read or execute existing task",async()=>{
  const f=fixture(),a=await f.create();f.other();
  await assert.rejects(f.service.get(a.taskId,f.deps,ctx),/not_found/);
  f.revoke();await assert.rejects(f.service.executeRead(a.taskId,a.revision,f.deps,ctx),/forbidden/);
  assert.equal(f.calls(),0);
});
test("#281 projection rejects foreign job records rather than exposing state",async()=>{
  const f=fixture(),a=await f.create();await f.service.executeRead(a.taskId,a.revision,f.deps,ctx);
  const r=await f.store.get("test",a.taskId);assert.ok(r);
  const job=await f.jobs.getByIdempotencyKey(r.envelope.idempotencyKey);assert.ok(job);
  assert.throws(()=>projectAgentTask(r,{...job,jobId:"other"}),/conflict/);
});
