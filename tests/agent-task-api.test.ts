import assert from "node:assert/strict";
import test from "node:test";
import {handleLocalAgentTaskApi,parseAgentTaskQuery} from "../src/worker/agent-task-api";
const path="/api/local/agent-tasks",resourceId="agent-approval-ref-test";
const ctx={requestId:"req-test",method:"GET",path};
const audit={write:()=>{}};
const failDb={prepare(){throw new Error("database must not be touched");}} as unknown as D1Database;
test("#281 task query accepts bounded exact target and keyset cursor",()=>{
  assert.deepEqual(parseAgentTaskQuery(new URLSearchParams({scopeId:"workhub-company",resourceId})),
    {scopeId:"workhub-company",resourceId,limit:20});
  assert.deepEqual(parseAgentTaskQuery(new URLSearchParams({scopeId:"workhub-company",resourceId,limit:"25",after:"task-1"})),
    {scopeId:"workhub-company",resourceId,limit:25,after:"task-1"});
});
test("#281 task query rejects unbounded, duplicate, forged and unexpected filters",()=>{
  const base="scopeId=workhub-company&resourceId="+resourceId;
  for(const suffix of ["&limit=0","&limit=26","&limit=1.2","&limit=01","&limit=2&limit=3","&owner=other","&after=","&after=sk-fake","&scopeId=other","&status=completed"])
    assert.throws(()=>parseAgentTaskQuery(new URLSearchParams(base+suffix)),/invalid_input/);
  for(const p of ["","scopeId=workhub-company","scopeId=workhub-company&resourceId=other"])
    assert.throws(()=>parseAgentTaskQuery(new URLSearchParams(p)),/invalid_input/);
});
test("#281 task HTTP nonlocal or disabled runtime never touches D1",async()=>{
  for(const [url,env] of [
    ["https://example.invalid"+path,{RUNTIME_ENVIRONMENT:"local"}],
    ["http://localhost"+path,{RUNTIME_ENVIRONMENT:"production"}],
    ["http://localhost"+path,{RUNTIME_ENVIRONMENT:"preview"}],
    ["http://localhost"+path,{RUNTIME_ENVIRONMENT:"invalid"}],
    ["http://localhost"+path,{WORKHUB_DEMO_MODE:"false"}],
  ] as const){
    const r=await handleLocalAgentTaskApi(new Request(url),{DB:failDb,...env},ctx,audit);
    assert.equal(r?.status,404);assert.equal(r?.headers.get("cache-control"),"no-store");
  }
});
test("#281 task HTTP rejects cookies, unexpected methods and detail query before D1",async()=>{
  const env={DB:failDb,RUNTIME_ENVIRONMENT:"local"};
  const get=(suffix:string,init?:RequestInit)=>handleLocalAgentTaskApi(new Request("http://localhost"+path+suffix,init),env,ctx,audit);
  assert.equal((await get("",{headers:{cookie:"session=fixture",authorization:"Bearer fixture"}}))?.status,403);
  assert.equal((await get("/task-1",{method:"DELETE"}))?.status,405);
  assert.equal((await get("/task-1?owner=other"))?.status,400);
  assert.equal(await handleLocalAgentTaskApi(new Request("http://localhost/api/other"),env,ctx,audit),null);
});
