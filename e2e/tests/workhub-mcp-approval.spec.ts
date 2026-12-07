import {execFileSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {expect,test,type Page} from "@playwright/test";
import {Client,StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
const endpoint="/api/local/agent-approvals";
const quote=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const sql=(command:string)=>execFileSync(process.platform==="win32"?"npx.cmd":"npx",
  ["--no-install","wrangler","d1","execute","DB","--local","--command",command,"--json"],
  {cwd:process.cwd(),stdio:"pipe",timeout:45000}).toString();
function fixture(write=true){
  const suffix=randomUUID(),resource="agent-approval-ref-"+suffix,agent="agent-"+suffix,client="client-"+suffix;
  const connection="connection-"+suffix,instance="instance-"+suffix,token=randomBytes(32).toString("base64url");
  const hash=createHash("sha256").update(token).digest("base64url");
  const grants=JSON.stringify([{scopeId:"workhub-company",toolId:"workhub.inquiry.classify",action:"workhub.inquiry:classify",mode:"read"},...(write?[{scopeId:"workhub-company",toolId:"example_resource.rename",action:"example_resource:write",mode:"write"}]:[])]);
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
test("#273 real Workerd MCP classification, human approval and single approved effect",async({page,baseURL})=>{
  test.setTimeout(180000);
  if(!baseURL||new URL(baseURL).hostname!=="127.0.0.1")throw Error("Local Workerd only");
  const f=fixture(),readOnly=fixture(false);
  const url=new URL("/api/local/mcp",baseURL);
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
    const proposal={scopeId:"workhub-company",resourceId:f.resource,expectedTargetVersion:1,name:"MCP approved",reason:"Local E2E MCP decision"};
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
