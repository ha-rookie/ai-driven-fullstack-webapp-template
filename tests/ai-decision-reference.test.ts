import assert from "node:assert/strict";
import test from "node:test";
import {createAuditedDecisionService,DecisionAuditError} from "../src/server/ai/decision-audit";
import {createDecisionService,type DecisionProvider} from "../src/server/ai/decision";
import {createLocalInquiryProvider,inquiryDefinition,inquirySafetyRule,localInquiryProviderId,
  localInquiryModelId} from "../src/server/ai/local-inquiry-provider";
import {projectAiAuditTrace} from "../src/worker/audit/ai-trace";
import {toStructuredAuditRecord} from "../src/worker/audit/audit-logger";
import type {AuditActorIdentity,AuditEvent} from "../src/worker/audit/types";
import {handleLocalDecisionTriageApi,parseTriageInput} from "../src/worker/decision-triage-api";

const registry={[localInquiryProviderId]:createLocalInquiryProvider};
const config={provider:localInquiryProviderId,model:localInquiryModelId};
const actor={actorType:"agent",actorId:"agent-1",agentInstanceId:"instance-1",clientId:"client-1",
  delegatedUserId:"user-1"} as const satisfies AuditActorIdentity;
const ctx={requestId:"request-1",method:"POST",path:"/api/local/decision-triage"};
const meta={request:ctx,actor,scopeId:"workhub-company",resourceId:"agent-approval-ref-test",
  toolId:"workhub.inquiry.classify",operation:"workhub.inquiry:classify",now:()=>100,generateRunId:()=>"run-1"};
const text="障害 エラー 停止 接続できない fixture-private-input";
const guards={authorize:()=>true,rule:()=>inquirySafetyRule(text)};
test("#283 local input-dependent provider changes distribution and routes ambiguity to review",async()=>{
  const service=createDecisionService(inquiryDefinition,registry,config);
  const decide=(input:string)=>service.decide(input,"request-1",{authorize:()=>true,rule:()=>inquirySafetyRule(input)});
  const incident=await decide(text),billing=await decide("請求 支払 領収書 金額"),account=await decide("アカウント パスワード ログイン 認証");
  assert.deepEqual([incident.choice,billing.choice,account.choice],["incident","billing","account"]);
  for(const r of [incident,billing,account]){assert.equal(r.route,"auto");assert.equal(r.probability,0.85);}
  assert.equal((await decide("確認したい")).route,"human_review");
  assert.equal((await decide("請求 領収書 パスワード アカウント")).route,"human_review");
  const rule=await decide("全社員がログインできない");
  assert.equal(rule.route,"human_review");assert.equal(rule.source,"rule");assert.equal(rule.providerId,undefined);
  assert.deepEqual(await decide(text),incident);
});
test("#283 audit start and finish correlate safe classification metadata with existing actor and request",async()=>{
  const events:AuditEvent[]=[];
  const service=createAuditedDecisionService(inquiryDefinition,registry,config,{...meta,sink:{append:async e=>{events.push(e);}}});
  const result=await service.decide(text,guards);
  assert.equal(result.route,"auto");assert.equal(events.length,2);
  assert.deepEqual(events.map(e=>e.action),["ai.classification.start","ai.classification.finish"]);
  const records=events.map(e=>toStructuredAuditRecord(e,"2026-12-06T00:00:00.000Z"));
  for(const r of records){assert.equal(r.requestId,ctx.requestId);assert.equal(r.aiTrace?.runId,"run-1");assert.equal(r.aiTrace?.agentId,actor.actorId);}
  assert.deepEqual(records[1].aiTrace?.classification,{phase:"finish",decisionId:"workhub.inquiry.category",version:1,
    threshold:0.75,route:"auto",source:"provider",choice:"incident",probability:0.85});
  assert.equal(records[1].aiTrace?.providerId,localInquiryProviderId);
  assert.ok(!JSON.stringify(records).includes("fixture-private-input"));
  assert.ok(!JSON.stringify(records).includes("alternatives"));
});
test("#283 disabled provider yields correlated no_decision and deterministic rule remains available",async()=>{
  const events:AuditEvent[]=[];
  const service=createAuditedDecisionService(inquiryDefinition,registry,{}, {...meta,sink:{append:async e=>{events.push(e);}}});
  const r=await service.decide(text,guards);
  assert.equal(r.route,"no_decision");assert.equal(r.errorCategory,"not_configured");
  assert.equal(events[1].outcome,"failure");assert.equal(events[1].aiTrace?.classification?.route,"no_decision");
  const input="情報漏洩";
  assert.equal((await service.decide(input,{authorize:()=>true,rule:()=>inquirySafetyRule(input)})).route,"human_review");
});
test("#283 required audit failure prevents invocation or publication without retry",async()=>{
  let calls=0;
  const provider:DecisionProvider={decide:(r,s)=>{calls++;return createLocalInquiryProvider().decide(r,s);}};
  const registry={[localInquiryProviderId]:()=>provider};
  const before=createAuditedDecisionService(inquiryDefinition,registry,config,{...meta,sink:{append:async()=>{throw Error("private");}}});
  await assert.rejects(before.decide(text,guards),(e:unknown)=>e instanceof DecisionAuditError&&e.phase==="before_invocation");
  assert.equal(calls,0);
  const after=createAuditedDecisionService(inquiryDefinition,registry,config,{...meta,sink:{append:async e=>{
    if(e.action.endsWith(".finish"))throw Error("private");
  }}});
  await assert.rejects(after.decide(text,guards),(e:unknown)=>e instanceof DecisionAuditError&&e.phase==="result_unconfirmed");
  assert.equal(calls,1);
});
test("#283 authorization revoked before publication discards classification and audits rejection",async()=>{
  let checks=0;const events:AuditEvent[]=[];
  const service=createAuditedDecisionService(inquiryDefinition,registry,config,{...meta,sink:{append:async e=>{events.push(e);}}});
  const result=await service.decide(text,{authorize:()=>++checks===1,rule:guards.rule});
  assert.equal(result.route,"reject");assert.equal(result.choice,undefined);assert.equal(result.providerId,undefined);
  assert.equal(events[1].outcome,"failure");assert.equal(events[1].aiTrace?.classification?.route,"reject");
});
test("#283 classification trace validates bounded metadata, actor, stage and privacy",()=>{
  const base={stage:"classification",agentId:actor.actorId,agentInstanceId:actor.agentInstanceId,clientId:actor.clientId,
    delegatedUserId:actor.delegatedUserId,toolId:meta.toolId,operation:meta.operation,risk:"read",runId:"run-1",
    providerId:localInquiryProviderId,modelId:localInquiryModelId,latencyMs:1};
  const c={phase:"finish",decisionId:"workhub.inquiry.category",version:1,threshold:0.75,route:"auto",
    source:"provider",choice:"incident",probability:0.85,rawInput:"private text"};
  const trace=projectAiAuditTrace({...base,classification:c},actor,"success");
  assert.ok(trace);assert.ok(!JSON.stringify(trace).includes("private text"));
  for(const patch of [{probability:NaN},{threshold:2},{version:0},{choice:"sk-fake"},{source:"none"},{route:"reject"}]){
    assert.equal(projectAiAuditTrace({...base,classification:{...c,...patch}},actor,"success"),undefined);
  }
  assert.equal(projectAiAuditTrace({...base,risk:"write",classification:c},actor,"success"),undefined);
  assert.equal(projectAiAuditTrace({...base,stage:"decision",classification:c},actor,"success"),undefined);
  assert.equal(projectAiAuditTrace({...base,classification:c},{...actor,actorId:"other"},"success"),undefined);
});
test("#283 triage body is exact, bounded and does not accept caller policy/identity",()=>{
  const input={scopeId:meta.scopeId,resourceId:meta.resourceId,text};
  assert.deepEqual(parseTriageInput(input),input);
  for(const invalid of [{...input,provider:"fake"},{...input,correlationId:"client"},{...input,threshold:0},
    {...input,resourceId:"other"},{...input,scopeId:"foreign"},{...input,text:""},{...input,text:"x".repeat(8193)}])
    assert.equal(parseTriageInput(invalid),null);
});
test("#283 local endpoint fails closed before database access for invalid runtime and mixed credentials",async()=>{
  const DB={prepare(){throw Error("must not access D1");}} as unknown as D1Database;
  const audit={write:()=>{}},url="http://localhost"+ctx.path;
  for(const env of [{RUNTIME_ENVIRONMENT:"preview"},{RUNTIME_ENVIRONMENT:"invalid"},{WORKHUB_DEMO_MODE:"false"}]){
    const r=await handleLocalDecisionTriageApi(new Request(url,{method:"POST"}),{DB,...env},ctx,audit);
    assert.equal(r?.status,404);
  }
  assert.equal((await handleLocalDecisionTriageApi(new Request("https://example.invalid"+ctx.path,{method:"POST"}),{DB},ctx,audit))?.status,404);
  assert.equal((await handleLocalDecisionTriageApi(new Request(url,{method:"POST",headers:{cookie:"fixture",authorization:"Bearer fixture"}}),{DB},ctx,audit))?.status,403);
  assert.equal((await handleLocalDecisionTriageApi(new Request(url+"?provider=other",{method:"POST"}),{DB},ctx,audit))?.status,400);
});

test("#282 provider stop before publication discards score and audits no_decision",async()=>{
  const events:AuditEvent[]=[];
  const service=createAuditedDecisionService(inquiryDefinition,registry,config,{
    ...meta,sink:{append:async e=>{events.push(e);}},authorizeProviderPublication:async()=>false});
  const result=await service.decide(text,guards);
  assert.equal(result.route,"no_decision");assert.equal(result.choice,undefined);
  assert.equal(result.probability,undefined);assert.equal(result.errorCategory,"unavailable");
  assert.equal(events[1].outcome,"failure");
  assert.equal(events[1].aiTrace?.classification?.route,"no_decision");
  assert.equal(events[1].aiTrace?.classification?.choice,undefined);
  assert.ok(!JSON.stringify(events).includes(text));
});
