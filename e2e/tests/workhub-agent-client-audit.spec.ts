import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
const manage="/api/local/agent-clients",approval="/api/local/agent-approvals/propose";
const quote=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const sql=(command:string)=>JSON.parse(execFileSync(process.platform==="win32"?"npx.cmd":"npx",
  ["--no-install","wrangler","d1","execute","DB","--local","--command",command,"--json"],
  {cwd:process.cwd(),stdio:"pipe",timeout:45000}).toString());
async function login(page:Page,id:"aoi"|"kai"){
  await page.goto("/");
  await page.getByRole("textbox",{name:"ユーザーID",exact:true}).fill(id);
  await page.getByLabel("パスワード",{exact:true}).fill("Workhub-Demo-2026!");
  await page.getByRole("button",{name:"ログイン",exact:true}).click();
  await expect(page.locator(".workhub-portal-layout")).toBeVisible();
  expect(await page.evaluate(async()=>(await fetch("/api/auth/me",{credentials:"same-origin"})).status)).toBe(200);
}
const mutate=async(page:Page,body:unknown,csrf:boolean)=>page.evaluate(async({path,body,csrf})=>{
  const headers:Record<string,string>={"content-type":"application/json"};
  if(csrf){const r=await fetch("/api/auth/csrf",{credentials:"same-origin"});if(!r.ok)throw Error("csrf unavailable");
    const proof=await r.json() as {csrfToken:string};headers["x-csrf-token"]=proof.csrfToken;}
  const r=await fetch(path,{method:"POST",credentials:"same-origin",headers,body:JSON.stringify(body)});
  return {status:r.status,body:await r.text()};
},{path:manage,body,csrf});
const search=async(page:Page,path:string)=>page.evaluate(async(path)=>{
  const r=await fetch(path,{credentials:"same-origin",cache:"no-store"});
  return {status:r.status,body:await r.text(),cache:r.headers.get("cache-control")};
},path);
test("#280 real Workerd client lifecycle, revoked agent and scoped AI audit search/export denial",async({page,playwright,baseURL})=>{
  test.setTimeout(150000);
  const suffix=randomUUID(),client="agent-client-ref-"+suffix,agent="agent-"+suffix,conn="conn-"+suffix;
  const resource="agent-approval-ref-"+suffix,token=randomBytes(32).toString("base64url"),hash=createHash("sha256").update(token).digest("base64url");
  const grant={scopeId:"workhub-company",toolId:"example_resource.rename",action:"example_resource:write",mode:"write"};
  const command={kind:"create",clientId:client,grants:[grant]};
  const interval=new URLSearchParams({scopeId:"workhub-company",clientId:client,
    startAt:new Date(Date.now()-60000).toISOString(),endAt:new Date(Date.now()+3600000).toISOString(),limit:"50"});
  const path="/api/admin/audit?"+interval;
  const bearer=await playwright.request.newContext({baseURL,extraHTTPHeaders:{authorization:"Bearer "+token}});
  try{
    await login(page,"aoi");
    expect((await mutate(page,command,true)).status).toBe(403);
    const deniedSearch=await search(page,path);
    expect(deniedSearch.status).toBe(403);
    expect(JSON.parse(deniedSearch.body).error.code).toBe("forbidden");
    await page.context().clearCookies();await login(page,"kai");
    expect((await mutate(page,command,false)).status).toBe(403);
    expect(await mutate(page,command,true)).toMatchObject({status:200});
    const g=quote(JSON.stringify([grant])),now=quote(new Date().toISOString());
    sql("INSERT INTO example_resources(id,name,created_at,updated_at) VALUES("+quote(resource)+",'before',"+now+","+now+");"+
      "INSERT INTO example_resource_scope_bindings VALUES("+quote(resource)+",'workhub-company',"+now+");"+
      "INSERT INTO agent_identities VALUES('local',"+quote(agent)+",'active',"+g+");"+
      "INSERT INTO agent_connections VALUES('local',"+quote(conn)+","+quote(agent)+","+quote("instance-"+suffix)+","+quote(client)+",'workhub-demo-aoi','active',1);"+
      "INSERT INTO agent_credentials VALUES('local',"+quote(hash)+","+quote(conn)+","+(Date.now()+600000)+",'active',"+g+");");
    const propose=()=>bearer.post(approval,{data:{scopeId:"workhub-company",resourceId:resource,expectedTargetVersion:1,
      paramsJson:'{"name":"after"}',reason:"PRIVATE_E2E_REASON"}});
    expect((await propose()).status()).toBe(200);
    expect(await mutate(page,{kind:"replace_grants",clientId:client,expectedGrants:[grant],grants:[]},true)).toMatchObject({status:200});
    expect((await propose()).status()).toBe(403);
    expect(await mutate(page,{kind:"revoke",clientId:client,expectedGrants:[]},true)).toMatchObject({status:200});
    expect((await propose()).status()).toBe(403);
    const result=await search(page,path);expect(result.status).toBe(200);expect(result.cache).toBe("no-store");
    const rows=JSON.parse(result.body).items as {action:string;actorId:string;resourceId:string;outcome:string;aiTrace?:{clientId:string;delegatedUserId:string;errorCategory?:string}}[];
    for(const name of ["agent_client.create","agent_client.replace_grants","agent_client.revoke"])
      expect(rows.some(x=>x.action===name&&x.actorId==="workhub-demo-kai"&&x.resourceId===client&&x.outcome==="success")).toBeTruthy();
    expect(rows.some(x=>x.aiTrace?.errorCategory==="identity_inactive"&&x.aiTrace.clientId===client)).toBeTruthy();
    expect(rows.some(x=>x.aiTrace?.errorCategory==="client_scope_denied")).toBeTruthy();
    const user=await search(page,path+"&delegatedUserId=workhub-demo-aoi");expect(user.status).toBe(200);
    const selected=JSON.parse(user.body).items as typeof rows;expect(selected.length).toBeGreaterThan(0);
    expect(selected.every(x=>x.aiTrace?.delegatedUserId==="workhub-demo-aoi"&&x.aiTrace.clientId===client)).toBeTruthy();
    expect(JSON.parse((await search(page,path+"&delegatedUserId=other")).body).items).toEqual([]);
    expect(result.body).not.toContain(token);expect(result.body).not.toContain(hash);expect(result.body).not.toContain("PRIVATE_E2E_REASON");
    expect((await search(page,path+"&export=csv")).status).toBe(403);
    expect((await search(page,path.replace("/audit?","/audit/export?"))).status).toBe(403);
    const evidence=sql("SELECT status FROM agent_clients WHERE environment='local' AND id="+quote(client)+";"+
      "SELECT count(*) AS n FROM durable_audit_events WHERE environment='local' AND resource_type='agent_client' AND resource_id="+quote(client)+" AND outcome='success';");
    const dbRows=evidence.flatMap((x:{results?:unknown[]})=>x.results??[]);
    expect(dbRows).toContainEqual({status:"revoked"});expect(dbRows).toContainEqual({n:3});
  }finally{await bearer.dispose();sql("UPDATE agent_connections SET consent_active=0 WHERE environment='local' AND id="+quote(conn));}
});
