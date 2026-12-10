import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
import {Client,StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
const mcpBase="http://127.0.0.1:4174";
const quote=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const sql=(command:string)=>execFileSync(process.platform==="win32"?"npx.cmd":"npx",
  ["--no-install","wrangler","d1","execute","DB","--local","--persist-to",".wrangler/mcp-e2e-state","--command",command,"--json"],
  {cwd:process.cwd(),stdio:"pipe",timeout:45000}).toString();
function fixture(write=true,search=false,draft=false){
  const suffix=randomUUID(),resource="agent-approval-ref-"+suffix,agent="agent-"+suffix,client="client-"+suffix;
  const connection="connection-"+suffix,instance="instance-"+suffix,token=randomBytes(32).toString("base64url");
  const hash=createHash("sha256").update(token).digest("base64url");
  const grants=JSON.stringify([{scopeId:"workhub-company",toolId:"workhub.inquiry.classify",action:"workhub.inquiry:classify",mode:"read"},...(write?[{scopeId:"workhub-company",toolId:"example_resource.rename",action:"example_resource:write",mode:"write"}]:[]),...(search?[{scopeId:"workhub-company",toolId:"workhub.travel.search",action:"workhub.travel:search",mode:"read"}]:[]),...(draft?[{scopeId:"workhub-company",toolId:"workhub.travel.createDraft",action:"workhub.travel:createDraft",mode:"write"}]:[])]);
  const now=new Date().toISOString();
  sql("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES("+quote(resource)+",'before',"+quote(now)+","+quote(now)+");"+
    "INSERT INTO example_resource_scope_bindings VALUES("+quote(resource)+",'workhub-company',"+quote(now)+");"+
    "INSERT INTO agent_identities VALUES('local',"+quote(agent)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_clients VALUES('local',"+quote(client)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_connections VALUES('local',"+quote(connection)+","+quote(agent)+","+quote(instance)+","+quote(client)+",'workhub-demo-aoi','active',1);"+
    "INSERT INTO agent_credentials VALUES('local',"+quote(hash)+","+quote(connection)+","+(Date.now()+600000)+",'active',"+quote(grants)+");");
  return {resource,connection,token,agent,client};
}
const login=async(page:Page,id:"aoi"|"ren")=>{
  await page.goto(mcpBase+"/");
  await page.getByRole("textbox",{name:"ユーザーID",exact:true}).fill(id);
  await page.getByLabel("パスワード",{exact:true}).fill("Workhub-Demo-2026!");
  await page.getByRole("button",{name:"ログイン",exact:true}).click();
  await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  // Same-origin browser fetch sends the local Secure session cookie; Node APIRequestContext on HTTP may not.
  expect(await page.evaluate(async()=> (await fetch("/api/auth/me",{credentials:"same-origin"})).status)).toBe(200);
};
test("#273 real Workerd MCP classification, human approval and single approved effect",async({page})=>{
  test.setTimeout(180000);
  const f=fixture(),readOnly=fixture(false);
  const url=new URL("/api/local/mcp",mcpBase);
  const connect=async(token:string)=>{
    const client=new Client({name:"workhub-local-e2e",version:"1.0.0"});
    await client.connect(new StreamableHTTPClientTransport(url,{
      requestInit:{headers:{authorization:"Bearer "+token},redirect:"error"},
    }));
    return client;
  };
  let client:Client|undefined,reader:Client|undefined;
  try{
    client=await connect(f.token);reader=await connect(readOnly.token);
    const tools=(await client.listTools()).tools;
    expect(tools.map(t=>t.name).sort()).toEqual(["example_resource.rename.execute","example_resource.rename.propose","workhub.inquiry.classify"]);
    expect(tools.find(t=>t.name==="example_resource.rename.propose")?.annotations?.readOnlyHint).toBe(false);
    expect((await reader.listTools()).tools.map(t=>t.name)).toEqual(["workhub.inquiry.classify"]);
    const invoke=async(c:Client,name:string,args:Record<string,unknown>)=>await c.callTool({name,arguments:args}) as
      {isError?:boolean;structuredContent?:Record<string,unknown>};
    const proposal={scopeId:"workhub-company",resourceId:f.resource,expectedTargetVersion:1,name:"MCP approved",reason:"Local E2E MCP decision",idempotencyKey:randomUUID()};
    const classified=await invoke(client,"workhub.inquiry.classify",{scopeId:"workhub-company",resourceId:f.resource,text:"障害 エラー 停止 接続できない"});
    expect(classified.isError).not.toBe(true);expect(classified.structuredContent?.choice).toBe("incident");
    const deny=async(c:Client,name:string,args:Record<string,unknown>)=>{
      let denied=false;try{denied=(await invoke(c,name,args)).isError===true;}catch{denied=true;}
      expect(denied).toBe(true);
    };
    await deny(reader,"example_resource.rename.propose",proposal);
    const p=await invoke(client,"example_resource.rename.propose",proposal);
    expect(p.isError).not.toBe(true);expect(p.structuredContent?.state).toBe("pending");
    const id=String(p.structuredContent?.id),revision=Number(p.structuredContent?.revision);
    const replay=await invoke(client,"example_resource.rename.propose",proposal);
    expect(replay.isError).not.toBe(true);
    expect(replay.structuredContent).toEqual(p.structuredContent);
    await deny(client,"example_resource.rename.propose",{...proposal,name:"changed"});
    expect(JSON.parse(sql("SELECT count(*) AS n FROM agent_approval_proposals WHERE resource_id="+quote(f.resource)))[0].results).toEqual([{n:1}]);
    expect(id).not.toBe("undefined");expect(revision).toBeGreaterThan(0);
    await deny(client,"example_resource.rename.execute",{approvalId:id,expectedRevision:revision});
    await deny(client,"example_resource.approval",{approvalId:id,expectedRevision:revision,decision:"approve"});
    expect(JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)))[0].results).toEqual([{name:"before",version:1}]);
    await login(page,"ren");
    const panel=page.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:"MCP approved"});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    const result=await invoke(client,"example_resource.rename.execute",{approvalId:id,expectedRevision:revision+1});
    expect(result.isError).not.toBe(true);expect(result.structuredContent?.state).toBe("executed");
    await deny(client,"example_resource.rename.execute",{approvalId:id,expectedRevision:revision+1});
    const evidence=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(f.resource)+";"+
      "SELECT action,outcome,record_json FROM durable_audit_events WHERE resource_id="+quote(id)+";"));
    const rows=evidence.flatMap((r:{results?:unknown[]})=>r.results??[]);
    expect(rows).toContainEqual({name:"MCP approved",version:2});expect(rows).toContainEqual({n:1});
    for(const action of ["agent_approval.propose","agent_approval.approve","agent_approval.execute"])
      expect(rows.some((r:{action?:string;outcome?:string})=>r.action===action&&r.outcome==="success")).toBeTruthy();
    expect(JSON.stringify(rows)).not.toContain(f.token);
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
    await deny(client,"example_resource.rename.propose",proposal);
  }finally{
    await client?.close();await reader?.close();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(f.connection)+","+quote(readOnly.connection)+")");
  }
});

test("#273 #305 real Workerd MCP travel search reuses human ACL and never returns hidden or stale records",async({page})=>{
  test.setTimeout(180000);
  const f=fixture(false,true),noGrant=fixture(false);
  const marker="MCPSEARCH-"+randomUUID();
  const createDraft=async(purpose:string)=>page.evaluate(async value=>{
    const proof=await fetch("/api/auth/csrf",{credentials:"same-origin"});
    const {csrfToken}=await proof.json();
    const r=await fetch("/api/workhub/travel-requests",{method:"POST",credentials:"same-origin",
      headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({
        destinationOfficeItemId:"workhub-office-nagoya",startDate:"2026-12-10",endDate:"2026-12-11",purpose:value})});
    return {status:r.status,body:await r.json()};
  },purpose);
  const connect=async(token:string)=>{
    const client=new Client({name:"workhub-search-e2e",version:"1.0.0"});
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/local/mcp",mcpBase),
      {requestInit:{headers:{authorization:"Bearer "+token},redirect:"error"}}));
    return client;
  };
  let client:Client|undefined,reader:Client|undefined;
  try{
    await login(page,"ren");
    const hidden=await createDraft(marker+" confidential manager");
    expect(hidden.status).toBe(201);
    await page.context().clearCookies();await login(page,"aoi");
    const own=await createDraft(marker+" own");
    expect(own.status).toBe(201);
    const ownId=String(own.body.request.id),hiddenId=String(hidden.body.request.id);
    const web=await page.evaluate(async q=>{
      const r=await fetch("/api/workhub/search?category=requests&q="+encodeURIComponent(q),{credentials:"same-origin"});
      return {status:r.status,body:await r.json()};
    },marker);
    expect(web.status).toBe(200);expect(web.body.results.map((r:{resourceId:string})=>r.resourceId)).toEqual([ownId]);
    client=await connect(f.token);reader=await connect(noGrant.token);
    expect((await client.listTools()).tools.map(t=>t.name)).toContain("workhub.travel.search");
    expect((await reader.listTools()).tools.map(t=>t.name)).not.toContain("workhub.travel.search");
    const call=async(c:Client,args:Record<string,unknown>={text:marker})=>
      await c.callTool({name:"workhub.travel.search",arguments:args}) as
        {isError?:boolean;structuredContent?:{results?:unknown[];coverage?:string}};
    const deny=async(c:Client,args:Record<string,unknown>={text:marker})=>{
      let denied=false;try{denied=(await call(c,args)).isError===true;}catch{denied=true;}
      expect(denied).toBe(true);
    };
    const before=await call(client);
    expect(before.isError).not.toBe(true);
    expect(before.structuredContent).toEqual({results:web.body.results,coverage:"bounded_first_page"});
    expect(JSON.stringify(before)).not.toContain(hiddenId);
    expect(JSON.stringify(before)).not.toContain("confidential manager");
    await deny(reader);
    await deny(client,{text:marker,scopeId:"foreign"});
    const none=await call(client,{text:marker+" confidential manager"});
    expect(none.isError).not.toBe(true);expect(none.structuredContent?.results).toEqual([]);
    // The old index still contains the formerly visible record. Current ownership wins.
    sql("UPDATE reference_travel_requests SET requester_id='workhub-demo-ren' WHERE id="+quote(ownId));
    const stale=await call(client);
    expect(stale.isError).not.toBe(true);expect(stale.structuredContent?.results).toEqual([]);
    sql("UPDATE reference_travel_requests SET requester_id='workhub-demo-aoi' WHERE id="+quote(ownId));
    sql("UPDATE operation_modes SET ai_global_enabled=0 WHERE environment='local'");
    await deny(client);
    sql("UPDATE operation_modes SET ai_global_enabled=1 WHERE environment='local'");
    sql("UPDATE agent_clients SET grants_json='[]' WHERE environment='local' AND id="+quote(f.client));
    await deny(client);
    const evidence=JSON.parse(sql("SELECT record_json FROM durable_audit_events WHERE actor_id="+quote(f.agent)+";"+
      "SELECT record_json FROM usage_ledger WHERE json_extract(record_json,'$.action')='workhub.travel.search';"+
      "SELECT id,version,status FROM reference_travel_requests WHERE id IN ("+quote(ownId)+","+quote(hiddenId)+");"));
    const rows=evidence.flatMap((r:{results?:unknown[]})=>r.results??[]);
    expect(rows).toContainEqual({id:ownId,version:1,status:"draft"});
    expect(rows).toContainEqual({id:hiddenId,version:1,status:"draft"});
    expect(JSON.stringify(rows)).toContain("workhub.travel.search");
    expect(JSON.stringify(rows)).not.toContain(marker);expect(JSON.stringify(rows)).not.toContain(f.token);
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
    await deny(client);
  }finally{
    await client?.close();await reader?.close();
    sql("UPDATE operation_modes SET ai_global_enabled=1 WHERE environment='local';"+
      "UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(f.connection)+","+quote(noGrant.connection)+")");
  }
});


test("#273 real Workerd MCP draft-first, same-key replay and human-only submit",async({page})=>{
  test.setTimeout(180000);
  const f=fixture(false,false,true),reader=fixture(false,true);
  const connect=async(token:string)=>{
    const client=new Client({name:"workhub-draft-e2e",version:"1.0.0"});
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/local/mcp",mcpBase),
      {requestInit:{headers:{authorization:"Bearer "+token},redirect:"error"}}));
    return client;
  };
  let client:Client|undefined,other:Client|undefined;
  try{
    client=await connect(f.token);other=await connect(reader.token);
    const name="workhub.travel.createDraft",purpose="MCP draft "+randomUUID();
    const input={destinationOfficeItemId:"workhub-office-nagoya",startDate:"2026-12-10",
      endDate:"2026-12-11",purpose,idempotencyKey:randomUUID()};
    expect((await client.listTools()).tools.map(t=>t.name)).toContain(name);
    expect((await other.listTools()).tools.map(t=>t.name)).not.toContain(name);
    const call=async(c:Client,args:Record<string,unknown>=input,tool=name)=>
      await c.callTool({name:tool,arguments:args}) as {isError?:boolean;structuredContent?:Record<string,unknown>};
    const deny=async(c:Client,args:Record<string,unknown>=input,tool=name)=>{
      let denied=false;try{denied=(await call(c,args,tool)).isError===true;}catch{denied=true;}
      expect(denied).toBe(true);
    };
    await deny(other);
    await deny(client,{...input,principalId:"workhub-demo-ren"});
    const first=await call(client);
    expect(first.isError,JSON.stringify(first)).not.toBe(true);
    const id=String(first.structuredContent?.id);
    expect(first.structuredContent).toEqual({id,state:"draft",version:1,humanReviewRequired:true});
    expect((await call(client)).structuredContent).toEqual(first.structuredContent);
    await deny(client,{...input,purpose:"changed"});
    await deny(client,{id,expectedVersion:1},"workhub.travel.submit");
    const evidence=JSON.parse(sql("SELECT requester_id,status,version,workflow_instance_id FROM reference_travel_requests WHERE id="+quote(id)+";"+
      "SELECT count(*) AS n FROM reference_travel_requests WHERE purpose="+quote(purpose)+";"+
      "SELECT count(*) AS n FROM workflow_instances WHERE resource_id="+quote(id)));
    expect(evidence[0].results).toEqual([{requester_id:"workhub-demo-aoi",status:"draft",version:1,workflow_instance_id:null}]);
    expect(evidence[1].results).toEqual([{n:1}]);expect(evidence[2].results).toEqual([{n:0}]);
    sql("UPDATE operation_modes SET ai_global_enabled=0 WHERE environment='local'");
    await deny(client,{...input,idempotencyKey:randomUUID()});
    sql("UPDATE operation_modes SET ai_global_enabled=1 WHERE environment='local'");
    await login(page,"ren");
    expect(await page.evaluate(async id=>(await fetch("/api/workhub/travel-requests/"+id,{credentials:"same-origin"})).status,id)).toBe(404);
    await page.context().clearCookies();await login(page,"aoi");
    const review=await page.evaluate(async id=>{
      const r=await fetch("/api/workhub/travel-requests/"+id,{credentials:"same-origin"});
      return {status:r.status,body:await r.json()};
    },id);
    expect(review.status).toBe(200);expect(review.body.request.purpose).toBe(purpose);
    const submit=await page.evaluate(async id=>{
      const proof=await fetch("/api/auth/csrf",{credentials:"same-origin"});const {csrfToken}=await proof.json();
      const r=await fetch("/api/workhub/travel-requests/"+id+"/submit",{method:"POST",credentials:"same-origin",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({expectedVersion:1})});
      return {status:r.status,body:await r.json()};
    },id);
    expect(submit.status).toBe(200);expect(submit.body.request.status).toBe("submitted");
    await deny(client);
    const audit=JSON.parse(sql("SELECT record_json FROM durable_audit_events WHERE resource_id="+quote(id)+" AND action='workhub.travel.createDraft'"))[0].results;
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).not.toContain(purpose);expect(JSON.stringify(audit)).not.toContain(input.idempotencyKey);
    const calls=JSON.parse(sql("SELECT record_json FROM durable_audit_events WHERE actor_id="+quote(f.agent)+
      " AND action='mcp.tool.call' AND resource_id='workhub.travel.createDraft'"))[0].results.map((r:{record_json:string})=>JSON.parse(r.record_json));
    expect(calls.filter((r:{outcome:string})=>r.outcome==="success")).toHaveLength(2);
    expect(calls.some((r:{aiTrace?:{errorCategory?:string}})=>r.aiTrace?.errorCategory==="conflict")).toBe(true);
    expect(calls.every((r:{aiTrace?:{stage?:string;clientId?:string;delegatedUserId?:string}})=>
      r.aiTrace?.stage==="tool_call"&&r.aiTrace.clientId===f.client&&r.aiTrace.delegatedUserId==="workhub-demo-aoi")).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(purpose);expect(JSON.stringify(calls)).not.toContain(input.idempotencyKey);
    const correlations=JSON.parse(sql("SELECT count(*) AS n FROM durable_audit_events c WHERE c.actor_id="+quote(f.agent)+
      " AND c.action='mcp.tool.call' AND c.outcome='success' AND EXISTS(SELECT 1 FROM durable_audit_events a WHERE a.request_id=c.request_id AND a.action='workhub.travel.createDraft' AND a.resource_id="+quote(id)+")"))[0].results;
    expect(correlations).toEqual([{n:2}]);
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
    await deny(client,{...input,idempotencyKey:randomUUID()});
  }finally{
    await client?.close();await other?.close();
    sql("UPDATE operation_modes SET ai_global_enabled=1 WHERE environment='local';"+
      "UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(f.connection)+","+quote(reader.connection)+")");
  }
});
