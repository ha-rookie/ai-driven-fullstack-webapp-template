import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
const endpoint="/api/local/agent-approvals";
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
test("#279 real Workerd D1 bearer proposal, human UI decision, CAS execution and audit",async({page,playwright,baseURL})=>{
  test.setTimeout(150000);
  const f=fixture(),api=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+f.token}});
  try{
    const proposal=async(name:string)=>{
      const r=await api.post(endpoint+"/propose",{data:{scopeId:"workhub-company",resourceId:f.resource,
        expectedTargetVersion:1,paramsJson:JSON.stringify({name}),reason:"Local E2E decision"}});
      expect(r.status()).toBe(200);return await r.json() as {id:string;revision:number};
    };
    const p=await proposal("after");
    const denied=await api.post(endpoint+"/"+p.id+"/execute",{data:{expectedRevision:p.revision}});
    expect(denied.status()).toBe(409);
    expect((await api.post(endpoint+"/"+p.id+"/decide",{data:{expectedRevision:p.revision,decision:"approve"}})).status()).toBe(403);
    const rejected=await proposal("not applied");
    const interrupted="interrupted-"+randomUUID();
    sql("INSERT INTO agent_approval_proposals(environment,id,agent_id,instance_id,client_id,requester_id,approver_id,scope_id,resource_id,tool_id,action,policy_version,target_version,params_json,reason,expires_at,state,revision) "+
      "SELECT environment,"+quote(interrupted)+",agent_id,instance_id,client_id,requester_id,approver_id,scope_id,resource_id,tool_id,action,policy_version,target_version,params_json,'Interrupted initialization evidence',expires_at,'initializing',1 "+
      "FROM agent_approval_proposals WHERE environment='local' AND id="+quote(p.id));
    await login(page,"aoi");
    expect(await page.evaluate(async path=>(await fetch(path,{credentials:"same-origin"})).status,endpoint)).toBe(403);
    await page.context().clearCookies();await login(page,"ren");
    const panel=page.locator("#workhub-agent-approvals");
    await panel.getByRole("button",{name:"承認一覧を開く"}).click();
    const recovery=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:"Interrupted initialization evidence"});
    await expect(recovery.getByRole("alert")).toContainText("操作を繰り返さず");
    await expect(recovery.getByRole("alert")).toContainText(interrupted);
    await expect(recovery.getByRole("button",{name:"承認する"})).toHaveCount(0);
    expect(JSON.parse(sql("SELECT state,revision FROM agent_approval_proposals WHERE id="+quote(interrupted)))[0].results).toEqual([{state:"initializing",revision:1}]);
    expect(await page.evaluate(async ({path,revision})=>(await fetch(path,{method:"POST",credentials:"same-origin",
      headers:{"content-type":"application/json"},body:JSON.stringify({expectedRevision:revision,decision:"approve"})})).status,
      {path:endpoint+"/"+p.id+"/decide",revision:p.revision})).toBe(403);
    const card=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:"not applied"});
    await card.getByRole("button",{name:"否決する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(card.getByText("否決",{exact:true})).toBeVisible();
    expect((await api.post(endpoint+"/"+rejected.id+"/execute",{data:{expectedRevision:rejected.revision+1}})).status()).toBe(409);
    const approved=panel.getByRole("article",{name:"AI操作 "+f.resource}).filter({hasText:'"after"'}).filter({hasNotText:"Interrupted initialization evidence"});
    await approved.getByRole("button",{name:"承認する"}).click();
    await panel.getByRole("button",{name:"決裁を確定する"}).click();
    await expect(approved.getByText("承認済み",{exact:true})).toBeVisible();
    const attempts=await Promise.all([1,2].map(()=>api.post(endpoint+"/"+p.id+"/execute",{data:{expectedRevision:p.revision+1}})));
    expect(attempts.map(r=>r.status()).sort()).toEqual([200,409]);
    await panel.getByRole("button",{name:"承認一覧を再読み込み"}).click();
    await expect(approved.getByText("実行完了",{exact:true})).toBeVisible();
    const evidence=JSON.parse(sql("SELECT name,version FROM example_resources WHERE id="+quote(f.resource)+";"+
      "SELECT action,outcome,actor_id,record_json FROM durable_audit_events WHERE resource_id IN ("+quote(p.id)+","+quote(rejected.id)+") ORDER BY action;"+
      "SELECT count(*) AS n FROM example_resource_changes WHERE resource_id="+quote(f.resource)+";"));
    const rows=evidence.flatMap((r:{results?:unknown[]})=>r.results??[]);
    expect(rows).toContainEqual({name:"after",version:2});
    expect(rows).toContainEqual({n:1});
    for(const action of ["agent_approval.approve","agent_approval.reject","agent_approval.execute"])
      expect(rows.some((r:{action?:string;outcome?:string})=>r.action===action&&r.outcome==="success")).toBeTruthy();
    const auditRows=rows.filter((r:{record_json?:string})=>typeof r.record_json==="string");
    expect(JSON.stringify(auditRows)).not.toContain("Local E2E decision");
    expect(JSON.stringify(auditRows)).not.toContain(f.token);
  }finally{await api.dispose();sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(f.connection));}
});
