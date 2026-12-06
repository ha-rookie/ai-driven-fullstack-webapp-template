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
const login=async(page:Page,id:"aoi"|"ren")=>{
  await page.goto("/");
  await page.getByRole("textbox",{name:"ユーザーID",exact:true}).fill(id);
  await page.getByLabel("パスワード",{exact:true}).fill("Workhub-Demo-2026!");
  await page.getByRole("button",{name:"ログイン",exact:true}).click();
  await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  // Same-origin browser fetch sends the local Secure session cookie; Node APIRequestContext on HTTP may not.
  expect(await page.evaluate(async()=> (await fetch("/api/auth/me",{credentials:"same-origin"})).status)).toBe(200);
};
test("#283 actual Workerd inquiry scoring, review, authorization and durable classification audit",async({page,playwright,baseURL})=>{
  test.setTimeout(180000);
  const f=fixture(),denied=fixture(false);
  const api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+f.token}});
  const foreign=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+denied.token}});
  const anonymous=await playwright.request.newContext({baseURL});
  const target={scopeId:"workhub-company",resourceId:f.resource};
  const input="障害 エラー 停止 接続できない private-fixture-"+randomUUID();
  try{
    const classify=async(text:string)=>{const r=await api.post(endpoint,{data:{...target,text}});
      expect(r.status()).toBe(200);expect(r.headers()["cache-control"]).toBe("no-store");return await r.json();};
    const high=await classify(input),billing=await classify("請求 支払 領収書 金額");
    expect(high.route).toBe("auto");expect(high.choice).toBe("incident");expect(high.probability).toBe(0.85);
    expect(billing.choice).toBe("billing");expect(billing.route).toBe("auto");
    const low=await classify("確認したい");expect(low.route).toBe("human_review");expect(low.probability).toBe(0.25);
    const review=await classify("全社員がログインできない");
    expect(review.route).toBe("human_review");expect(review.source).toBe("rule");expect(review.providerId).toBeUndefined();
    expect((await anonymous.post(endpoint,{data:{...target,text:input}})).status()).toBe(401);
    expect((await foreign.post(endpoint,{data:{...target,text:input}})).status()).toBe(403);
    expect((await api.post(endpoint,{data:{...target,resourceId:"agent-approval-ref-"+randomUUID(),text:input}})).status()).toBe(403);
    expect((await api.post(endpoint,{data:{...target,scopeId:"foreign",text:input}})).status()).toBe(400);
    expect((await api.post(endpoint,{data:{...target,text:input,threshold:0}})).status()).toBe(400);
    expect((await api.post(endpoint,{data:{...target,text:input},headers:{cookie:"session=fixture"}})).status()).toBe(403);
    const evidence=JSON.parse(sql("SELECT action,outcome,record_json FROM durable_audit_events WHERE environment='local' AND request_id="+quote(high.correlationId)+" AND action LIKE 'ai.classification.%';"+
      "SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(f.resource)+";"));
    const rows=evidence.flatMap((r:{results?:unknown[]})=>r.results??[]);
    const records=rows.filter((r:{record_json?:string})=>r.record_json).map((r:{record_json:string})=>JSON.parse(r.record_json));
    expect(records).toHaveLength(2);
    const start=records.find((r:{action:string})=>r.action==="ai.classification.start"),
      finish=records.find((r:{action:string})=>r.action==="ai.classification.finish");
    expect(start.aiTrace.runId).toBe(finish.aiTrace.runId);
    expect(finish.aiTrace.agentId).toBe(f.agent);expect(finish.aiTrace.clientId).toBe(f.client);
    expect(finish.aiTrace.classification).toMatchObject({phase:"finish",choice:"incident",probability:0.85,threshold:0.75,route:"auto",source:"provider"});
    expect(finish.aiTrace.providerId).toBe("local-score");expect(finish.aiTrace.modelId).toBe("local-score-v1");
    expect(JSON.stringify(records)).not.toContain(input);expect(JSON.stringify(records)).not.toContain(f.token);
    expect(rows).toContainEqual({name:"before",version:1});expect(rows).toContainEqual({n:0});
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));
    expect((await api.post(endpoint,{data:{...target,text:input}})).status()).toBe(401);
    // Ordinary human WEB access is independent of the optional, now-revoked agent.
    await login(page,"aoi");
    expect(await page.evaluate(async p=>(await fetch(p,{method:"POST",credentials:"same-origin",
      headers:{"content-type":"application/json"},body:"{}"})).status,endpoint)).toBe(403);
    expect(await page.evaluate(async()=> (await fetch("/api/auth/me",{credentials:"same-origin"})).status)).toBe(200);
    await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  }finally{await api.dispose();await foreign.dispose();await anonymous.dispose();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(f.connection)+","+quote(denied.connection)+")");}
});
