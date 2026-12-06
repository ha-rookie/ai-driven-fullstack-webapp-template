import assert from "node:assert/strict";
import test from "node:test";
import {createUsageMeter,LocalUsageLedger,UsageMeterError,type UsageOccurrence,type UsageLedger,type UsageEvent} from "../src/server/usage/usage-meter";
const at="2026-12-06T12:00:00.000Z",later="2026-12-06T12:01:00.000Z";
const base:UsageOccurrence={tenantId:"tenant-a",subject:{actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",
  clientId:"client-a",delegatedUserId:"user-a"},action:"example_resource.rename",occurrenceId:"approval-a",unit:"business_action",
  quantity:1,outcome:"success",occurredAt:at,execution:{kind:"approval",id:"approval-a"}};
const query={tenantId:"tenant-a",from:at,to:"2026-12-07T00:00:00.000Z"};
const code=(c:string)=>(e:unknown)=>e instanceof UsageMeterError&&e.code===c;
function fixture(){
  let now=later;const ledger=new LocalUsageLedger("test"),meter=createUsageMeter(ledger,"test",{now:()=>new Date(now)});
  return {ledger,meter,setNow:(t:string)=>{now=t;}};
}
test("#394 provider-neutral occurrence and exact replay preserves first recorded time",async()=>{
  const f=fixture(),first=await f.meter.record(base);
  f.setNow("2026-12-06T12:05:00.000Z");
  const second=await f.meter.record({...base,apiClientId:"client-a"});
  assert.equal(first.kind,"recorded");assert.equal(second.kind,"duplicate");
  assert.deepEqual(first.event,second.event);assert.equal(first.event.recordedAt,later);
  assert.match(first.event.key,/^[a-f0-9]{64}$/);assert.match(first.event.fingerprint,/^[a-f0-9]{64}$/);
});
test("#394 conflicting occurrence is rejected without overwriting original",async()=>{
  const f=fixture();await f.meter.record(base);
  for(const changed of [{quantity:2},{outcome:"unknown" as const},{occurredAt:later},{subject:{actorType:"human" as const,actorId:"user-a"}}])
    await assert.rejects(f.meter.record({...base,...changed}),code("conflict"));
  const rows=await f.meter.findExecution({tenantId:"tenant-a",kind:"approval",id:"approval-a"});
  assert.equal(rows.length,1);assert.equal(rows[0].quantity,1);assert.equal(rows[0].outcome,"success");
});
test("#394 concurrent duplicate suppression uses one occurrence",async()=>{
  const f=fixture();const results=await Promise.all(Array.from({length:10},()=>f.meter.record(base)));
  assert.equal(results.filter(x=>x.kind==="recorded").length,1);
  assert.equal(results.filter(x=>x.kind==="duplicate").length,9);
  assert.equal((await f.meter.aggregate(query))[0].quantity,1);
});
test("#394 human agent service and client usage separated with tenant isolation",async()=>{
  const f=fixture();
  await f.meter.record(base);
  await f.meter.record({...base,occurrenceId:"human-a",subject:{actorType:"human",actorId:"user-a"},unit:"request"});
  await f.meter.record({...base,occurrenceId:"service-a",subject:{actorType:"service",actorId:"svc-a"},apiClientId:"api-a",unit:"tool_invocation",quantity:3});
  await f.meter.record({...base,tenantId:"tenant-b"});
  assert.equal((await f.meter.aggregate({...query,delegatedUserId:"user-a"}))[0].quantity,1);
  assert.equal((await f.meter.aggregate({...query,subjectType:"human",subjectId:"user-a"}))[0].unit,"request");
  assert.equal((await f.meter.aggregate({...query,apiClientId:"api-a"}))[0].quantity,3);
  assert.equal((await f.meter.aggregate(query)).length,3);
  assert.equal((await f.meter.aggregate({...query,tenantId:"tenant-b"}))[0].quantity,1);
});
test("#394 request business action and tool invocation are distinct units and outcomes",async()=>{
  const f=fixture();
  await f.meter.record(base);
  await f.meter.record({...base,unit:"request",outcome:"failure"});
  await f.meter.record({...base,unit:"tool_invocation",outcome:"unknown"});
  const rows=await f.meter.aggregate(query);
  assert.deepEqual(rows.map(x=>[x.unit,x.outcome,x.quantity]),[["business_action","success",1],["request","failure",1],["tool_invocation","unknown",1]]);
});
test("#394 unreported tokens are absent while measured zero remains known",async()=>{
  const f=fixture();
  const unreported=await f.meter.record(base);assert.equal(unreported.event.tokens,undefined);
  await f.meter.record({...base,occurrenceId:"zero",tokens:{input:0}});
  await f.meter.record({...base,occurrenceId:"measured",tokens:{input:30,cachedInput:10,output:5}});
  const [a]=await f.meter.aggregate(query);
  assert.equal(a.occurrences,3);assert.deepEqual(a.tokens,{input:{reported:2,total:30},output:{reported:1,total:5},cachedInput:{reported:1,total:10}});
});
test("#394 half-open time window and stable execution lookup do not imply replay",async()=>{
  const f=fixture();await f.meter.record(base);
  await f.meter.record({...base,occurrenceId:"next",occurredAt:later,execution:{kind:"job",id:"job-a"}});
  assert.equal((await f.meter.aggregate({...query,to:later}))[0].occurrences,1);
  assert.equal((await f.meter.aggregate({...query,from:later}))[0].occurrences,1);
  assert.equal((await f.meter.findExecution({tenantId:"tenant-a",kind:"job",id:"job-a"})).length,1);
  assert.deepEqual(await f.meter.findExecution({tenantId:"tenant-b",kind:"job",id:"job-a"}),[]);
  assert.deepEqual(await f.meter.findExecution({tenantId:"tenant-a",kind:"job",id:"missing"}),[]);
});
test("#394 bounded input rejects payload, price, credentials, invalid quantities and timestamps",async()=>{
  const f=fixture();
  const invalid:unknown[]=[{...base,prompt:"private"},{...base,price:1},{...base,quantity:0},{...base,quantity:1.5},
    {...base,quantity:1000000001},{...base,occurrenceId:"sk-private"},{...base,apiClientId:"different"},
    {...base,occurredAt:"2026-02-30T00:00:00.000Z"},{...base,occurredAt:"2027-01-01T00:00:00.000Z"},
    {...base,tokens:{input:1,cachedInput:2}},{...base,tokens:{output:-1}},{...base,tokens:{cost:1}},
    {...base,subject:{...base.subject,credential:"secret"}}];
  for(const item of invalid)await assert.rejects(f.meter.record(item as UsageOccurrence),code("invalid"));
  await assert.rejects(f.meter.aggregate({...query,to:at}),code("invalid"));
  assert.throws(()=>new LocalUsageLedger("production" as "local"),code("invalid"));
  assert.deepEqual(await f.meter.aggregate(query),[]);
});
test("#394 storage failure is unconfirmed metering, never invokes or retries business",async()=>{
  const f=fixture();let attempts=0;
  const ledger:UsageLedger={append:async(e)=>{attempts++;await f.ledger.append(e);throw Error("storage response lost");},
    list:(...args)=>f.ledger.list(...args),findExecution:(...args)=>f.ledger.findExecution(...args)};
  const meter=createUsageMeter(ledger,"test",{now:()=>new Date(later)});
  await assert.rejects(meter.record(base),code("unavailable"));assert.equal(attempts,1);
  assert.equal((await meter.findExecution({tenantId:"tenant-a",kind:"approval",id:"approval-a"})).length,1);
  assert.equal((await f.meter.record(base)).kind,"duplicate");
});
test("#394 malformed ledger response and cross-tenant rows fail closed",async()=>{
  const f=fixture();const a=await f.meter.record(base);
  const ledger:UsageLedger={append:async(e)=>({kind:"recorded",event:{...e,fingerprint:"forged"}}),
    list:async()=>[{...a.event,tenantId:"tenant-b"}],findExecution:async()=>[a.event,a.event]};
  const m=createUsageMeter(ledger,"test",{now:()=>new Date(later)});
  await assert.rejects(m.record(base),code("unavailable"));await assert.rejects(m.aggregate(query),code("unavailable"));
  await assert.rejects(m.findExecution({tenantId:"tenant-a",kind:"approval",id:"approval-a"}),code("unavailable"));
});
test("#394 returned objects cannot mutate stored evidence and oversized projections fail closed",async()=>{
  const f=fixture();const first=await f.meter.record(base);
  (first.event as {quantity:number}).quantity=900;
  assert.equal((await f.meter.record(base)).event.quantity,1);
  const ledger:UsageLedger={append:(e)=>f.ledger.append(e),list:async()=>Array.from({length:10001},()=>first.event as UsageEvent),
    findExecution:(...args)=>f.ledger.findExecution(...args)};
  await assert.rejects(createUsageMeter(ledger,"test",{now:()=>new Date(later)}).aggregate(query),code("capacity"));
});
