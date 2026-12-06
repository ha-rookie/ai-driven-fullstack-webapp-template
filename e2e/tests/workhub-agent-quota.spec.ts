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
