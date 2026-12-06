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
  const grants=JSON.stringify([{scopeId:"workhub-company",toolId:"example_resource.rename",action:"example_resource:write",mode:"write"}]);
  const now=new Date().toISOString();
  sql("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES("+quote(resource)+",'before',"+quote(now)+","+quote(now)+");"+
    "INSERT INTO example_resource_scope_bindings VALUES("+quote(resource)+",'workhub-company',"+quote(now)+");"+
    "INSERT INTO agent_identities VALUES('local',"+quote(agent)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_clients VALUES('local',"+quote(client)+",'active',"+quote(grants)+");"+
    "INSERT INTO agent_connections VALUES('local',"+quote(connection)+","+quote(agent)+","+quote(instance)+","+quote(client)+",'workhub-demo-aoi','active',1);"+
    "INSERT INTO agent_credentials VALUES('local',"+quote(hash)+","+quote(connection)+","+(Date.now()+600000)+",'active',"+quote(grants)+");");
  return {resource,connection,token};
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
test("#281 real Workerd task lifecycle, scoped query/detail, human approval and one business mutation",async({page,playwright,baseURL})=>{
  test.setTimeout(180000);
  const f=fixture(),other=fixture();
  const api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+f.token}});
  const foreign=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+other.token}});
  const anonymous=await playwright.request.newContext({baseURL});
  try{
    const target={scopeId:"workhub-company",resourceId:f.resource},query=endpoint+"?"+new URLSearchParams(target);
    const create=async(key:string,client=api)=>{
      const r=await client.post(endpoint,{data:{...target,submissionKey:key}});
      expect(r.status()).toBe(200);return await r.json() as {taskId:string;runId:string;revision:number;status:string};
    };
    const t=await create("submit-one"),dup=await create("submit-one"),cancel=await create("submit-two"),outsider=await create("foreign",foreign);
    expect(dup.taskId).toBe(t.taskId);expect(t.status).toBe("waiting_approval");
    expect((await anonymous.get(query)).status()).toBe(401);
    expect((await api.get(query,{headers:{cookie:"session=fixture"}})).status()).toBe(403);
    expect((await api.get(query+"&limit=26")).status()).toBe(400);
    expect((await api.get(query+"&limit=1&limit=2")).status()).toBe(400);
    expect((await api.get(query.replace("workhub-company","scope-foreign"))).status()).toBe(403);
    expect((await foreign.get(endpoint+"/"+t.taskId)).status()).toBe(403);
    expect((await api.get(endpoint+"/"+outsider.taskId)).status()).toBe(403);
    expect((await api.get(endpoint+"/nonexistent-task")).status()).toBe(403);
    const first=await api.get(query+"&limit=1");expect(first.status()).toBe(200);
    expect(first.headers()["cache-control"]).toBe("no-store");
    const p1=await first.json() as {items:{taskId:string}[];nextCursor:string};
    expect(p1.items).toHaveLength(1);expect(p1.nextCursor).toBe(p1.items[0].taskId);
    const next=await api.get(query+"&limit=1&after="+encodeURIComponent(p1.nextCursor));
    expect(next.status()).toBe(200);const p2=await next.json() as {items:{taskId:string}[];nextCursor:string|null};
    expect(p2.items).toHaveLength(1);expect(p2.nextCursor).toBeNull();
    expect([p1.items[0].taskId,p2.items[0].taskId].sort()).toEqual([t.taskId,cancel.taskId].sort());
    const p=await api.post(approval+"/propose",{data:{...target,expectedTargetVersion:1,
      paramsJson:JSON.stringify({name:"task-after"}),reason:"Local task E2E decision"}});
    expect(p.status()).toBe(200);const proposal=await p.json() as {id:string;revision:number};
    const linked=await api.post(endpoint+"/"+t.taskId+"/bind",{data:{expectedRevision:t.revision,approvalId:proposal.id}});
    expect(linked.status()).toBe(200);const l=await linked.json() as {revision:number;approvalId:string};
    expect(l.approvalId).toBe(proposal.id);
    expect((await api.post(endpoint+"/"+t.taskId+"/execute",{data:{expectedRevision:l.revision}})).status()).toBe(409);
    expect((await api.post(endpoint+"/"+cancel.taskId+"/bind",{data:{expectedRevision:cancel.revision,approvalId:proposal.id}})).status()).toBe(409);
    const cancelled=await api.post(endpoint+"/"+cancel.taskId+"/cancel",{data:{expectedRevision:cancel.revision}});
    expect(cancelled.status()).toBe(200);expect((await cancelled.json()).status).toBe("cancelled");
    await login(page,"ren");
    const panel=page.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const card=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:'"task-after"'});
    await card.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("承認済み",{exact:true})).toBeVisible();
    const executions=await Promise.all([1,2].map(()=>api.post(endpoint+"/"+t.taskId+"/execute",{data:{expectedRevision:l.revision}})));
    expect(executions.map(r=>r.status()).sort()).toEqual([200,409]);
    const detail=await api.get(endpoint+"/"+t.taskId);expect(detail.status()).toBe(200);
    const view=await detail.json();expect(view.status).toBe("completed");expect(view.runId).toBe(t.runId);
    expect(view.retryCount).toBe(0);expect(view.approvalId).toBe(proposal.id);
    for(const forbidden of ["paramsJson","reason","payload","envelope","fingerprint","idempotencyKey","token"])
      expect(view).not.toHaveProperty(forbidden);
    const evidence=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(f.resource)+";"+
      "SELECT record_json FROM durable_audit_events WHERE resource_id="+quote(t.taskId)+" AND action='agent_task.run';"));
    const rows=evidence.flatMap((r:{results?:unknown[]})=>r.results??[]);
    expect(rows).toContainEqual({name:"task-after",version:2});expect(rows).toContainEqual({n:1});
    const traces=rows.filter((r:{record_json?:string})=>r.record_json).map((r:{record_json:string})=>JSON.parse(r.record_json).aiTrace);
    expect(traces.some((v:{taskId:string;runId:string;approvalId:string})=>v.taskId===t.taskId&&v.runId===t.runId&&v.approvalId===proposal.id)).toBeTruthy();
    const expiring=await create("expiring");sql("UPDATE agent_credentials SET expires_at=1 WHERE environment='local' AND connection_id="+quote(f.connection));
    expect((await api.get(endpoint+"/"+expiring.taskId)).status()).toBe(401);
    expect((await api.get(query)).status()).toBe(401);
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(other.connection));
    expect((await foreign.get(endpoint+"/"+outsider.taskId)).status()).toBe(401);
  }finally{await api.dispose();await foreign.dispose();await anonymous.dispose();
    sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id IN ("+quote(f.connection)+","+quote(other.connection)+")");}
});
