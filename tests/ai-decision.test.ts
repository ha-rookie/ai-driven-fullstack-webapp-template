import assert from "node:assert/strict";
import test from "node:test";
import {AIProviderError} from "../src/server/ai/provider";
import {createDecisionService,createFakeDecisionProvider,type DecisionDefinition,type DecisionProvider,
  type DecisionChoice,type DecisionGuards} from "../src/server/ai/decision";
type Choice="incident"|"account"|"other";
const scores:DecisionChoice<Choice>[]=[{choice:"incident",probability:0.875},{choice:"account",probability:0.125},{choice:"other",probability:0}];
const def:DecisionDefinition<Choice>={decisionId:"inquiry.category",version:1,choices:["incident","account","other"],
  policy:{risk:"read",threshold:0.875,minimumLead:0.75,autoChoices:["incident"]}};
const guards:DecisionGuards<Choice>={authorize:()=>true,rule:()=>({kind:"undecided"})};
const config={provider:"local-fake",model:"demo-model",timeoutMs:1000};
const service=(d=def,p=()=>createFakeDecisionProvider(scores))=>createDecisionService(d,{"local-fake":p},config);
const decide=(s=service(),g=guards)=>s.decide("fixture input","req-1",g);
test("#283 deterministic fake returns typed choice and alternatives with inclusive thresholds",async()=>{
  const s=service(),a=await decide(s),b=await decide(s);
  assert.deepEqual(a,b);assert.equal(a.route,"auto");assert.equal(a.source,"provider");
  assert.equal(a.choice,"incident");assert.equal(a.probability,0.875);assert.equal(a.providerId,"local-fake");
  assert.deepEqual(a.alternatives,scores.slice(1));assert.equal(a.correlationId,"req-1");
  assert.ok(!JSON.stringify(a).includes("fixture input"));
});
test("#283 rule and authorization precedence prevent even adapter initialization",async()=>{
  let calls=0;const s=service(def,()=>{calls++;return createFakeDecisionProvider(scores);});
  const rule=(r:Awaited<ReturnType<DecisionGuards<Choice>["rule"]>>)=>({authorize:()=>true,rule:()=>r});
  assert.equal((await decide(s,rule({kind:"deny"}))).route,"reject");
  assert.equal((await decide(s,rule({kind:"review"}))).route,"human_review");
  assert.equal((await decide(s,rule({kind:"resolved",choice:"incident"}))).source,"rule");
  assert.equal((await decide(s,rule({kind:"resolved",choice:"account"}))).route,"human_review");
  assert.equal((await decide(s,{authorize:()=>false,rule:()=>{throw Error("must not call");}})).route,"reject");
  assert.equal((await decide(s,{authorize:()=>true,rule:()=>{throw Error("private error");}})).route,"reject");
  assert.equal((await decide(s,{authorize:()=>{throw Error("private error");},rule:guards.rule})).route,"reject");
  assert.equal(calls,0);
});
test("#283 low probability, insufficient lead, ties and unlisted choice require human review",async()=>{
  for(const [d,p] of [
    [{...def,policy:{...def.policy,threshold:0.9}},scores],
    [{...def,policy:{...def.policy,minimumLead:0.8}},scores],
    [{...def,policy:{...def.policy,threshold:0,minimumLead:0}},[{choice:"incident",probability:0.5},{choice:"account",probability:0.5},{choice:"other",probability:0}]],
    [{...def,policy:{...def.policy,autoChoices:[]}},scores]
  ] as const){
    assert.equal((await decide(service(d,()=>createFakeDecisionProvider(p)))).route,"human_review");
  }
});
test("#283 all high-risk classifications and deterministic resolutions require review",async()=>{
  for(const risk of ["write","approval","destructive"] as const){
    const s=service({...def,policy:{...def.policy,risk}});
    assert.equal((await decide(s)).route,"human_review");
    assert.equal((await decide(s,{authorize:()=>true,rule:()=>({kind:"resolved",choice:"incident"})})).route,"human_review");
  }
});
test("#283 missing or unknown provider fails safely while rule-only routes remain functional",async()=>{
  for(const c of [{},{provider:"unknown",model:"local"},{provider:"local-fake"}]){
    const s=createDecisionService(def,{"local-fake":()=>createFakeDecisionProvider(scores)},c);
    assert.equal((await decide(s)).errorCategory,"not_configured");
    assert.equal((await decide(s)).route,"no_decision");
    assert.equal((await decide(s,{authorize:()=>true,rule:()=>({kind:"resolved",choice:"incident"})})).route,"auto");
  }
});
test("#283 invalid provider distributions rejected with no choice or raw payload",async()=>{
  const bad:unknown[]=[[],scores.slice(0,2),[scores[0],scores[0],scores[2]],
    [{choice:"foreign",probability:0.875},scores[1],scores[2]],
    [{choice:"incident",probability:NaN},scores[1],scores[2]],
    [{choice:"incident",probability:Infinity},scores[1],scores[2]],
    [{choice:"incident",probability:-0.1},scores[1],scores[2]],
    [{choice:"incident",probability:1.1},scores[1],scores[2]],
    [{choice:"incident",probability:0.5},scores[1],scores[2]],
    [{choice:"incident",probability:0.875,route:"auto"},scores[1],scores[2]],
    [{get choice(){throw Error("accessor must not be invoked");},probability:0.875},scores[1],scores[2]]];
  for(const raw of bad){
    const provider={decide:async()=>raw} as unknown as DecisionProvider;
    const r=await decide(service(def,()=>provider));
    assert.equal(r.route,"no_decision");assert.equal(r.errorCategory,"invalid_response");assert.equal(r.choice,undefined);
    assert.equal(r.alternatives,undefined);
  }
});
test("#283 deadline signals abort, no retry or fallback even when adapter ignores abort",async()=>{
  let calls=0,signal:AbortSignal|undefined,fallback=0;
  const p:DecisionProvider={decide:(_r,s)=>{calls++;signal=s;return new Promise(()=>{});}};
  const s=createDecisionService(def,{"local-fake":()=>p,other:()=>{fallback++;return createFakeDecisionProvider(scores);}},
    {...config,timeoutMs:5});
  const r=await decide(s);assert.equal(r.route,"no_decision");assert.equal(r.errorCategory,"timeout");
  assert.equal(calls,1);assert.equal(fallback,0);assert.equal(signal?.aborted,true);
});
test("#283 safe error mapping and no retry on provider or factory failure",async()=>{
  for(const [err,expected] of [[new Error("private provider secret"),"unavailable"],[new AIProviderError("rate_limited"),"rate_limited"]] as const){
    let calls=0;
    const s=service(def,()=>({decide:async()=>{calls++;throw err;}}));
    const r=await decide(s);assert.equal(r.route,"no_decision");assert.equal(r.errorCategory,expected);
    assert.equal(calls,1);assert.ok(!JSON.stringify(r).includes("private provider secret"));
  }
  assert.equal((await decide(service(def,()=>{throw Error("private factory");}))).errorCategory,"unavailable");
});
test("#283 malformed definition, input and config fail closed",async()=>{
  for(const d of [{...def,choices:["incident","incident"] as Choice[]},{...def,version:0},
    {...def,policy:{...def.policy,threshold:NaN}},{...def,policy:{...def.policy,minimumLead:2}},
    {...def,policy:{...def.policy,autoChoices:["foreign"] as unknown as Choice[]}}])
    assert.throws(()=>service(d),/invalid_request/);
  assert.throws(()=>createDecisionService(def,{}, {timeoutMs:0}),/invalid_request/);
  await assert.rejects(service().decide("","req-1",guards),/invalid_request/);
  await assert.rejects(service().decide("x".repeat(8193),"req-1",guards),/invalid_request/);
  await assert.rejects(service().decide("fixture","sk-fake",guards),/invalid_request/);
});
test("#283 server-owned policy and choice configuration is detached from caller mutation",async()=>{
  const choices:Choice[]=["incident","account","other"],autoChoices:Choice[]=["incident"];
  const policy={...def.policy,autoChoices},s=service({...def,choices,policy});
  choices[0]="other";autoChoices[0]="account";policy.threshold=1;
  assert.equal((await decide(s)).route,"auto");
});
