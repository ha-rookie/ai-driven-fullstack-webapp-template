import {D1UsageLedger} from "../src/infrastructure/d1-usage-ledger";
import {createUsageMeter,UsageMeterError,type UsageOccurrence} from "../src/server/usage/usage-meter";
import {reconcileApprovedRenameUsage} from "../src/worker/authorization/local-usage-meter";
import {createLocalAgentQuotaSession,AgentQuotaAdmissionError} from "../src/worker/authorization/local-agent-quota";
import {D1AgentQuotaStore} from "../src/infrastructure/d1-agent-quota-store";
import type {QuotaAcquireInput} from "../src/worker/authorization/agent-rate-limit";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync,type SQLInputValue } from "node:sqlite";
import { D1AgentApprovalStore, AgentApprovalService,type ActorActionDefinition,type ActorGuardDependencies,
  type ActorGrant,type ResolvedActor } from "../src/worker/authorization";
import { D1WorkflowStore } from "../src/worker/workflow/d1-store";
import { createApprovedRenameAdapter,approvedRenameAction,validApprovedRenameParams } from "../src/worker/authorization/agent-approved-rename";
import type {AiEffectGate} from "../src/worker/authorization/ai-operation-control";
import {createLocalApprovedTask} from "../src/worker/agent-task/local-approved-task";
import {D1AgentTaskStore} from "../src/worker/agent-task/d1-store";
import {D1OperationModeStore} from "../src/infrastructure/d1-operation-mode-store";
import {D1DurableAuditStore} from "../src/worker/audit/durable-audit-store";

type Statement={run:()=>Promise<unknown>;first:()=>Promise<unknown>;all:()=>Promise<unknown>;sync:()=>{success:boolean;meta:{changes:number}}};
const action:ActorActionDefinition={toolId:"example_resource.rename",action:approvedRenameAction,mode:"write",
  userPolicy:{[approvedRenameAction]:["editor"]}};
const humanDecision:ActorActionDefinition={toolId:"example_resource.decide",action:"example_resource:approve",mode:"write",
  userPolicy:{"example_resource:approve":["reviewer"]}};
const grant:ActorGrant={scopeId:"scope-a",toolId:action.toolId,action:action.action,mode:"write"};
const agent={type:"agent",agentId:"agent-a",instanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a",
  status:"active",instanceStatus:"active",userStatus:"active",clientStatus:"active",
  consentActive:true,credentialActive:true,expiresAt:100000,clientGrants:[grant],agentGrants:[grant]} as const satisfies ResolvedActor;
const ctx={requestId:"req-a",method:"POST",path:"/local"};
const command={scopeId:"scope-a",resourceId:"record-a",expectedTargetVersion:1,
  paramsJson:'{"name":"approved name"}',reason:"test reason"};
function fixture(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;");
  for(const m of ["0001_core","0002_auth_foundation","0003_authorization_foundation","0004_runtime_integrity",
    "0005_protected_boundary","0010_auditable_entity_fields","0011_soft_delete","0012_idempotency_store",
    "0013_idempotency_response_replay","0015_operation_modes","0016_durable_audit_storage","0017_async_job_runs","0021_human_workflow","0042_agent_identity","0043_agent_approval","0044_agent_tasks"])
    sqlite.exec(readFileSync("migrations/"+m+".sql","utf8"));
  sqlite.exec("INSERT INTO resource_scopes(id,name,created_at,updated_at) VALUES('scope-a','A','t','t'),('scope-b','B','t','t');"+
    "INSERT INTO example_resources(id,name,created_at,updated_at) VALUES('record-a','old','t','t');"+
    "INSERT INTO example_resource_scope_bindings VALUES('record-a','scope-a','t');"+
    "INSERT INTO operation_modes VALUES('test','normal',1,'t','user-a','test');");
  sqlite.exec(readFileSync("migrations/0045_ai_operation_control.sql","utf8"));
  sqlite.exec("INSERT INTO agent_identities VALUES('test','agent-a','active','[]');");
  let failDecision=false,failComplete=false,failBind=false;
  const db={prepare(sql:string){
    const s=sqlite.prepare(sql);
    return {bind(...args:SQLInputValue[]):Statement{
      const sync=()=>({success:true,meta:{changes:Number(s.run(...args).changes)}});
      return {sync,run:async()=>sync(),all:async()=>({success:true,results:s.all(...args)}),first:async()=>{
        if(failDecision&&sql.includes("UPDATE agent_approval_proposals")&&sql.includes("decided_by=?"))throw new Error("decision write failed");
        if(failBind&&sql.includes("UPDATE agent_approval_proposals")&&sql.includes("workflow_id=?"))throw new Error("bind write failed");
        if(failComplete&&sql.includes("UPDATE idempotency_records"))throw new Error("completion failed");
        return s.get(...args)??null;
      }};
    }};
  },batch:async(statements:Statement[])=>{
    sqlite.exec("BEGIN");try{const r=statements.map(s=>s.sync());sqlite.exec("COMMIT");return r;}
    catch(e){sqlite.exec("ROLLBACK");throw e;}
  }} as unknown as D1Database;
  let actor:ResolvedActor=agent,now=1000,ids=0,calls=0;
  const adapter=createApprovedRenameAdapter(db,()=>now);
  const deps:ActorGuardDependencies={resolveActor:async()=>actor,now:()=>now,
    loadMembership:async(userId,scopeId)=>({userId,scopeId,role:userId==="user-a"?"editor":"reviewer"}),
    loadResourceAccess:async(_a,t)=>({scopeId:t.scopeId,allowed:true}),loadEgressGrants:async()=>[grant],
    audit:{write:()=>{}}};
  const make=(aiEffectGate?:AiEffectGate,enforceAiStop=false)=>new AgentApprovalService({environment:"test",
    definition:{risk:"write",policyVersion:1,action,humanDecision,validateParams:validApprovedRenameParams},
    store:new D1AgentApprovalStore(db,enforceAiStop),workflowStore:new D1WorkflowStore(db),mutationGate:{assertMutationAllowed:()=>{}},
    now:()=>now,generateId:()=>"id-"+(++ids),ttlMs:2000,resolveApprover:async()=>"reviewer-a",
    aiEffectGate,loadTargetVersion:adapter.loadTargetVersion,execute:async(p,k,beforeEffect)=>{calls++;await createApprovedRenameAdapter(db,()=>now,enforceAiStop).execute(p,k,beforeEffect);}});
  const makeTask=(aiEffectGate?:AiEffectGate,enforceAiStop=false)=>createLocalApprovedTask({aiEffectGate,enforceAiStop,db,environment:"test",definition:{risk:"write",policyVersion:1,action,humanDecision,validateParams:validApprovedRenameParams},
    mutationGate:{assertMutationAllowed:()=>{}},now:()=>now,generateId:()=>"id-"+(++ids),ttlMs:2000,resolveApprover:async()=>"reviewer-a"});
  const approve=async()=>{const service=make();const p=await service.propose(command,deps,ctx);
    actor={type:"human",userId:"reviewer-a",status:"active"};
    const r=await service.decide(p.id,p.revision,"approve",deps,ctx);actor=agent;return r;};
  return {sqlite,db,make,makeTask,approve,adapter,deps,store:new D1AgentApprovalStore(db),calls:()=>calls,
    human:()=>{actor={type:"human",userId:"reviewer-a",status:"active"};},agent:()=>{actor=agent;},
    time:(t:number)=>{now=t;},failDecision:()=>{failDecision=true;},failBind:()=>{failBind=true;},
    failComplete:()=>{failComplete=true;}};
}
const input={scopeId:"scope-a",resourceId:"record-a",submissionKey:"task-submission-a"};
test("#281 durable task rehydrates, deduplicates and preserves immutable metadata",async()=>{
  const f=fixture();try{
    const a=await f.makeTask().create(input,f.deps,ctx);
    const b=await f.makeTask().create(input,f.deps,ctx);
    assert.equal(a.taskId,b.taskId);assert.equal(a.runId,b.runId);assert.equal(a.status,"waiting_approval");
    assert.equal((await f.makeTask().get(a.taskId,f.deps,ctx)).taskId,a.taskId);
    assert.equal(await new D1AgentTaskStore(f.db).get("production",a.taskId),null);
    assert.throws(()=>f.sqlite.exec("UPDATE agent_tasks SET resource_id='other',revision=revision+1"));
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_tasks").get()?.n,1);
  }finally{f.sqlite.close();}
});
test("#281 pending approval cannot release, proposal link is unique, human decision permits one business mutation",async()=>{
  const f=fixture();try{
    const t=await f.makeTask().create(input,f.deps,ctx),p=await f.make().propose(command,f.deps,ctx);
    const linked=await f.makeTask().bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    assert.equal(linked.status,"waiting_approval");assert.equal(linked.approvalId,p.id);
    await assert.rejects(f.makeTask().executeApproved(t.taskId,linked.revision,f.deps,ctx),/approval_required/);
    const second=await f.makeTask().create({...input,submissionKey:"second"},f.deps,ctx);
    await assert.rejects(f.makeTask().bindApproval(second.taskId,second.revision,p.id,f.deps,ctx),/conflict/);
    f.human();await f.make().decide(p.id,p.revision,"approve",f.deps,ctx);f.agent();
    const results=await Promise.allSettled([f.makeTask().executeApproved(t.taskId,linked.revision,f.deps,ctx),
      f.makeTask().executeApproved(t.taskId,linked.revision,f.deps,ctx)]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    const view=await f.makeTask().get(t.taskId,f.deps,ctx);
    assert.equal(view.status,"completed");assert.equal(view.retryCount,0);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,2);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,1);
    assert.equal(f.sqlite.prepare("SELECT state FROM idempotency_records").get()?.state,"completed");
    assert.equal(f.sqlite.prepare("SELECT state FROM async_job_runs").get()?.state,"completed");
    const audit=await new D1DurableAuditStore({db:f.db,environment:"test"}).search({resourceId:t.taskId,limit:30});
    const traces=audit.items.map(x=>x.record.aiTrace).filter(x=>x?.stage==="task");
    assert.ok(traces.some(x=>x?.taskId===t.taskId&&x.runId===t.runId&&x.approvalId===p.id));
    assert.ok(!JSON.stringify(audit).includes("approved name"));
  }finally{f.sqlite.close();}
});
test("#281 foreign target proposal and cancelled task cannot release",async()=>{
  const f=fixture();try{
    const p=await f.make().propose(command,f.deps,ctx);
    const other=await f.makeTask().create({...input,resourceId:"other"},f.deps,ctx);
    await assert.rejects(f.makeTask().bindApproval(other.taskId,other.revision,p.id,f.deps,ctx),/not_found/);
    await assert.rejects(f.makeTask().create(input,f.deps,ctx),/conflict/);
    const t=await f.makeTask().create({...input,submissionKey:"distinct-cancel-task"},f.deps,ctx),l=await f.makeTask().bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    const c=await f.makeTask().cancel(t.taskId,l.revision,f.deps,ctx);
    assert.equal(c.status,"cancelled");
    f.human();await f.make().decide(p.id,p.revision,"approve",f.deps,ctx);f.agent();
    await assert.rejects(f.makeTask().executeApproved(t.taskId,c.revision,f.deps,ctx),/conflict/);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
  }finally{f.sqlite.close();}
});
test("#281 existing operation mode guard blocks approved write and records uncertain failure without replay",async()=>{
  const f=fixture();try{
    const p=await f.approve(),t=await f.makeTask().create(input,f.deps,ctx);
    const l=await f.makeTask().bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    f.sqlite.exec("UPDATE operation_modes SET mode='read-only'");
    const result=await f.makeTask().executeApproved(t.taskId,l.revision,f.deps,ctx);
    assert.equal(result.status,"failed");assert.equal(result.lastErrorCategory,"execution_unknown");
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    await assert.rejects(f.makeTask().executeApproved(t.taskId,result.revision,f.deps,ctx),/conflict/);
    assert.equal(f.sqlite.prepare("SELECT attempt FROM async_job_runs").get()?.attempt,1);
  }finally{f.sqlite.close();}
});
test("#281 completion failure after business CAS never replays approved mutation",async()=>{
  const f=fixture();try{
    const p=await f.approve(),t=await f.makeTask().create(input,f.deps,ctx);
    const l=await f.makeTask().bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    f.sqlite.exec("CREATE TRIGGER fail_idem_completion BEFORE UPDATE ON idempotency_records BEGIN SELECT RAISE(ABORT,'fixture completion failure'); END;");
    const result=await f.makeTask().executeApproved(t.taskId,l.revision,f.deps,ctx);
    assert.equal(result.status,"failed");assert.equal(result.lastErrorCategory,"execution_unknown");
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,2);
    await assert.rejects(f.makeTask().executeApproved(t.taskId,result.revision,f.deps,ctx),/conflict/);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,1);
    assert.equal(f.sqlite.prepare("SELECT state FROM idempotency_records").get()?.state,"in_progress");
  }finally{f.sqlite.close();}
});

test("#282 stopped task/proposal admission and release preserve waiting state and authorized cleanup",async()=>{
  const f=fixture();try{
    let stopped=true;
    const gate:AiEffectGate=async()=>{if(stopped)throw Error("ai stopped");};
    const tasks=f.makeTask(gate),approvals=f.make(gate);
    await assert.rejects(tasks.create(input,f.deps,ctx),/ai stopped/);
    await assert.rejects(approvals.propose(command,f.deps,ctx),/ai stopped/);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_tasks").get()?.n,0);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_approval_proposals").get()?.n,0);
    stopped=false;
    const p=await approvals.propose(command,f.deps,ctx);
    const t=await tasks.create(input,f.deps,ctx),l=await tasks.bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    stopped=true;
    f.human();const approved=await approvals.decide(p.id,p.revision,"approve",f.deps,ctx);f.agent();
    await assert.rejects(tasks.executeApproved(t.taskId,l.revision,f.deps,ctx),/ai stopped/);
    await assert.rejects(approvals.execute(approved.id,approved.revision,f.deps,ctx),/ai stopped/);
    assert.equal((await tasks.get(t.taskId,f.deps,ctx)).status,"waiting_approval");
    assert.equal((await f.store.get("test",p.id))?.state,"approved");
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    assert.equal((await tasks.cancel(t.taskId,l.revision,f.deps,ctx)).status,"cancelled");
    stopped=false;
    await assert.rejects(tasks.executeApproved(t.taskId,l.revision,f.deps,ctx),/conflict/);
  }finally{f.sqlite.close();}
});
test("#282 stop observed after task release prevents job effect and cannot replay",async()=>{
  const f=fixture();try{
    const p=await f.approve(),t=await f.makeTask().create(input,f.deps,ctx);
    const l=await f.makeTask().bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    let checks=0;const gate:AiEffectGate=async(_target,stage)=>{if(stage==="execute"&&++checks>1)throw Error("ai stopped");};
    const tasks=f.makeTask(gate);
    const result=await tasks.executeApproved(t.taskId,l.revision,f.deps,ctx);
    assert.equal(result.status,"failed");
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,0);
    await assert.rejects(tasks.executeApproved(t.taskId,result.revision,f.deps,ctx),/conflict/);
  }finally{f.sqlite.close();}
});
test("#282 stop observed at final approved rename adapter fence never mutates or replays",async()=>{
  const f=fixture();try{
    const p=await f.approve();
    let checks=0;
    const approvals=f.make(async(_target,stage)=>{if(stage==="execute"&&++checks>=3)throw Error("ai stopped");});
    await assert.rejects(approvals.execute(p.id,p.revision,f.deps,ctx),/execution_unknown/);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,0);
    assert.equal(f.sqlite.prepare("SELECT state FROM idempotency_records").get()?.state,"in_progress");
    await assert.rejects(f.make().execute(p.id,p.revision,f.deps,ctx),/conflict|approval_required/);
  }finally{f.sqlite.close();}
});

test("#282 durable AI flags fence task and proposal SQL even when the earlier guard allowed",async()=>{
  const f=fixture();try{
    const mode=new D1OperationModeStore(f.db,"test");
    assert.equal((await mode.readAiControl()).global,true);
    const stop:AiEffectGate=async()=>{f.sqlite.exec("UPDATE operation_modes SET ai_global_enabled=0");};
    await assert.rejects(f.makeTask(stop,true).create(input,f.deps,ctx),/forbidden/);
    await assert.rejects(f.make(stop,true).propose(command,f.deps,ctx),/conflict/);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_tasks").get()?.n,0);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_approval_proposals").get()?.n,0);
    f.sqlite.exec("UPDATE operation_modes SET ai_global_enabled=1");
    const t=await f.makeTask(undefined,true).create(input,f.deps,ctx);
    const p=await f.make(undefined,true).propose(command,f.deps,ctx);
    const l=await f.makeTask(undefined,true).bindApproval(t.taskId,t.revision,p.id,f.deps,ctx);
    f.human();await f.make(undefined,true).decide(p.id,p.revision,"approve",f.deps,ctx);f.agent();
    await assert.rejects(f.makeTask(stop,true).executeApproved(t.taskId,l.revision,f.deps,ctx),/conflict/);
    assert.equal((await f.makeTask().get(t.taskId,f.deps,ctx)).released,false);
    f.sqlite.exec("UPDATE operation_modes SET ai_global_enabled=1;UPDATE agent_identities SET status='disabled'");
    await assert.rejects(f.makeTask(undefined,true).create({...input,submissionKey:"disabled-agent"},f.deps,ctx),/forbidden/);
    assert.equal((await f.makeTask().cancel(t.taskId,l.revision,f.deps,ctx)).status,"cancelled");
  }finally{f.sqlite.close();}
});
test("#282 atomic business rename fence catches stop after claim and prevents replay",async()=>{
  const f=fixture();try{
    const p=await f.approve();
    let checks=0;
    const gate:AiEffectGate=async(_t,stage)=>{if(stage==="execute"&&++checks===3)
      f.sqlite.exec("UPDATE operation_modes SET ai_rename_enabled=0");};
    await assert.rejects(f.make(gate,true).execute(p.id,p.revision,f.deps,ctx),/execution_unknown/);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,0);
    assert.equal((await f.store.get("test",p.id))?.state,"unknown");
    f.sqlite.exec("UPDATE operation_modes SET ai_rename_enabled=1");
    await assert.rejects(f.make(undefined,true).execute(p.id,p.revision,f.deps,ctx),/conflict|approval_required/);
  }finally{f.sqlite.close();}
});

test("#282 individual agent CAS, stale status and audit rollback share one transaction",async()=>{
  const f=fixture();try{
    // The existing minimal service fixture may omit later user-status migrations.
    if(!f.sqlite.prepare("PRAGMA table_info(users)").all().some(c=>c.name==="status"))
      f.sqlite.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    f.sqlite.exec("INSERT INTO users(id,display_name,created_at,updated_at,status) VALUES('admin-a','Admin','t','t','active');"+
      "INSERT INTO scope_memberships(scope_id,user_id,role,created_at,updated_at) VALUES('scope-a','admin-a','system_admin','t','t');"+
      "INSERT INTO agent_identities VALUES('test','agent-b','active','[]'),('test','agent-revoked','revoked','[]');");
    const store=new D1OperationModeStore(f.db,"test");
    const audit=(id:string)=>f.db.prepare(`INSERT INTO durable_audit_events(id,environment,occurred_at,request_id,category,action,outcome,
      actor_id,scope_id,resource_type,resource_id,record_json,record_sha256,created_at)
      VALUES(?,CASE WHEN changes()=1 THEN 'test' ELSE NULL END,'2026-12-06T00:00:00Z','req-a','mutation','ai_control.stop','success',
      'admin-a','scope-a','agent_identity','agent-a','{}','fixture','2026-12-06T00:00:00Z')`).bind(id);
    const command={agentId:"agent-a",enabled:false,expectedVersion:1,actorId:"admin-a",scopeId:"scope-a",reason:"fixture stop"};
    await store.updateAiAgentControl(command,audit("audit-1"));
    assert.deepEqual(await store.readAiAgentControl("agent-a"),{agentId:"agent-a",status:"disabled",version:2});
    assert.deepEqual(await store.readAiAgentControl("agent-b"),{agentId:"agent-b",status:"active",version:2});
    await assert.rejects(store.updateAiAgentControl({...command,enabled:true},audit("stale")));
    await assert.rejects(store.updateAiAgentControl({...command,enabled:true,expectedVersion:2},audit("audit-1")));
    assert.equal((await store.readAiAgentControl("agent-a"))?.status,"disabled");
    assert.equal((await store.readAiControl()).version,2);
    await assert.rejects(store.updateAiAgentControl({...command,agentId:"agent-revoked",enabled:true,expectedVersion:2},audit("revoked")));
    await assert.rejects(store.updateAiAgentControl({...command,enabled:true,expectedVersion:2,actorId:"unauthorized"},audit("unauthorized")));
    await store.updateAiAgentControl({...command,enabled:true,expectedVersion:2},audit("audit-2"));
    assert.equal((await store.readAiAgentControl("agent-a"))?.status,"active");
    assert.equal((await store.readAiControl()).version,3);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM durable_audit_events WHERE resource_type='agent_identity'").get()?.n,2);
    await assert.rejects(store.updateAiAgentControl(command,audit("aba")));
  }finally{f.sqlite.close();}
});

test("#393 shared SQLite quota atomic reservation, owner release and unresolved deadline",async()=>{
  const f=fixture();try{
    f.sqlite.exec(readFileSync("migrations/0046_agent_quota.sql","utf8"));
    const a=new D1AgentQuotaStore(f.db,"test"),b=new D1AgentQuotaStore(f.db,"test");
    const bucket=(key:string,dimension:"agent"|"tenant",quota=1)=>({key:key.repeat(64),dimension,quota,concurrency:1,windowMs:60000});
    const input=(id:string,agent:string,tenantQuota=100):QuotaAcquireInput=>{
      const nowMs=Date.now();return {nowMs,lease:{id,ownerKey:"f".repeat(64),expiresAtMs:nowMs+30000},
        buckets:[bucket(agent,"agent"),bucket("c","tenant",tenantQuota)]};
    };
    const first=input("lease-a","a"),second=input("lease-b","b");
    const outcomes=await Promise.all([a.acquire(first),b.acquire(second)]);
    assert.equal(outcomes.filter(r=>r.kind==="allow").length,1);
    assert.equal(outcomes.filter(r=>r.kind==="reject"&&r.dimension==="tenant"&&r.reason==="concurrency").length,1);
    const won=outcomes[0].kind==="allow"?first:second,lost=won===first?second:first;
    assert.equal(await b.release({...won.lease,ownerKey:"e".repeat(64)},Date.now()),"owner_mismatch");
    assert.equal(await a.release(won.lease,Date.now()),"released");
    assert.equal(await b.release(won.lease,Date.now()),"absent");
    const other=await b.acquire({...lost,nowMs:Date.now()});
    assert.equal(other.kind,"allow"); // denied reservation did not consume any rolling bucket
    assert.equal(await a.release(lost.lease,Date.now()),"released");
    const same=input("lease-retry",won===first?"a":"b");
    const limited=await a.acquire(same);assert.equal(limited.kind,"reject");
    if(limited.kind==="reject"){assert.equal(limited.dimension,"agent");assert.equal(limited.reason,"quota");}
    f.sqlite.exec("UPDATE agent_quota_reservations SET quota_expires_at_ms=0 WHERE released=1");
    const fresh=input("lease-fresh","a");assert.equal((await a.acquire(fresh)).kind,"allow");
    const expired=Date.now()-1;
    f.sqlite.prepare("UPDATE agent_quota_reservations SET lease_expires_at_ms=? WHERE lease_id=?").run(expired,fresh.lease.id);
    await assert.rejects(b.acquire(input("lease-blocked","b")),/unavailable/);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_quota_reservations WHERE released=0").get()?.n,1);
    // A known-settled owner may release, even after its execution deadline.
    assert.equal(await a.release({...fresh.lease,expiresAtMs:expired},Date.now()),"released");
    assert.equal((await b.acquire(input("lease-after-settlement","b"))).kind,"allow");
    await assert.rejects(a.acquire({...input("skew","d"),nowMs:Date.now()-60000}),/clock skew/);
  }finally{f.sqlite.close();}
});
test("#393 persistent existing burst increment contract shared across store instances",async()=>{
  const f=fixture();try{
    f.sqlite.exec(readFileSync("migrations/0046_agent_quota.sql","utf8"));
    const a=new D1AgentQuotaStore(f.db,"test"),b=new D1AgentQuotaStore(f.db,"test");
    const nowMs=Date.now(),key="rate-limit:v1:ai-read-agent:actor:"+"a".repeat(64)+":"+nowMs;
    const input={key,nowMs,resetAtMs:nowMs+60000};
    const counts=await Promise.all([a.increment(input),b.increment(input),a.increment(input)]);
    assert.deepEqual([...counts].sort(),[1,2,3]);
    assert.equal(f.sqlite.prepare("SELECT count FROM agent_rate_buckets").get()?.count,3);
    await assert.rejects(a.increment({...input,resetAtMs:nowMs}),/elapsed|invalid/);
    assert.throws(()=>new D1AgentQuotaStore(f.db,"production" as unknown as "local"));
  }finally{f.sqlite.close();}
});

test("#393 reconciliation requires exact terminal execution and atomic audit",async()=>{
  const f=fixture();try{
    for(const m of ["0046_agent_quota","0047_agent_quota_reconciliation"])
      f.sqlite.exec(readFileSync("migrations/"+m+".sql","utf8"));
    if(!f.sqlite.prepare("PRAGMA table_info(users)").all().some(c=>c.name==="status"))
      f.sqlite.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    f.sqlite.exec("INSERT INTO users(id,display_name,created_at,updated_at,status) VALUES('admin-a','Admin','t','t','active');"+
      "INSERT INTO scope_memberships(scope_id,user_id,role,created_at,updated_at) VALUES('scope-a','admin-a','system_admin','t','t');");
    const store=new D1AgentQuotaStore(f.db,"test"),p=await f.approve();
    const owner={actorId:"agent-a",agentInstanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a"};
    const nowMs=Date.now(),lease={id:"reconcile-a",ownerKey:"a".repeat(64),expiresAtMs:nowMs+30000};
    assert.equal((await store.acquire({nowMs,lease,buckets:[{dimension:"agent",key:"b".repeat(64),quota:10,concurrency:10,windowMs:60000}]})).kind,"allow");
    await assert.rejects(store.bindExecution(lease,{kind:"approval",id:p.id,revision:p.revision},{...owner,actorId:"foreign"},"scope-a"));
    await store.bindExecution(lease,{kind:"approval",id:p.id,revision:p.revision},owner,"scope-a");
    await assert.rejects(store.bindExecution(lease,{kind:"approval",id:p.id,revision:p.revision},owner,"scope-a"));
    const audit=(id:string)=>f.db.prepare(`INSERT INTO durable_audit_events(id,environment,occurred_at,request_id,category,action,outcome,
      actor_id,scope_id,resource_type,resource_id,record_json,record_sha256,created_at)
      VALUES(?,CASE WHEN changes()=1 THEN 'test' ELSE NULL END,'2026-12-06T00:00:00Z','req-a','mutation','ai_control.quota_reconcile','success',
      'admin-a','scope-a','agent_quota_reservation','reconcile-a','{}','fixture','2026-12-06T00:00:00Z')`).bind(id);
    const expired=Date.now()-1000;
    f.sqlite.prepare("UPDATE agent_quota_reservations SET lease_expires_at_ms=? WHERE lease_id=?").run(expired,lease.id);
    const cmd={leaseId:lease.id,expectedExpiresAtMs:expired,actorId:"admin-a",scopeId:"scope-a"};
    assert.equal((await store.unresolved())[0].recoverable,false);
    await assert.rejects(store.reconcile(cmd,audit("too-early")));
    assert.equal((await f.make().execute(p.id,p.revision,f.deps,ctx)).state,"executed");
    assert.equal((await store.unresolved())[0].recoverable,true);
    await assert.rejects(store.reconcile({...cmd,expectedExpiresAtMs:expired-1},audit("stale")));
    await assert.rejects(store.reconcile({...cmd,actorId:"unknown"},audit("unauthorized")));
    f.sqlite.exec("CREATE TRIGGER fail_quota_audit BEFORE INSERT ON durable_audit_events WHEN NEW.action='ai_control.quota_reconcile' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(store.reconcile(cmd,audit("failed")));
    assert.equal((await store.unresolved())[0].recoverable,true);
    f.sqlite.exec("DROP TRIGGER fail_quota_audit");
    await store.reconcile(cmd,audit("success"));
    assert.equal((await store.unresolved()).length,0);
    assert.equal(f.sqlite.prepare("SELECT released FROM agent_quota_reservations WHERE lease_id='reconcile-a'").get()?.released,1);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,2);
    await assert.rejects(store.reconcile(cmd,audit("repeat")));
  }finally{f.sqlite.close();}
});
test("#393 REST and future MCP adapters share one trusted policy and durable buckets",async()=>{
  const f=fixture();try{
    for(const m of ["0046_agent_quota","0047_agent_quota_reconciliation"])
      f.sqlite.exec(readFileSync("migrations/"+m+".sql","utf8"));
    const owner={actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a"} as const;
    const session=(transport:"rest"|"mcp")=>createLocalAgentQuotaSession(f.db,
      {...ctx,requestId:"req-"+transport},"workhub.inquiry.classify","test");
    for(let i=0;i<8;i++){
      const q=session(i%2===0?"rest":"mcp");await q.enter(owner,"scope-a");q.assertDeadline();assert.equal(await q.settle(true),true);
    }
    const rejected=session("mcp");
    await assert.rejects(rejected.enter(owner,"scope-a"),(e:unknown)=>e instanceof AgentQuotaAdmissionError&&
      e.rejection?.dimension==="agent"&&e.rejection.reason==="quota");
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_quota_reservations WHERE released=1").get()?.n,8);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM durable_audit_events WHERE action='rate_limit_guard.agent.quota'").get()?.n,1);
  }finally{f.sqlite.close();}
});

test("#394 durable usage ledger atomic replay, immutable events and tenant filters",async()=>{
  const f=fixture();try{
    f.sqlite.exec(readFileSync("migrations/0048_usage_ledger.sql","utf8"));
    const a=createUsageMeter(new D1UsageLedger(f.db,"test"),"test"),b=createUsageMeter(new D1UsageLedger(f.db,"test"),"test");
    const at="1970-01-01T00:00:01.000Z";
    const event:UsageOccurrence={tenantId:"scope-a",subject:{actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",
      clientId:"client-a",delegatedUserId:"user-a"},action:"example_resource.rename",occurrenceId:"occ-a",
      unit:"tool_invocation",quantity:1,outcome:"success",occurredAt:at,execution:{kind:"approval",id:"approval-a"}};
    const results=await Promise.all([a.record(event),b.record(event)]);
    assert.equal(results.filter(x=>x.kind==="recorded").length,1);
    assert.equal(results.filter(x=>x.kind==="duplicate").length,1);
    assert.deepEqual(results[0].event,results[1].event);
    await assert.rejects(b.record({...event,quantity:2}),(e:unknown)=>e instanceof UsageMeterError&&e.code==="conflict");
    await a.record({...event,tenantId:"scope-b",tokens:{input:0}});
    await a.record({...event,occurrenceId:"service-a",subject:{actorType:"service",actorId:"svc-a"},apiClientId:"svc-client",quantity:3});
    const q={tenantId:"scope-a",from:"1970-01-01T00:00:00.000Z",to:"1970-01-02T00:00:00.000Z"};
    assert.equal((await b.aggregate(q))[0].quantity,4);
    assert.equal((await b.aggregate({...q,apiClientId:"client-a"}))[0].quantity,1);
    assert.equal((await b.aggregate(q))[0].tokens.input.reported,0);
    assert.equal((await b.aggregate({...q,tenantId:"scope-b"}))[0].tokens.input.reported,1);
    assert.equal((await b.findExecution({tenantId:"scope-a",kind:"approval",id:"approval-a"})).length,2);
    assert.throws(()=>f.sqlite.exec("UPDATE usage_ledger SET occurred_at='t'"));
    assert.throws(()=>f.sqlite.exec("DELETE FROM usage_ledger"));
    assert.throws(()=>new D1UsageLedger(f.db,"production" as "test"));
  }finally{f.sqlite.close();}
});
test("#394 reconcile only proven approved rename, repair partial meter failure without business replay",async()=>{
  const f=fixture();try{
    f.sqlite.exec(readFileSync("migrations/0048_usage_ledger.sql","utf8"));
    const p=await f.approve();
    await assert.rejects(reconcileApprovedRenameUsage(f.db,"test","scope-a",p.id));
    const done=await f.make().execute(p.id,p.revision,f.deps,ctx);assert.equal(done.state,"executed");
    await assert.rejects(reconcileApprovedRenameUsage(f.db,"test","scope-b",p.id));
    f.sqlite.exec("CREATE TRIGGER fail_meter BEFORE INSERT ON usage_ledger WHEN json_extract(NEW.record_json,'$.unit')='tool_invocation' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    await assert.rejects(reconcileApprovedRenameUsage(f.db,"test","scope-a",p.id));
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM usage_ledger").get()?.n,1);
    f.sqlite.exec("DROP TRIGGER fail_meter");
    assert.deepEqual(await reconcileApprovedRenameUsage(f.db,"test","scope-a",p.id),{business:"duplicate",tool:"recorded"});
    assert.deepEqual(await reconcileApprovedRenameUsage(f.db,"test","scope-a",p.id),{business:"duplicate",tool:"duplicate"});
    const rows=await createUsageMeter(new D1UsageLedger(f.db,"test"),"test").findExecution({tenantId:"scope-a",kind:"approval",id:p.id});
    assert.equal(rows.length,2);assert.ok(rows.every(e=>e.outcome==="success"&&e.tokens===undefined));
    assert.equal(f.calls(),1);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,2);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,1);
  }finally{f.sqlite.close();}
});
