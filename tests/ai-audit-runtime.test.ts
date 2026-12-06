import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import {createConfiguredAIProvider,createFakeAIProvider,AIProviderError,AIProviderAuditError} from "../src/server/ai/provider";
import {D1DurableAuditStore,type AuditEvent,type AuditActorIdentity} from "../src/worker/audit";
import {AgentClientLifecycle,D1AgentRegistry,authorizeActorAction,registeredAgentDependencies,
  type ActorGrant,type ResolvedActor,type ActorActionDefinition} from "../src/worker/authorization";
import {generateSessionToken,hashSessionToken} from "../src/worker/auth";
import {handleLocalAgentApprovalApi} from "../src/worker/agent-approval-api";
import {DEFAULT_SESSION_POLICY} from "../src/worker/auth/application-session";

const identity={actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a"} as const satisfies AuditActorIdentity;
const ctx={requestId:"req-a",method:"POST",path:"/local"};
const action:ActorActionDefinition={toolId:"example_resource.rename",action:"example_resource:write",mode:"write",userPolicy:{"example_resource:write":["employee"]}};
const grant:ActorGrant={scopeId:"workhub-company",toolId:action.toolId,action:action.action,mode:"write"};
type Stmt={sync:()=>{success:boolean;meta:{changes:number}}};
function fixture(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,status TEXT);CREATE TABLE scope_memberships(scope_id TEXT,user_id TEXT,role TEXT);INSERT INTO users VALUES('user-a','active'),('admin-a','active');INSERT INTO scope_memberships VALUES('workhub-company','user-a','employee'),('management','admin-a','system_admin');");
  for(const m of ["0015_operation_modes","0016_durable_audit_storage","0042_agent_identity"])sqlite.exec(readFileSync("migrations/"+m+".sql","utf8"));
  sqlite.exec("INSERT INTO operation_modes VALUES('local','normal',1,'2026-12-06T00:00:00.000Z','admin-a','fixture');");
  const db={prepare(sql:string){const s=sqlite.prepare(sql);return {bind(...args:SQLInputValue[]){
    const sync=()=>({success:true,meta:{changes:Number(s.run(...args).changes)}});
    return {sync,run:async()=>sync(),first:async()=>s.get(...args)??null,all:async()=>({results:s.all(...args)})};
  }};},batch:async(stmts:Stmt[])=>{sqlite.exec("BEGIN");try{const r=stmts.map(s=>s.sync());sqlite.exec("COMMIT");return r;}
    catch(e){sqlite.exec("ROLLBACK");throw e;}}} as unknown as D1Database;
  const store=new D1DurableAuditStore({db,environment:"local"});
  let actor:ResolvedActor={type:"human",userId:"admin-a",status:"active"};
  const lifecycle=new AgentClientLifecycle({db,environment:"local",managementScopeId:"management",resolveActor:async()=>actor});
  return {sqlite,db,store,lifecycle,actor:(a:ResolvedActor)=>{actor=a;}};
}
const options=(sink:{append:(event:AuditEvent)=>Promise<void>})=>({sink,request:ctx,actor:identity,
  scopeId:grant.scopeId,resourceId:"resource-a",trace:{toolId:grant.toolId,operation:grant.action,risk:"write" as const,
  providerId:"provider-alias",modelId:"model-alias",taskId:"task-a",approvalId:"approval-a",approverId:"reviewer-a"},
  generateRunId:()=>"run-a",now:()=>1000});
test("#280 configured provider executes and persists logical run start/result using existing D1 audit",async()=>{
  const f=fixture();try{
    let calls=0;
    const p=createConfiguredAIProvider({local:()=>{const fake=createFakeAIProvider("PRIVATE_OUTPUT",{result:"PRIVATE_STRUCTURED"});
      return {...fake,generateText:async r=>{calls++;return fake.generateText(r);}};}},{provider:"local",model:"model-a"},options(f.store));
    assert.equal((await p.generateText({model:"model-a",prompt:"PRIVATE_PROMPT"})).output,"PRIVATE_OUTPUT");
    assert.equal(calls,1);
    const records=(await f.store.search({requestId:ctx.requestId})).items.map(x=>x.record);
    assert.equal(records.length,2);assert.ok(records.some(x=>x.action==="ai.provider.start"));
    const finish=records.find(x=>x.action==="ai.provider.finish");
    assert.equal(finish?.aiTrace?.runId,"run-a");assert.equal(finish?.aiTrace?.taskId,"task-a");
    assert.equal(finish?.aiTrace?.approvalId,"approval-a");assert.equal(finish?.aiTrace?.providerId,"provider-alias");
    assert.equal(finish?.aiTrace?.latencyMs,0);assert.ok(!JSON.stringify(records).includes("PRIVATE_"));
  }finally{f.sqlite.close();}
});
test("#280 provider error normalized, same-provider retry and audit failure never replay logical execution",async()=>{
  const events:AuditEvent[]=[];let calls=0;
  const registry={local:()=>({generateText:async()=>{calls++;throw new AIProviderError("rate_limited");},
    generateStructured:async()=>{throw Error("PRIVATE_ERROR");}})};
  const p=createConfiguredAIProvider(registry,{provider:"local",model:"model-a",retries:1},options({append:async e=>{events.push(e);}}));
  await assert.rejects(p.generateText({model:"model-a",prompt:"PRIVATE_PROMPT"}),/rate_limited/);
  assert.equal(calls,2);assert.equal(events.length,2);assert.equal(events[1].aiTrace?.errorCategory,"rate_limited");
  await assert.rejects(p.generateStructured({model:"model-a",prompt:"PRIVATE_PROMPT",jsonSchema:{}}),/unavailable/);
  assert.ok(!JSON.stringify(events).includes("PRIVATE_"));
  const before=createConfiguredAIProvider(registry,{provider:"local",model:"model-a"},options({append:async()=>{throw Error("sink");}}));
  await assert.rejects(before.generateText({model:"model-a",prompt:"p"}),e=>e instanceof AIProviderAuditError&&e.phase==="before_invocation");
  assert.equal(calls,2);
  let writes=0,executions=0;
  const after=createConfiguredAIProvider({local:()=>({...createFakeAIProvider("ok",{}),generateText:async()=>{executions++;return {model:"model-a",output:"ok"};}})},
    {provider:"local",model:"model-a",retries:2},options({append:async()=>{if(++writes===2)throw Error("sink");}}));
  await assert.rejects(after.generateText({model:"model-a",prompt:"p"}),e=>e instanceof AIProviderAuditError&&e.phase==="result_unconfirmed");
  assert.equal(executions,1);
});
test("#280 client create, grants CAS, revoke and current Agent denial share existing D1 records",async()=>{
  const f=fixture();try{
    const id="client-a";
    assert.equal(await f.lifecycle.change({kind:"create",clientId:id,grants:[grant]},ctx),"changed");
    const g=JSON.stringify([grant]);
    f.sqlite.prepare("INSERT INTO agent_identities VALUES(?,?,?,?)").run("local","agent-a","active",g);
    f.sqlite.prepare("INSERT INTO agent_connections VALUES(?,?,?,?,?,?,?,?)").run("local","conn-a","agent-a","instance-a",id,"user-a","active",1);
    const token=generateSessionToken(),hash=await hashSessionToken(token);
    f.sqlite.prepare("INSERT INTO agent_credentials VALUES(?,?,?,?,?,?)").run("local",hash,"conn-a",Date.now()+60000,"active",g);
    const request=new Request("http://localhost/api/local/agent-approvals/propose",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:JSON.stringify({scopeId:grant.scopeId,resourceId:"agent-approval-ref-a",expectedTargetVersion:1,paramsJson:'{"name":"changed"}',reason:"PRIVATE_REASON"})});
    const registry=new D1AgentRegistry(f.db,"local");
    const policy={now:()=>Date.now(),audit:{write:()=>{}},loadResourceAccess:async()=>({scopeId:grant.scopeId,allowed:true}),loadEgressGrants:async()=>[grant]};
    const run=()=>authorizeActorAction({scopeId:grant.scopeId,resourceId:"target-a"},action,registeredAgentDependencies(request,registry,f.db,policy),ctx);
    assert.equal((await run()).allowed,true);
    assert.equal(await f.lifecycle.change({kind:"replace_grants",clientId:id,expectedGrants:[grant],grants:[]},ctx),"changed");
    assert.equal((await run()).allowed,false);
    assert.equal(await f.lifecycle.change({kind:"replace_grants",clientId:id,expectedGrants:[grant],grants:[]},ctx),"conflict");
    assert.equal(await f.lifecycle.change({kind:"revoke",clientId:id,expectedGrants:[]},ctx),"changed");
    assert.equal((await registry.resolve(request))?.actor.clientStatus,"revoked");
    const response=await handleLocalAgentApprovalApi(request,{DB:f.db,RUNTIME_ENVIRONMENT:"local",WORKHUB_DEMO_MODE:"true"},ctx,DEFAULT_SESSION_POLICY,{write:()=>{}});
    assert.equal(response?.status,403,await response?.text());
    const records=(await f.store.search({limit:20})).items.map(x=>x.record);
    for(const name of ["agent_client.create","agent_client.replace_grants","agent_client.revoke"])
      assert.ok(records.some(x=>x.action===name&&x.outcome==="success"&&x.actorId==="admin-a"&&x.resourceId===id));
    assert.ok(records.some(x=>x.aiTrace?.clientId===id&&x.aiTrace.errorCategory==="identity_inactive"));
    const text=JSON.stringify(records);assert.ok(!text.includes(token));assert.ok(!text.includes(hash));assert.ok(!text.includes("PRIVATE_REASON"));
  }finally{f.sqlite.close();}
});
test("#280 lifecycle denies agents and nonadmins; audit failure rolls back registration and revoke",async()=>{
  const f=fixture();try{
    f.actor({type:"human",userId:"user-a",status:"active"});
    assert.equal(await f.lifecycle.change({kind:"create",clientId:"client-a",grants:[grant]},ctx),"denied");
    f.actor({type:"service",serviceId:"service-a",role:"system_admin",status:"active",credentialActive:true,expiresAt:99999,grants:[]});
    assert.equal(await f.lifecycle.change({kind:"create",clientId:"client-a",grants:[grant]},ctx),"denied");
    f.actor({type:"human",userId:"admin-a",status:"active"});
    f.sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON durable_audit_events BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    await assert.rejects(f.lifecycle.change({kind:"create",clientId:"client-a",grants:[grant]},ctx));
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_clients").get()?.n,0);
    f.sqlite.exec("DROP TRIGGER fail_audit");
    assert.equal(await f.lifecycle.change({kind:"create",clientId:"client-a",grants:[grant]},ctx),"changed");
    f.sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON durable_audit_events BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    await assert.rejects(f.lifecycle.change({kind:"revoke",clientId:"client-a",expectedGrants:[grant]},ctx));
    assert.equal(f.sqlite.prepare("SELECT status FROM agent_clients").get()?.status,"active");
  }finally{f.sqlite.close();}
});
test("#280 local approval API records unknown bearer denial without invented actor or credentials",async()=>{
  const f=fixture();try{
    const token=generateSessionToken();
    const r=await handleLocalAgentApprovalApi(new Request("http://localhost/api/local/agent-approvals/propose",
      {method:"POST",headers:{authorization:"Bearer "+token}}),{DB:f.db,RUNTIME_ENVIRONMENT:"local",WORKHUB_DEMO_MODE:"true"},ctx,DEFAULT_SESSION_POLICY,{write:()=>{}});
    assert.equal(r?.status,401);
    const record=(await f.store.search()).items[0].record;
    assert.equal(record.action,"agent.authenticate");assert.equal(record.actorIdentity,undefined);
    assert.ok(!JSON.stringify(record).includes(token));
  }finally{f.sqlite.close();}
});
