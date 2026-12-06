import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync,type SQLInputValue } from "node:sqlite";
import { D1AgentApprovalStore, AgentApprovalService,type ActorActionDefinition,type ActorGuardDependencies,
  type ActorGrant,type ResolvedActor } from "../src/worker/authorization";
import { D1WorkflowStore } from "../src/worker/workflow/d1-store";
import { createApprovedRenameAdapter,approvedRenameAction,validApprovedRenameParams } from "../examples/reuse/agent-approved-rename";

type Statement={run:()=>Promise<unknown>;first:()=>Promise<unknown>;sync:()=>{success:boolean;meta:{changes:number}}};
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
    "0013_idempotency_response_replay","0015_operation_modes","0021_human_workflow","0043_agent_approval"])
    sqlite.exec(readFileSync("migrations/"+m+".sql","utf8"));
  sqlite.exec("INSERT INTO resource_scopes(id,name,created_at,updated_at) VALUES('scope-a','A','t','t'),('scope-b','B','t','t');"+
    "INSERT INTO example_resources(id,name,created_at,updated_at) VALUES('record-a','old','t','t');"+
    "INSERT INTO example_resource_scope_bindings VALUES('record-a','scope-a','t');"+
    "INSERT INTO operation_modes VALUES('test','normal',1,'t','user-a','test');");
  let failDecision=false,failComplete=false,failBind=false;
  const db={prepare(sql:string){
    const s=sqlite.prepare(sql);
    return {bind(...args:SQLInputValue[]):Statement{
      const sync=()=>({success:true,meta:{changes:Number(s.run(...args).changes)}});
      return {sync,run:async()=>sync(),first:async()=>{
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
  const make=()=>new AgentApprovalService({environment:"test",
    definition:{risk:"write",policyVersion:1,action,humanDecision,validateParams:validApprovedRenameParams},
    store:new D1AgentApprovalStore(db),workflowStore:new D1WorkflowStore(db),mutationGate:{assertMutationAllowed:()=>{}},
    now:()=>now,generateId:()=>"id-"+(++ids),ttlMs:2000,resolveApprover:async()=>"reviewer-a",
    loadTargetVersion:adapter.loadTargetVersion,execute:async(p,k)=>{calls++;await adapter.execute(p,k);}});
  const approve=async()=>{const service=make();const p=await service.propose(command,deps,ctx);
    actor={type:"human",userId:"reviewer-a",status:"active"};
    const r=await service.decide(p.id,p.revision,"approve",deps,ctx);actor=agent;return r;};
  return {sqlite,db,make,approve,adapter,deps,store:new D1AgentApprovalStore(db),calls:()=>calls,
    human:()=>{actor={type:"human",userId:"reviewer-a",status:"active"};},agent:()=>{actor=agent;},
    time:(t:number)=>{now=t;},failDecision:()=>{failDecision=true;},failBind:()=>{failBind=true;},
    failComplete:()=>{failComplete=true;}};
}
test("#279 D1 independent services execute one approved CAS rename and one idempotency record",async()=>{
  const f=fixture();try{
    const p=await f.approve();
    assert.equal(await f.store.get("production",p.id),null);
    const results=await Promise.allSettled([f.make().execute(p.id,p.revision,f.deps,ctx),f.make().execute(p.id,p.revision,f.deps,ctx)]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.equal(f.calls(),1);
    assert.equal((await f.store.get("test",p.id))?.state,"executed");
    assert.deepEqual({...f.sqlite.prepare("SELECT name,version FROM example_resources").get()},{name:"approved name",version:2});
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,1);
    assert.equal(f.sqlite.prepare("SELECT state FROM idempotency_records").get()?.state,"completed");
  }finally{f.sqlite.close();}
});
test("#279 D1 immutable snapshot, workflow evidence and revision enforce approval claims",async()=>{
  const f=fixture();try{
    const p=await f.make().propose(command,f.deps,ctx);
    assert.throws(()=>f.sqlite.exec("UPDATE agent_approval_proposals SET reason='changed',revision=revision+1"));
    assert.equal(await f.store.advance("test",p.id,p.revision,{kind:"approve",actorId:"reviewer-a",now:1000}),null);
    assert.equal(await f.store.advance("test",p.id,p.revision,{kind:"claim",now:1000}),null);
    f.human();const a=await f.make().decide(p.id,p.revision,"approve",f.deps,ctx);f.agent();
    assert.equal(await f.store.advance("test",p.id,p.revision,{kind:"claim",now:1000}),null);
    assert.equal(await f.store.advance("test",p.id,a.revision,{kind:"claim",now:3000}),null);
    f.sqlite.exec("UPDATE workflow_transitions SET actor_id='other' WHERE sequence=2");
    assert.equal(await f.store.advance("test",p.id,a.revision,{kind:"claim",now:1000}),null);
    assert.equal(await f.store.inspect("test",p.id),"workflow_mismatch");
  }finally{f.sqlite.close();}
});
test("#279 D1 interrupted bind and human decision never synthesize approval",async()=>{
  const a=fixture();try{a.failBind();await assert.rejects(a.make().propose(command,a.deps,ctx));
    assert.equal(await a.store.inspect("test","id-1"),"binding_interrupted");
  }finally{a.sqlite.close();}
  const f=fixture();try{
    const p=await f.make().propose(command,f.deps,ctx);f.human();f.failDecision();
    await assert.rejects(f.make().decide(p.id,p.revision,"approve",f.deps,ctx));
    assert.equal(await f.store.inspect("test",p.id),"decision_interrupted");f.agent();
    await assert.rejects(f.make().execute(p.id,p.revision,f.deps,ctx),/approval_required/);assert.equal(f.calls(),0);
  }finally{f.sqlite.close();}
});
test("#279 D1 business mode guard and stale version reject without business mutation",async()=>{
  const f=fixture();try{
    const p=await f.approve();f.sqlite.exec("UPDATE operation_modes SET mode='read-only'");
    await assert.rejects(f.make().execute(p.id,p.revision,f.deps,ctx),/execution_unknown/);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM example_resource_changes").get()?.n,0);
    assert.equal(await f.store.inspect("test",p.id),"execution_unconfirmed");
  }finally{f.sqlite.close();}
  const g=fixture();try{
    const p=await g.approve();g.sqlite.exec("UPDATE example_resources SET version=2");
    await assert.rejects(g.make().execute(p.id,p.revision,g.deps,ctx),/stale_target/);assert.equal(g.calls(),0);
  }finally{g.sqlite.close();}
});
test("#279 D1 interrupted execution completion retains reservation and disallows retry",async()=>{
  const f=fixture();try{
    const p=await f.approve();
    f.sqlite.exec("CREATE TRIGGER fail_idem_completion BEFORE UPDATE ON idempotency_records BEGIN SELECT RAISE(ABORT,'fixture completion failure'); END;");
    await assert.rejects(f.make().execute(p.id,p.revision,f.deps,ctx),/execution_unknown/);
    const q=await f.store.get("test",p.id);assert.equal(q?.state,"unknown");
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,2);
    assert.equal(f.sqlite.prepare("SELECT state FROM idempotency_records").get()?.state,"in_progress");
    await assert.rejects(f.make().execute(p.id,q!.revision,f.deps,ctx),/approval_required/);
    assert.equal(f.calls(),1);
  }finally{f.sqlite.close();}
});
