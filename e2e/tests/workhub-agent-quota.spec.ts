import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
const endpoint="/api/local/decision-triage";
const quote=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const sql=(command:string)=>execFileSync(process.platform==="win32"?"npx.cmd":"npx",
  ["--no-install","wrangler","d1","execute","DB","--local","--command",command,"--json"],
  {cwd:process.cwd(),stdio:"pipe",timeout:45000}).toString();
function fixture(readGrant=true){
  const suffix=randomUUID(),resource="agent-approval-ref-"+suffix,agent="agent-"+suffix,client="client-"+suffix;
  const connection="connection-"+suffix,instance="instance-"+suffix,token=randomBytes(32).toString("base64url");
  const hash=createHash("sha256").update(token).digest("base64url");
  const grants=JSON.stringify([{scopeId:"workhub-company",toolId:readGrant?"workhub.inquiry.classify":"example_resource.rename",action:readGrant?"workhub.inquiry:classify":"example_resource:write",mode:readGrant?"read":"write"}]);
  const now=new Date().toISOString();
  sql("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES("+quote(resource)+",'before',"+quote(now)+","+quote(now)+");"+
    "INSERT INTO example_resource_scope_bindings VALUES("+quote(resource)+",'workhub-company',"+quote(now)+");"+
    "INSERT INTO agent_identities VALUES('local',"+quote(agent)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_clients VALUES('local',"+quote(client)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_connections VALUES('local',"+quote(connection)+","+quote(agent)+","+quote(instance)+","+quote(client)+",'workhub-demo-aoi','active',1);"+
    "INSERT INTO agent_credentials VALUES('local',"+quote(hash)+","+quote(connection)+","+(Date.now()+600000)+",'active',"+quote(grants)+");");
  return {resource,connection,token,agent,client};
}
const login=async(page:Page,id:"aoi"|"ren"|"kai")=>{
  await page.goto("/");
  await page.getByRole("textbox",{name:"ユーザーID",exact:true}).fill(id);
  await page.getByLabel("パスワード",{exact:true}).fill("Workhub-Demo-2026!");
  await page.getByRole("button",{name:"ログイン",exact:true}).click();
  await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  // Same-origin browser fetch sends the local Secure session cookie; Node APIRequestContext on HTTP may not.
  expect(await page.evaluate(async()=> (await fetch("/api/auth/me",{credentials:"same-origin"})).status)).toBe(200);
};

test("#393 actual Workerd durable rolling quota, audited 429 and ordinary business continuity",async({page,playwright,baseURL})=>{
  test.setTimeout(180000);
  const a=fixture(),b=fixture(),writer=fixture(false);
  const api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+a.token}});
  const other=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+b.token}});
  const write=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+writer.token}});
  const text="障害 エラー 停止 接続できない private-fixture-"+randomUUID();
  const classify=()=>api.post(endpoint,{data:{scopeId:"workhub-company",resourceId:a.resource,text}});
  try{
    for(let i=0;i<8;i++){const response=await classify();expect(response.status()).toBe(200);expect((await response.json()).route).toBe("auto");}
    const denied=await classify();expect(denied.status()).toBe(429);
    expect(Number(denied.headers()["retry-after"])).toBeGreaterThan(0);
    expect(denied.headers()["cache-control"]).toBe("no-store");
    const otherResponse=await other.post(endpoint,{data:{scopeId:"workhub-company",resourceId:b.resource,text:"確認したい"}});
    expect(otherResponse.status()).toBe(200);
    const task=await write.post("/api/local/agent-tasks",{data:{scopeId:"workhub-company",resourceId:writer.resource,submissionKey:"quota-fixture"}});
    expect(task.status()).toBe(200);
    const key=createHash("sha256").update(JSON.stringify(["ai-quota-v1","read","agent",a.agent])).digest("hex");
    const rows=JSON.parse(sql("SELECT count(*) AS n,sum(released) AS settled FROM agent_quota_reservations r WHERE environment='local' AND EXISTS(SELECT 1 FROM json_each(r.bucket_keys) WHERE value="+quote(key)+");"+
      "SELECT action,record_json FROM durable_audit_events WHERE actor_id="+quote(a.agent)+" AND action='rate_limit_guard.agent.quota';"))
      .flatMap((r:{results?:unknown[]})=>r.results??[]);
    expect(rows).toContainEqual({n:8,settled:8});
    const receipts=rows.filter((r:{record_json?:string})=>r.record_json);
    expect(receipts).toHaveLength(1);
    const record=JSON.parse(receipts[0].record_json);
    expect(record.reason).toBe("rate_limited");expect(record.aiTrace.errorCategory).toBe("rate_limited");
    expect(record.aiTrace.delegatedUserId).toBe("workhub-demo-aoi");expect(record.aiTrace.toolId).toBe("workhub.inquiry.classify");
    expect(JSON.stringify(receipts)).not.toContain(text);expect(JSON.stringify(receipts)).not.toContain(key);
    sql("CREATE TRIGGER quota_fixture_audit_failure BEFORE INSERT ON durable_audit_events WHEN NEW.action='rate_limit_guard.agent.quota' AND NEW.actor_id="+quote(a.agent)+" BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    try{expect((await classify()).status()).toBe(503);}
    finally{sql("DROP TRIGGER IF EXISTS quota_fixture_audit_failure");}
    await login(page,"aoi");
    expect(await page.evaluate(async()=> (await fetch("/api/workhub/expenses",{credentials:"same-origin"})).status)).toBe(200);
    await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  }finally{
    sql("DROP TRIGGER IF EXISTS quota_fixture_audit_failure");
    await api.dispose();await other.dispose();await write.dispose();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+
      [a.connection,b.connection,writer.connection].map(quote).join(",")+")");
  }
});

test("#393 actual Workerd recover a proven completed task lease without replay",async({page,browser,playwright,baseURL})=>{
  test.setTimeout(240000);
  const f=fixture(false),api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+f.token}});
  const human=await browser.newContext({baseURL}),approver=await human.newPage();
  const taskPath="/api/local/agent-tasks",approval="/api/local/agent-approvals",manage="/api/admin/ai-control";
  const target={scopeId:"workhub-company",resourceId:f.resource};
  type Held={leaseId:string;expiresAtMs:number;executionId:string|null;recoverable:boolean};
  const list=async(p:Page)=>p.evaluate(async(path)=>{
    const r=await fetch(path+"?quota=unresolved",{credentials:"same-origin"});
    return {status:r.status,body:await r.json()};
  },manage);
  const reconcile=async(p:Page,held:Held,csrf=true)=>p.evaluate(async({path,held,csrf})=>{
    const headers:Record<string,string>={"content-type":"application/json"};
    if(csrf){const r=await fetch("/api/auth/csrf",{credentials:"same-origin"});
      headers["x-csrf-token"]=(await r.json() as {csrfToken:string}).csrfToken;}
    const r=await fetch(path,{method:"PATCH",credentials:"same-origin",headers,body:JSON.stringify({
      key:"quota_reconcile",leaseId:held.leaseId,expectedExpiresAtMs:held.expiresAtMs,
      targetEnvironment:"local",reason:"synthetic terminal job recovery"})});
    return r.status;
  },{path:manage,held,csrf});
  try{
    const t=await api.post(taskPath,{data:{...target,submissionKey:"reconcile-fixture"}});
    expect(t.status()).toBe(200);const task=await t.json() as {taskId:string;revision:number};
    const p=await api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
      paramsJson:'{"name":"reconciled-once"}',reason:"synthetic reconciliation fixture"}});
    expect(p.status()).toBe(200);const proposal=await p.json() as {id:string};
    const bind=await api.post(taskPath+"/"+task.taskId+"/bind",{data:{expectedRevision:task.revision,approvalId:proposal.id}});
    expect(bind.status()).toBe(200);const linked=await bind.json() as {revision:number};
    await login(approver,"ren");
    const panel=approver.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:'"reconciled-once"'});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    sql("CREATE TRIGGER quota_fixture_release_failure BEFORE UPDATE OF released ON agent_quota_reservations WHEN NEW.released=1 AND OLD.execution_id="+quote(task.taskId)+" BEGIN SELECT RAISE(ABORT,'fixture release failure'); END;");
    try{
      const executed=await api.post(taskPath+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}});
      expect(executed.status()).toBe(503);
    }finally{sql("DROP TRIGGER IF EXISTS quota_fixture_release_failure");}
    const completed=await api.get(taskPath+"/"+task.taskId);
    expect(completed.status()).toBe(200);expect((await completed.json()).status).toBe("completed");
    sql("UPDATE agent_quota_reservations SET lease_expires_at_ms="+(Date.now()-1000)+" WHERE execution_id="+quote(task.taskId)+" AND released=0;");
    await login(page,"kai");
    const unresolved=await list(page);expect(unresolved.status).toBe(200);
    const held=(unresolved.body.items as Held[]).find(x=>x.executionId===task.taskId);
    expect(held?.recoverable).toBe(true);if(!held)throw Error("missing held lease");
    expect(JSON.stringify(held)).not.toContain("ownerKey");
    expect((await list(approver)).status).toBe(403);
    expect(await reconcile(page,held,false)).toBe(403);
    expect(await reconcile(page,{...held,expiresAtMs:held.expiresAtMs-1})).toBe(503);
    sql("CREATE TRIGGER quota_fixture_reconcile_audit BEFORE INSERT ON durable_audit_events WHEN NEW.action='ai_control.quota_reconcile' AND NEW.resource_id="+quote(held.leaseId)+" BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    try{
      expect(await reconcile(page,held)).toBe(503);
      expect((await list(page)).body.items).toContainEqual(held);
    }finally{sql("DROP TRIGGER IF EXISTS quota_fixture_reconcile_audit");}
    expect(await reconcile(page,held)).toBe(200);
    expect((await list(page)).body.items).not.toContainEqual(held);
    expect(await reconcile(page,held)).toBe(503);
    expect((await api.post(taskPath+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(409);
    const rows=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT action,actor_id,record_json FROM durable_audit_events WHERE action='ai_control.quota_reconcile' AND resource_id="+quote(held.leaseId)+";"))
      .flatMap((x:{results?:unknown[]})=>x.results??[]);
    expect(rows).toContainEqual({name:"reconciled-once",version:2});
    const receipts=rows.filter((x:{record_json?:string})=>x.record_json);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].actor_id).toBe("workhub-demo-kai");
    expect(JSON.parse(receipts[0].record_json).reason).toBe("synthetic terminal job recovery");
  }finally{
    sql("DROP TRIGGER IF EXISTS quota_fixture_release_failure;DROP TRIGGER IF EXISTS quota_fixture_reconcile_audit;");
    await api.dispose();await human.close();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
  }
});

test("#394 actual Workerd records requests and invocations, repairs committed business usage without replay",async({page,browser,playwright,baseURL})=>{
  test.setTimeout(240000);
  const read=fixture(),write=fixture(false);
  const reader=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+read.token}});
  const api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+write.token}});
  const human=await browser.newContext({baseURL}),approver=await human.newPage();
  const tasks="/api/local/agent-tasks",approval="/api/local/agent-approvals",manage="/api/admin/ai-control";
  const target={scopeId:"workhub-company",resourceId:write.resource};
  const input="障害 エラー 停止 接続できない "+randomUUID();
  const records=(agentId:string)=>JSON.parse(sql("SELECT record_json FROM usage_ledger WHERE environment='local' AND tenant_id='workhub-company' AND json_extract(record_json,'$.subject.actorId')="+quote(agentId)+";"))
    .flatMap((x:{results?:{record_json:string}[]})=>x.results??[]).map((x:{record_json:string})=>JSON.parse(x.record_json));
  const reconcile=async(p:Page,id:string,csrf=true)=>p.evaluate(async({path,id,csrf})=>{
    const headers:Record<string,string>={"content-type":"application/json"};
    if(csrf){const r=await fetch("/api/auth/csrf",{credentials:"same-origin"});
      headers["x-csrf-token"]=(await r.json() as {csrfToken:string}).csrfToken;}
    const r=await fetch(path,{method:"PATCH",credentials:"same-origin",headers,body:JSON.stringify({
      key:"usage_reconcile",approvalId:id,reason:"synthetic meter recovery",targetEnvironment:"local"})});
    return {status:r.status,body:await r.json()};
  },{path:manage,id,csrf});
  try{
    expect((await reader.post(endpoint,{data:{scopeId:"workhub-company",resourceId:read.resource,text:input}})).status()).toBe(200);
    const observed=records(read.agent);
    expect(observed.map((x:{unit:string})=>x.unit).sort()).toEqual(["request","tool_invocation"]);
    expect(observed.every((x:{tokens?:unknown;outcome:string})=>x.tokens===undefined&&x.outcome==="success")).toBe(true);
    expect(JSON.stringify(observed)).not.toContain(input);
    const t=await api.post(tasks,{data:{...target,submissionKey:"meter-reconcile-fixture"}});
    expect(t.status()).toBe(200);const task=await t.json() as {taskId:string;revision:number};
    const p=await api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
      paramsJson:'{"name":"metered-once"}',reason:"synthetic meter fixture"}});
    expect(p.status()).toBe(200);const proposal=await p.json() as {id:string};
    const bind=await api.post(tasks+"/"+task.taskId+"/bind",{data:{expectedRevision:task.revision,approvalId:proposal.id}});
    expect(bind.status()).toBe(200);const linked=await bind.json() as {revision:number};
    await login(page,"kai");
    expect((await reconcile(page,proposal.id)).status).toBe(503);
    await login(approver,"ren");
    const panel=approver.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+write.resource}).filter({hasText:'"metered-once"'});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    sql("CREATE TRIGGER meter_fixture_fail BEFORE INSERT ON usage_ledger WHEN json_extract(NEW.record_json,'$.unit')='tool_invocation' AND json_extract(NEW.record_json,'$.occurrenceId')="+quote(proposal.id)+" BEGIN SELECT RAISE(ABORT,'fixture meter failure'); END;");
    try{
      expect((await api.post(tasks+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(503);
    }finally{sql("DROP TRIGGER IF EXISTS meter_fixture_fail");}
    const done=await api.get(tasks+"/"+task.taskId);expect(done.status()).toBe(200);
    expect((await done.json()).status).toBe("completed");
    const effects=()=>records(write.agent).filter((x:{execution?:{id:string}})=>x.execution?.id===proposal.id);
    expect(effects().map((x:{unit:string})=>x.unit)).toEqual(["business_action"]);
    expect((await reconcile(approver,proposal.id)).status).toBe(403);
    expect((await reconcile(page,proposal.id,false)).status).toBe(403);
    const recovered=await reconcile(page,proposal.id);expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({business:"duplicate",tool:"recorded"});
    expect((await reconcile(page,proposal.id)).body).toEqual({business:"duplicate",tool:"duplicate"});
    expect(effects().map((x:{unit:string})=>x.unit).sort()).toEqual(["business_action","tool_invocation"]);
    expect((await api.post(tasks+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(409);
    const rows=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(write.resource)+";"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(write.resource)+";"))
      .flatMap((x:{results?:unknown[]})=>x.results??[]);
    expect(rows).toContainEqual({name:"metered-once",version:2});expect(rows).toContainEqual({n:1});
    const expenseListStatus = () => page.evaluate(async () =>
      (await fetch("/api/workhub/expenses", { credentials: "same-origin" })).status);
    expect(await expenseListStatus()).toBe(403);
    await page.context().clearCookies();
    await login(page, "aoi");
    expect(await expenseListStatus()).toBe(200);
  }finally{
    sql("DROP TRIGGER IF EXISTS meter_fixture_fail;");
    await reader.dispose();await api.dispose();await human.close();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+[read.connection,write.connection].map(quote).join(",")+")");
  }
});
