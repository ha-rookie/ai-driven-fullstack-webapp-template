import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import {generateSessionToken,hashSessionToken} from "../src/worker/auth";
import {createLocalMcpToolCatalog,type LocalMcpEnv} from "../src/worker/authorization/mcp-tool-catalog";
import {handleLocalDecisionTriageApi,triageAction,triageScopeId} from "../src/worker/decision-triage-api";
import type {AuditEvent} from "../src/worker/audit/types";
import {handleLocalMcpHttp} from "../src/worker/mcp-http";
import {createRequestContext} from "../src/worker/audit/request-context";

const path="/api/local/mcp",url="http://localhost"+path;
const context={requestId:"mcp-request-1",method:"POST",path};
const input={scopeId:triageScopeId,resourceId:"agent-approval-ref-mcp-fixture",
  text:"障害 エラー 停止 接続できない fixture-private-input"};
type Statement={first:()=>Promise<unknown>;run:()=>Promise<unknown>;all:()=>Promise<unknown>;
  sync:()=>{success:boolean;meta:{changes:number}}};
async function fixture(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;");
  for(const name of ["0001_core","0002_auth_foundation","0003_authorization_foundation","0004_runtime_integrity",
    "0005_protected_boundary","0008_user_lifecycle","0010_auditable_entity_fields","0011_soft_delete",
    "0015_operation_modes","0016_durable_audit_storage","0042_agent_identity","0045_ai_operation_control",
    "0046_agent_quota","0047_agent_quota_reconciliation","0048_usage_ledger"])
    sqlite.exec(readFileSync("migrations/"+name+".sql","utf8"));
  const at=new Date().toISOString();
  sqlite.prepare("INSERT INTO users(id,display_name,created_at,updated_at) VALUES('user-a','Fixture',?,?)").run(at,at);
  sqlite.prepare("INSERT INTO resource_scopes(id,name,created_at,updated_at) VALUES(?,'Fixture',?,?)").run(triageScopeId,at,at);
  sqlite.prepare("INSERT INTO scope_memberships VALUES(?,'user-a','employee',?,?)").run(triageScopeId,at,at);
  sqlite.prepare("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES(?,'Fixture',?,?)").run(input.resourceId,at,at);
  sqlite.prepare("INSERT INTO example_resource_scope_bindings VALUES(?,?,?)").run(input.resourceId,triageScopeId,at);
  sqlite.prepare("INSERT INTO operation_modes(environment,mode,version,updated_at,updated_by,reason) VALUES('local','normal',1,?,'user-a','fixture')").run(at);
  const grants=JSON.stringify([{scopeId:triageScopeId,toolId:triageAction.toolId,action:triageAction.action,mode:"read"}]);
  sqlite.prepare("INSERT INTO agent_identities VALUES('local','agent-a','active',?)").run(grants);
  sqlite.prepare("INSERT INTO agent_clients VALUES('local','client-a','active',?)").run(grants);
  sqlite.exec("INSERT INTO agent_connections VALUES('local','connection-a','agent-a','instance-a','client-a','user-a','active',1)");
  const token=generateSessionToken();
  sqlite.prepare("INSERT INTO agent_credentials VALUES('local',?,'connection-a',?,'active',?)")
    .run(await hashSessionToken(token),Date.now()+600000,grants);
  const DB={prepare(sql:string){
    const s=sqlite.prepare(sql);
    return {bind(...args:SQLInputValue[]):Statement{
      const sync=()=>({success:true,meta:{changes:Number(s.run(...args).changes)}});
      return {sync,run:async()=>sync(),first:async()=>s.get(...args)??null,
        all:async()=>({success:true,results:s.all(...args)})};
    }};
  },batch:async(statements:Statement[])=>{
    sqlite.exec("BEGIN");try{const r=statements.map(s=>s.sync());sqlite.exec("COMMIT");return r;}
    catch(e){sqlite.exec("ROLLBACK");throw e;}
  }} as unknown as D1Database;
  const env:LocalMcpEnv={DB,RUNTIME_ENVIRONMENT:"local",WORKHUB_MCP_ENABLED:"true"};
  const events:AuditEvent[]=[],audit={write:(e:AuditEvent)=>{events.push(e);}};
  const request=(address=url,headers:Record<string,string>={})=>new Request(address,
    {method:"POST",headers:{authorization:"Bearer "+token,...headers}});
  const make=()=>createLocalMcpToolCatalog(request(),env,context,audit);
  return {sqlite,env,events,audit,request,make,token,grants};
}

test("#273 catalog requires opt-in Local origin and never accesses D1 for disabled or mixed credentials",async()=>{
  const DB={prepare(){throw Error("unexpected D1 access");}} as unknown as D1Database;
  const env:LocalMcpEnv={DB,RUNTIME_ENVIRONMENT:"local",WORKHUB_MCP_ENABLED:"true"};
  const audit={write:()=>{}};
  const create=(r:Request,e:LocalMcpEnv=env)=>createLocalMcpToolCatalog(r,e,context,audit);
  const post=(address=url,headers:Record<string,string>={})=>new Request(address,{method:"POST",headers});
  for(const e of [{...env,WORKHUB_MCP_ENABLED:undefined},{...env,RUNTIME_ENVIRONMENT:"preview"},{...env,WORKHUB_DEMO_MODE:"false"}])
    assert.deepEqual(await create(post(),e).list(),{kind:"error",code:"disabled"});
  assert.deepEqual(await create(post("https://example.invalid"+path)).list(),{kind:"error",code:"disabled"});
  assert.deepEqual(await create(post(url+"?scope=other")).list(),{kind:"error",code:"invalid_input"});
  assert.deepEqual(await create(post(url,{origin:"https://example.invalid"})).list(),{kind:"error",code:"forbidden"});
  assert.deepEqual(await create(post(url,{cookie:"fixture"})).call(triageAction.toolId,input),{kind:"error",code:"forbidden"});
});

test("#273 catalog is current grant/role scoped, immutable between reads, and does not expose denied tools",async()=>{
  const f=await fixture();try{
    const catalog=f.make(),first=await catalog.list();
    assert.equal(first.kind,"ok");if(first.kind!=="ok")throw Error("unexpected denial");
    assert.equal(first.tools.length,1);assert.equal(first.tools[0].name,triageAction.toolId);
    assert.equal(first.tools[0].version,1);first.tools[0].inputSchema.required.push("untrusted");
    const next=await catalog.list();assert.equal(next.kind,"ok");
    if(next.kind==="ok")assert.equal(next.tools[0].inputSchema.required.includes("untrusted"),false);
    for(const table of ["agent_credentials","agent_clients","agent_identities"]){
      f.sqlite.prepare("UPDATE "+table+" SET grants_json='[]'").run();
      assert.deepEqual(await catalog.list(),{kind:"ok",tools:[]});
      assert.deepEqual(await catalog.call(triageAction.toolId,input),{kind:"error",code:"forbidden"});
      f.sqlite.prepare("UPDATE "+table+" SET grants_json=?").run(f.grants);
    }
    f.sqlite.exec("UPDATE scope_memberships SET role='viewer'");
    assert.deepEqual(await catalog.list(),{kind:"ok",tools:[]});
    f.sqlite.exec("UPDATE scope_memberships SET role='employee'");
    assert.deepEqual(await catalog.call("not-registered",input),{kind:"error",code:"forbidden"});
    f.sqlite.exec("UPDATE agent_connections SET consent_active=0");
    assert.deepEqual(await catalog.list(),{kind:"error",code:"unauthorized"});
    assert.deepEqual(await catalog.call(triageAction.toolId,input),{kind:"error",code:"unauthorized"});
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM usage_ledger").get()?.n,0);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_quota_reservations").get()?.n,0);
    const outcomes=f.sqlite.prepare("SELECT record_json FROM durable_audit_events WHERE action='mcp.tool.call'").all().map(r=>JSON.parse(String(r.record_json)));
    assert.equal(outcomes.length,5);
    assert.ok(outcomes.every(r=>r.outcome==="failure"&&r.resourceId==="mcp.tool.call"));
    assert.ok(!JSON.stringify(outcomes).includes("not-registered"));
    assert.ok(!JSON.stringify(f.events).includes(f.token));
  }finally{f.sqlite.close();}
});

test("#273 actual shared triage call uses existing resource guard, stop, quota, audit and usage; disabled MCP leaves REST usable",async()=>{
  const f=await fixture();try{
    const catalog=f.make();
    assert.deepEqual(await catalog.call(triageAction.toolId,{...input,scopeId:"foreign"}),{kind:"error",code:"invalid_input"});
    assert.deepEqual(await catalog.call(triageAction.toolId,{...input,resourceId:"agent-approval-ref-missing"}),{kind:"error",code:"forbidden"});
    const result=await catalog.call(triageAction.toolId,input);
    assert.equal(result.kind,"ok");if(result.kind!=="ok")throw Error("classification denied");
    assert.equal((result.result as {choice:string}).choice,"incident");
    const usage=f.sqlite.prepare("SELECT record_json FROM usage_ledger").all().map(r=>JSON.parse(String(r.record_json)));
    assert.deepEqual(usage.map(r=>r.unit).sort(),["request","tool_invocation"]);
    assert.ok(usage.every(r=>r.tokens===undefined));
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_quota_reservations WHERE released=1").get()?.n,1);
    const audit=f.sqlite.prepare("SELECT record_json FROM durable_audit_events").all();
    assert.ok(audit.some(r=>String(r.record_json).includes("ai.classification.finish")));
    const outcomes=audit.map(r=>JSON.parse(String(r.record_json))).filter(r=>r.action==="mcp.tool.call");
    assert.deepEqual(outcomes.map(r=>r.outcome),["failure","failure","success"]);
    assert.ok(outcomes.every(r=>r.aiTrace?.stage==="tool_call"&&r.aiTrace.clientId==="client-a"&&r.requestId===context.requestId));
    assert.deepEqual(outcomes.map(r=>r.aiTrace.errorCategory),["invalid_input","forbidden",undefined]);
    assert.ok(!JSON.stringify([usage,audit]).includes(input.text));
    f.sqlite.exec("UPDATE operation_modes SET ai_triage_enabled=0");
    assert.deepEqual(await catalog.call(triageAction.toolId,input),{kind:"error",code:"forbidden"});
    f.sqlite.exec("UPDATE operation_modes SET ai_triage_enabled=1");
    const disabled={...f.env,WORKHUB_MCP_ENABLED:"false"};
    const r=new Request("http://localhost/api/local/decision-triage",{method:"POST",headers:{
      authorization:"Bearer "+f.token,"content-type":"application/json"},body:JSON.stringify(input)});
    assert.equal((await handleLocalDecisionTriageApi(r,disabled,{...context,path:"/api/local/decision-triage"},f.audit))?.status,200);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM usage_ledger").get()?.n,4);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
  }finally{f.sqlite.close();}
});

test("#273 official SDK client negotiates and invokes actual Local MCP HTTP transport with fresh grants",async()=>{
  const f=await fixture();
  const {Client,StreamableHTTPClientTransport}=await import("@modelcontextprotocol/client");
  const client=new Client({name:"local-fixture",version:"1.0.0"});
  let seq=0;
  const transport=new StreamableHTTPClientTransport(new URL(url),{
    requestInit:{headers:{authorization:"Bearer "+f.token}},
    fetch:async(address,init)=>{
      const incoming=new Request(address,init);
      const headers=new Headers(incoming.headers);headers.set("host",new URL(incoming.url).host);
      const request=new Request(incoming,{headers});
      const result=await handleLocalMcpHttp(request,f.env,createRequestContext(request,()=>"sdk-fixture-"+(++seq)),f.audit);
      if(!result)throw Error("route missing");
      return result;
    },
  });
  try{
    await client.connect(transport);
    const tools=await client.listTools();
    assert.deepEqual(tools.tools.map(t=>t.name),[triageAction.toolId]);
    assert.equal(tools.tools[0].annotations?.readOnlyHint,true);
    const result=await client.callTool({name:triageAction.toolId,arguments:input}) as {
      isError?:boolean;structuredContent?:{choice?:string}};
    assert.notEqual(result.isError,true);
    assert.equal(result.structuredContent?.choice,"incident");
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM usage_ledger").get()?.n,2);
    assert.equal(f.sqlite.prepare("SELECT version FROM example_resources").get()?.version,1);
    f.sqlite.exec("UPDATE agent_clients SET grants_json='[]'");
    assert.deepEqual((await client.listTools()).tools,[]);
    await assert.rejects(async()=>{
      const r=await client.callTool({name:triageAction.toolId,arguments:input}) as {isError?:boolean};
      if(r.isError)throw Error("tool denied");
    });
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM usage_ledger").get()?.n,2);
  }finally{await client.close();f.sqlite.close();}
});

test("#273 HTTP mount denies disabled and unsafe requests without accessing D1",async()=>{
  const DB={prepare(){throw Error("unexpected D1 access");}} as unknown as D1Database;
  const env:LocalMcpEnv={DB,RUNTIME_ENVIRONMENT:"local",WORKHUB_MCP_ENABLED:"true"};
  const post=(headers:Record<string,string>={})=>new Request(url,{method:"POST",headers:{host:"localhost",...headers}});
  const run=(r:Request,e:LocalMcpEnv=env)=>handleLocalMcpHttp(r,e,context,{write:()=>{}});
  assert.equal((await run(post(),{...env,WORKHUB_MCP_ENABLED:undefined}))?.status,404);
  assert.equal((await run(post(),{...env,RUNTIME_ENVIRONMENT:"production"}))?.status,404);
  assert.equal((await run(post({host:"example.invalid"})))?.status,403);
  assert.equal((await run(post({cookie:"fixture"})))?.status,403);
  assert.equal((await run(post({origin:"https://example.invalid"})))?.status,403);
  assert.equal((await run(new Request(url)))?.status,405);
  assert.equal(await run(new Request("http://localhost/api/health")),null);
});
