import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
const approval="/api/local/agent-approvals",endpoint="/api/local/agent-tasks";
const quote=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const sql=(command:string)=>execFileSync(process.platform==="win32"?"npx.cmd":"npx",
  ["--no-install","wrangler","d1","execute","DB","--local","--command",command,"--json"],
  {cwd:process.cwd(),stdio:"pipe",timeout:45000}).toString();
function fixture(){
  const suffix=randomUUID(),resource="agent-approval-ref-"+suffix,agent="agent-"+suffix,client="client-"+suffix;
  const connection="connection-"+suffix,instance="instance-"+suffix,token=randomBytes(32).toString("base64url");
  const hash=createHash("sha256").update(token).digest("base64url");
  const grants=JSON.stringify([{scopeId:"workhub-company",toolId:"example_resource.rename",action:"example_resource:write",mode:"write"},{scopeId:"workhub-company",toolId:"workhub.inquiry.classify",action:"workhub.inquiry:classify",mode:"read"}]);
  const now=new Date().toISOString();
  sql("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES("+quote(resource)+",'before',"+quote(now)+","+quote(now)+");"+
    "INSERT INTO example_resource_scope_bindings VALUES("+quote(resource)+",'workhub-company',"+quote(now)+");"+
    "INSERT INTO agent_identities VALUES('local',"+quote(agent)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_clients VALUES('local',"+quote(client)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_connections VALUES('local',"+quote(connection)+","+quote(agent)+","+quote(instance)+","+quote(client)+",'workhub-demo-aoi','active',1);"+
    "INSERT INTO agent_credentials VALUES('local',"+quote(hash)+","+quote(connection)+","+(Date.now()+600000)+",'active',"+quote(grants)+");");
  return {resource,connection,token,agent};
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
const manage="/api/admin/ai-control",triage="/api/local/decision-triage";
type State={version:number;global:boolean;rename:boolean;triage:boolean;provider:boolean;updatedBy:string|null;reason:string|null;updatedAt:string|null};
const read=async(page:Page)=>page.evaluate(async(path)=>{
  const r=await fetch(path,{credentials:"same-origin",cache:"no-store"});
  return {status:r.status,body:await r.json(),cache:r.headers.get("cache-control")};
},manage);
const change=async(page:Page,key:string,enabled:boolean,expectedVersion:number,csrf=true,reason="synthetic emergency stop fixture")=>
  page.evaluate(async({path,key,enabled,expectedVersion,csrf,reason})=>{
    const headers:Record<string,string>={"content-type":"application/json"};
    if(csrf){const r=await fetch("/api/auth/csrf",{credentials:"same-origin"});if(!r.ok)throw Error("csrf unavailable");
      headers["x-csrf-token"]=(await r.json() as {csrfToken:string}).csrfToken;}
    const r=await fetch(path,{method:"PATCH",credentials:"same-origin",headers,
      body:JSON.stringify({key,enabled,expectedVersion,targetEnvironment:"local",reason})});
    return {status:r.status,body:await r.json()};
  },{path:manage,key,enabled,expectedVersion,csrf,reason});
test("#282 actual Workerd durable stop/resume, atomic audit and ordinary expense submission",async({page,browser,playwright,baseURL})=>{
  test.setTimeout(240000);
  const f=fixture(),api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+f.token}});
  const human=await browser.newContext({baseURL}),ordinary=await human.newPage();
  const target={scopeId:"workhub-company",resourceId:f.resource};
  const create=(submissionKey:string)=>api.post(endpoint,{data:{...target,submissionKey}});
  const classify=()=>api.post(triage,{data:{...target,text:"障害 エラー 停止 接続できない"}});
  const propose=()=>api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
    paramsJson:'{"name":"stop-after"}',reason:"synthetic approval fixture"}});
  let adminLoggedIn=false;
  const set=async(key:"global"|"rename"|"triage"|"provider",enabled:boolean)=>{
    const before=await read(page);expect(before.status).toBe(200);const state=before.body.state as State;
    const changed=await change(page,key,enabled,state.version);
    expect(changed.status).toBe(200);const next=changed.body.state as State;
    expect(next.version).toBe(state.version+1);expect(next[key]).toBe(enabled);
    expect(next.updatedBy).toBe("workhub-demo-kai");expect(next.reason).toBe("synthetic emergency stop fixture");
    expect(next.updatedAt).toBeTruthy();return next;
  };
  try{
    await login(ordinary,"aoi");
    expect((await read(ordinary)).status).toBe(403);
    await login(page,"kai");adminLoggedIn=true;
    const before=await read(page);expect(before.status).toBe(200);expect(before.cache).toBe("no-store");
    const original=before.body.state as State;expect(original.global&&original.rename&&original.triage&&original.provider).toBe(true);
    expect((await change(page,"global",false,original.version,false)).status).toBe(403);
    expect((await api.get(manage)).status()).toBe(403);
    const taskResponse=await create("waiting-before-stop");expect(taskResponse.status()).toBe(200);
    const task=await taskResponse.json() as {taskId:string;revision:number};
    const p=await propose();expect(p.status()).toBe(200);const proposal=await p.json() as {id:string;revision:number};
    const bound=await api.post(endpoint+"/"+task.taskId+"/bind",{data:{expectedRevision:task.revision,approvalId:proposal.id}});
    expect(bound.status()).toBe(200);const linked=await bound.json() as {revision:number};
    const stopped=await set("global",false);
    expect((await change(page,"global",true,original.version)).status).toBe(409);
    expect((await create("blocked-new")).status()).toBe(403);
    expect((await propose()).status()).toBe(403);
    expect((await classify()).status()).toBe(403);
    expect((await api.get(endpoint+"/"+task.taskId)).status()).toBe(200);
    // Real ordinary business mutation, not just a health or login check.
    const section=ordinary.locator("#workhub-expenses");
    const purpose="AI停止中の通常経費精算 "+randomUUID();
    await expect(section.getByRole("heading",{name:"交通費・経費精算"})).toBeVisible();
    await section.getByRole("textbox",{name:"精算の目的"}).fill(purpose);
    await section.getByLabel("明細1の利用日").fill("2026-10-20");
    await section.getByLabel("明細1の内容").fill("synthetic");
    await section.getByLabel("明細1の金額").fill("1100");
    await section.getByRole("button",{name:"経費精算を提出",exact:true}).click();
    await expect(section.getByText("経費精算を提出しました。")).toBeVisible();
    await expect(section.locator(".workhub-expense-item").filter({hasText:purpose})).toContainText("経理確認待ち");
    await human.clearCookies();await login(ordinary,"ren");
    const panel=ordinary.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:'"stop-after"'});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    expect((await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(403);
    // Audit failure aborts resume and leaves state/version unchanged.
    sql("CREATE TRIGGER ai_control_fixture_fail_audit BEFORE INSERT ON durable_audit_events WHEN NEW.action='ai_control.resume' AND NEW.resource_id='global' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    try{
      expect((await change(page,"global",true,stopped.version)).status).toBe(503);
      const unchanged=(await read(page)).body.state as State;
      expect(unchanged.global).toBe(false);expect(unchanged.version).toBe(stopped.version);
    }finally{sql("DROP TRIGGER IF EXISTS ai_control_fixture_fail_audit");}
    await set("global",true);
    await set("provider",false);
    const disabled=await classify();expect(disabled.status()).toBe(200);expect((await disabled.json()).route).toBe("no_decision");
    await set("provider",true);
    const enabled=await classify();expect(enabled.status()).toBe(200);expect((await enabled.json()).route).toBe("auto");
    await set("rename",false);expect((await create("blocked-tool")).status()).toBe(403);
    await set("rename",true);
    await set("triage",false);expect((await classify()).status()).toBe(403);
    await set("triage",true);
    const result=await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}});
    expect(result.status()).toBe(200);expect((await result.json()).status).toBe("completed");
    expect((await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(409);
    const rows=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(f.resource)+";"+
      "SELECT action,actor_id,resource_id,record_json FROM durable_audit_events WHERE resource_type='ai_operation_control' AND actor_id='workhub-demo-kai' AND outcome='success';"))
      .flatMap((x:{results?:unknown[]})=>x.results??[]);
    expect(rows).toContainEqual({name:"stop-after",version:2});expect(rows).toContainEqual({n:1});
    const controls=rows.filter((r:{record_json?:string})=>r.record_json);
    for(const key of ["global","rename","triage","provider"])for(const action of ["ai_control.stop","ai_control.resume"])
      expect(controls.some((r:{action:string;resource_id:string;record_json:string})=>r.action===action&&r.resource_id===key&&
        JSON.parse(r.record_json).reason==="synthetic emergency stop fixture")).toBeTruthy();
  }finally{
    sql("DROP TRIGGER IF EXISTS ai_control_fixture_fail_audit");
    if(adminLoggedIn){
      for(const key of ["global","rename","triage","provider"] as const){
        const current=await read(page);
        if(current.status===200&&current.body.state[key]===false)
          await change(page,key,true,current.body.state.version,true,"fixture cleanup");
      }
    }
    await api.dispose();await human.close();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
  }
});

test("#282 actual Workerd individual agent stop/resume, isolation, stale CAS and audit rollback",async({page,browser,playwright,baseURL})=>{
  test.setTimeout(240000);
  const a=fixture(),b=fixture(),revoked=fixture();
  const api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+a.token}});
  const other=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+b.token}});
  const human=await browser.newContext({baseURL}),ordinary=await human.newPage();
  const target={scopeId:"workhub-company",resourceId:a.resource};
  const create=(submissionKey:string)=>api.post(endpoint,{data:{...target,submissionKey}});
  const classify=()=>api.post(triage,{data:{...target,text:"障害 エラー 停止 接続できない"}});
  const readAgent=(p:Page,id:string)=>p.evaluate(async({path,id})=>{
    const r=await fetch(path+"?agentId="+encodeURIComponent(id),{credentials:"same-origin",cache:"no-store"});
    return {status:r.status,body:await r.json(),cache:r.headers.get("cache-control")};
  },{path:manage,id});
  const setAgent=(p:Page,id:string,enabled:boolean,expectedVersion:number,csrf=true)=>p.evaluate(async({path,id,enabled,expectedVersion,csrf})=>{
    const headers:Record<string,string>={"content-type":"application/json"};
    if(csrf){const r=await fetch("/api/auth/csrf",{credentials:"same-origin"});if(!r.ok)throw Error("csrf unavailable");
      headers["x-csrf-token"]=(await r.json() as {csrfToken:string}).csrfToken;}
    const r=await fetch(path,{method:"PATCH",credentials:"same-origin",headers,
      body:JSON.stringify({key:"agent",agentId:id,enabled,expectedVersion,targetEnvironment:"local",reason:"synthetic individual agent fixture"})});
    return {status:r.status,body:await r.json()};
  },{path:manage,id,enabled,expectedVersion,csrf});
  try{
    await login(ordinary,"aoi");await login(page,"kai");
    const original=await readAgent(page,a.agent);expect(original.status).toBe(200);expect(original.cache).toBe("no-store");
    expect(Object.keys(original.body.state).sort()).toEqual(["agentId","status","version"]);
    const v=original.body.state.version as number;
    expect(original.body.state.status).toBe("active");
    expect((await readAgent(ordinary,a.agent)).status).toBe(403);
    expect((await setAgent(ordinary,a.agent,false,v)).status).toBe(403);
    expect((await setAgent(page,a.agent,false,v,false)).status).toBe(403);
    expect((await api.get(manage+"?agentId="+a.agent)).status()).toBe(403);
    expect((await readAgent(page,"agent-missing-"+randomUUID())).status).toBe(404);
    const t=await create("before-individual-stop");expect(t.status()).toBe(200);
    const task=await t.json() as {taskId:string;revision:number};
    const p=await api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
      paramsJson:'{"name":"individual-after"}',reason:"synthetic agent approval fixture"}});
    expect(p.status()).toBe(200);const proposal=await p.json() as {id:string;revision:number};
    const bind=await api.post(endpoint+"/"+task.taskId+"/bind",{data:{expectedRevision:task.revision,approvalId:proposal.id}});
    expect(bind.status()).toBe(200);const linked=await bind.json() as {revision:number};
    const stopped=await setAgent(page,a.agent,false,v);expect(stopped.status).toBe(200);
    expect(stopped.body.state).toEqual({agentId:a.agent,status:"disabled",version:v+1});
    expect((await setAgent(page,a.agent,true,v)).status).toBe(409);
    expect((await create("blocked-individual")).status()).toBe(401);
    expect((await classify()).status()).toBe(401);
    expect((await api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
      paramsJson:'{"name":"blocked"}',reason:"synthetic blocked"}})).status()).toBe(403);
    expect((await other.post(endpoint,{data:{scopeId:"workhub-company",resourceId:b.resource,submissionKey:"other-agent"}})).status()).toBe(200);
    expect(await ordinary.evaluate(async()=> (await fetch("/api/workhub/expenses",{credentials:"same-origin"})).status)).toBe(200);
    await human.clearCookies();await login(ordinary,"ren");
    const panel=ordinary.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+a.resource}).filter({hasText:'"individual-after"'});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    expect((await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(401);
    sql("UPDATE agent_identities SET status='revoked' WHERE environment='local' AND id="+quote(revoked.agent));
    expect((await setAgent(page,revoked.agent,true,v+1)).status).toBe(409);
    sql("CREATE TRIGGER ai_agent_fixture_fail_audit BEFORE INSERT ON durable_audit_events WHEN NEW.action='ai_control.resume' AND NEW.resource_type='agent_identity' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
    try{
      expect((await setAgent(page,a.agent,true,v+1)).status).toBe(503);
      expect((await readAgent(page,a.agent)).body.state).toEqual(stopped.body.state);
    }finally{sql("DROP TRIGGER IF EXISTS ai_agent_fixture_fail_audit");}
    const resumed=await setAgent(page,a.agent,true,v+1);expect(resumed.status).toBe(200);
    expect(resumed.body.state).toEqual({agentId:a.agent,status:"active",version:v+2});
    expect((await setAgent(page,a.agent,false,v)).status).toBe(409);
    const execution=await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}});
    expect(execution.status()).toBe(200);expect((await execution.json()).status).toBe("completed");
    expect((await api.post(endpoint+"/"+task.taskId+"/execute",{data:{expectedRevision:linked.revision}})).status()).toBe(409);
    const records=JSON.parse(sql("SELECT action,actor_id,record_json FROM durable_audit_events WHERE resource_type='agent_identity' AND resource_id="+quote(a.agent)+" AND outcome='success';"+
      "SELECT name,version FROM example_resources WHERE id="+quote(a.resource)+";")).flatMap((x:{results?:unknown[]})=>x.results??[]);
    expect(records).toContainEqual({name:"individual-after",version:2});
    const receipts=records.filter((r:{record_json?:string})=>r.record_json);
    expect(receipts).toHaveLength(2);
    for(const action of ["ai_control.stop","ai_control.resume"])expect(receipts.some((r:{action:string;actor_id:string;record_json:string})=>
      r.action===action&&r.actor_id==="workhub-demo-kai"&&JSON.parse(r.record_json).reason==="synthetic individual agent fixture")).toBeTruthy();
    expect(JSON.stringify(receipts)).not.toContain(a.token);
    const stoppedAgain=await setAgent(page,a.agent,false,v+2);expect(stoppedAgain.status).toBe(200);
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(a.connection));
    expect((await setAgent(page,a.agent,true,v+3)).status).toBe(200);
    expect((await classify()).status()).toBe(401);
  }finally{
    sql("DROP TRIGGER IF EXISTS ai_agent_fixture_fail_audit");
    await api.dispose();await other.dispose();await human.close();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(a.connection)+","+quote(b.connection)+","+quote(revoked.connection)+")");
  }
});
