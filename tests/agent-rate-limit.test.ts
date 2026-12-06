import assert from "node:assert/strict";
import test from "node:test";
import {createAgentRateLimiter,LocalAgentQuotaStore,quotaRejectionAudit,quotaRejectionResponse,
  type QuotaSubject,type QuotaPolicy,type QuotaDecision,type QuotaLease,type QuotaDimension,type AgentQuotaStore,
  type QuotaAcquireInput} from "../src/worker/authorization/agent-rate-limit";
import {toStructuredAuditRecord} from "../src/worker/audit/audit-logger";

const subject:QuotaSubject={actor:{actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",
  clientId:"client-a",delegatedUserId:"user-a"},tenantId:"tenant-a",toolId:"tool.read",risk:"read"};
const agent=(actorId:string,userId:string,tenantId="tenant-a",toolId="tool.read"):QuotaSubject=>
  ({...subject,actor:{actorType:"agent",actorId,agentInstanceId:"instance-"+actorId,clientId:"client-a",
    delegatedUserId:userId},tenantId,toolId});
const limit={burst:100,quota:100,concurrency:100};
const policy=(patch:Partial<Record<QuotaDimension,Partial<typeof limit>>>={}):QuotaPolicy=>({
  burstWindowSeconds:10,rollingWindowSeconds:60,leaseSeconds:5,
  limits:{agent:{...limit,...patch.agent},user:{...limit,...patch.user},
    service:{...limit,...patch.service},tenant:{...limit,...patch.tenant},tool:{...limit,...patch.tool}}
});
function fixture(p=policy()){
  let now=120000;
  const store=new LocalAgentQuotaStore("test");
  const limiter=createAgentRateLimiter(store,{read:p,write:p},{now:()=>new Date(now)});
  const allow=async(s=subject):Promise<QuotaLease>=>{
    const r=await limiter.acquire(s);assert.equal(r.kind,"allow");
    if(r.kind!=="allow")throw Error("expected allow");
    return r.lease;
  };
  const deny=async(s:QuotaSubject,dimension:QuotaDimension,reason:string)=>{
    const r=await limiter.acquire(s);assert.equal(r.kind,"reject");
    if(r.kind!=="reject")throw Error("expected rejection");
    assert.equal(r.dimension,dimension);assert.equal(r.reason,reason);assert.ok(r.retryAfterSeconds>=1);
    return r;
  };
  return {store,limiter,allow,deny,advance:(ms:number)=>{now+=ms;}};
}
test("#393 independent agent aggregate across tools and delegated users",async()=>{
  const f=fixture(policy({agent:{quota:1}}));await f.limiter.release(await f.allow());
  await f.deny(agent("agent-a","user-b","tenant-b","tool.other"),"agent","quota");
  await f.allow(agent("agent-b","user-b"));
});
test("#393 delegated user aggregate across agent identities and human actor",async()=>{
  const f=fixture(policy({user:{quota:1}}));await f.limiter.release(await f.allow());
  await f.deny(agent("agent-b","user-a"),"user","quota");
  await f.deny({...subject,actor:{actorType:"human",actorId:"user-a"}},"user","quota");
  await f.allow(agent("agent-b","user-b"));
});
test("#393 tenant and tenant-tool limits prevent actor switching without crossing tenants",async()=>{
  const f=fixture(policy({tenant:{quota:2},tool:{quota:1}}));
  await f.limiter.release(await f.allow());
  await f.deny(agent("agent-b","user-b"),"tool","quota");
  await f.limiter.release(await f.allow(agent("agent-b","user-b","tenant-a","tool.other")));
  await f.deny(agent("agent-c","user-c","tenant-a","tool.third"),"tenant","quota");
  await f.allow(agent("agent-c","user-c","tenant-b"));
});
test("#393 existing fixed-window burst rejects retry attempts and resets without refund",async()=>{
  const f=fixture(policy({user:{burst:2}}));
  await f.limiter.release(await f.allow());await f.limiter.release(await f.allow());
  const d=await f.deny(agent("agent-b","user-a"),"user","burst");
  assert.equal(d.retryAfterSeconds,10);f.advance(9999);
  assert.equal((await f.deny(subject,"user","burst")).retryAfterSeconds,1);
  f.advance(1);await f.allow();
});
test("#393 rolling quota is not fixed-window quota; release never refunds",async()=>{
  const f=fixture(policy({agent:{quota:2}}));
  await f.limiter.release(await f.allow());f.advance(30000);await f.limiter.release(await f.allow());
  f.advance(29999);assert.equal((await f.deny(subject,"agent","quota")).retryAfterSeconds,1);
  f.advance(1);await f.limiter.release(await f.allow());
  await f.deny(subject,"agent","quota");
  f.advance(30000);await f.allow();
});
test("#393 concurrency atomic acquire across all dimensions and owner checked release",async()=>{
  const f=fixture(policy({tenant:{concurrency:1},agent:{quota:1}}));
  const first=await f.allow();
  const blocked=agent("agent-b","user-b");
  await f.deny(blocked,"tenant","concurrency");
  assert.equal(await f.limiter.release({...first,ownerKey:"a".repeat(64)}),false);
  await f.deny(blocked,"tenant","concurrency");
  assert.equal(await f.limiter.release(first),true);assert.equal(await f.limiter.release(first),true);
  await f.allow(blocked); // rejected atomic acquisitions did not consume its agent quota
});
test("#393 lease expiry recovers concurrency but preserves rolling quota",async()=>{
  const f=fixture(policy({agent:{concurrency:1,quota:2}}));
  const first=await f.allow();await f.deny(subject,"agent","concurrency");
  f.advance(5000);const second=await f.allow();assert.equal(await f.limiter.release(first),true);
  await f.limiter.release(second);await f.deny(subject,"agent","quota");
});
test("#393 shared store concurrency is atomic for concurrent requests",async()=>{
  const f=fixture(policy({tenant:{concurrency:1}}));
  const r=await Promise.all(Array.from({length:8},(_,i)=>f.limiter.acquire(agent("agent-"+i,"user-"+i))));
  assert.equal(r.filter(x=>x.kind==="allow").length,1);
  assert.equal(r.filter(x=>x.kind==="reject"&&x.reason==="concurrency").length,7);
});
test("#393 service subject reusable and risk namespaces independent; unconfigured risk fails closed",async()=>{
  const f=fixture(policy({service:{quota:1},agent:{quota:1}}));
  const service:QuotaSubject={...subject,actor:{actorType:"service",actorId:"service-a"}};
  await f.limiter.release(await f.allow(service));await f.deny(service,"service","quota");
  await f.allow({...service,risk:"write"});
  await f.allow();await f.deny(subject,"agent","quota");await f.allow({...subject,risk:"write"});
  assert.deepEqual(await f.limiter.acquire({...subject,risk:"destructive"}),{kind:"unavailable"});
});
test("#393 invalid config and remote memory composition rejected; store failures fail closed",async()=>{
  assert.throws(()=>new LocalAgentQuotaStore("production"));assert.throws(()=>new LocalAgentQuotaStore("preview"));
  const f=fixture();
  assert.throws(()=>createAgentRateLimiter(f.store,{read:policy({agent:{quota:0}})}));
  const bad:QuotaSubject={...subject,tenantId:"sk-secret-fixture"};
  assert.deepEqual(await f.limiter.acquire(bad),{kind:"unavailable"});
  const broken:AgentQuotaStore={increment:async()=>{throw Error("private dependency");},
    acquire:async()=>{throw Error("not called");},release:async()=>{throw Error("private");}};
  const l=createAgentRateLimiter(broken,{read:policy()});
  assert.deepEqual(await l.acquire(subject),{kind:"unavailable"});
  assert.equal(await l.release({id:"lease-a",ownerKey:"a".repeat(64),expiresAtMs:1}),false);
  const malformed:AgentQuotaStore={increment:async()=>1,acquire:async(input)=>({kind:"allow",lease:{...input.lease,id:"foreign"}}),
    release:async()=>"owner_mismatch"};
  assert.deepEqual(await createAgentRateLimiter(malformed,{read:policy()}).acquire(subject),{kind:"unavailable"});
});
test("#393 provider-neutral store receives opaque independent dimensions, rejection shares existing audit and HTTP",async()=>{
  let capture:QuotaAcquireInput|undefined;
  const f=fixture(),store:AgentQuotaStore={
    increment:async input=>{assert.ok(!input.key.includes("user-a"));assert.ok(!input.key.includes("agent-a"));return 1;},
    acquire:async input=>{capture=input;return {kind:"reject",dimension:"user",reason:"quota",retryAtMs:input.nowMs+4000};},
    release:async()=>"absent"};
  const l=createAgentRateLimiter(store,{read:policy()},{now:()=>new Date(120000)});
  const decision:QuotaDecision=await l.acquire(subject);
  assert.equal(decision.kind,"reject");if(decision.kind!=="reject")throw Error("expected reject");
  assert.deepEqual(capture?.buckets.map(b=>b.dimension),["agent","user","tenant","tool"]);
  assert.equal(new Set(capture?.buckets.map(b=>b.key)).size,4);
  for(const raw of ["agent-a","user-a","tenant-a","tool.read"])assert.ok(!JSON.stringify(capture).includes(raw));
  const response=quotaRejectionResponse(decision,"request-a");
  assert.equal(response.status,429);assert.equal(response.headers.get("retry-after"),"4");
  const event=quotaRejectionAudit(subject,decision,{requestId:"request-a",method:"POST",path:"/api/local/decision-triage"});
  const record=toStructuredAuditRecord(event,"2026-12-06T00:00:00.000Z");
  assert.equal(record.reason,"rate_limited");assert.equal(record.action,"rate_limit_guard.user.quota");assert.equal(record.aiTrace?.errorCategory,"rate_limited");
  assert.equal(record.aiTrace?.delegatedUserId,"user-a");assert.equal(record.requestId,"request-a");
  assert.ok(!JSON.stringify(record).includes(capture!.lease.id));assert.ok(!JSON.stringify(record).includes(capture!.lease.ownerKey));
  // No local fixture is used by the provider-neutral adapter.
  assert.equal(f.store.size,0);
});
