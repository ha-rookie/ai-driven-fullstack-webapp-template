import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ConsoleAuditLogger, D1DurableAuditStore, projectAiAuditTrace, toStructuredAuditRecord,
  type AiAuditTrace, type AuditEvent, type AuditActorIdentity } from "../src/worker/audit";
import { AgentApprovalService, InMemoryAgentApprovalStore, authorizeActorAction,
  type ActorActionDefinition,type ActorGrant,type ActorGuardDependencies,type ResolvedActor } from "../src/worker/authorization";
import { InMemoryWorkflowStore } from "../src/worker/workflow/in-memory-store";

const identity={actorType:"agent",actorId:"agent-a",agentInstanceId:"instance-a",
  clientId:"client-a",delegatedUserId:"user-a"} as const satisfies AuditActorIdentity;
const trace:AiAuditTrace={stage:"provider",agentId:"agent-a",agentInstanceId:"instance-a",clientId:"client-a",
  delegatedUserId:"user-a",toolId:"record.update",operation:"record:write",risk:"write",
  providerId:"configured-provider",modelId:"configured-model",taskId:"task-a",runId:"run-a",
  latencyMs:42,inputUnits:5,outputUnits:3};
const event:AuditEvent={requestId:"req-a",method:"POST",path:"/local",category:"system",
  action:"ai.provider",outcome:"success",actorId:"agent-a",actorIdentity:identity,aiTrace:trace};
const timestamp="2026-12-06T00:00:00.000Z";

test("#280 explicit AI trace projection drops raw content and never invokes unknown accessors",()=>{
  const raw={...trace,prompt:"PRIVATE_PROMPT",input:"PRIVATE_INPUT",output:"PRIVATE_OUTPUT",
    token:"PRIVATE_TOKEN",email:"person@example.invalid",rawResponse:{body:"PRIVATE_RAW"}};
  Object.defineProperty(raw,"secret",{enumerable:true,get(){throw Error("unexpected getter");}});
  const lines:string[]=[];
  new ConsoleAuditLogger(s=>lines.push(s),()=>new Date(timestamp)).write({...event,reason:"PRIVATE_REASON",aiTrace:raw});
  const r=JSON.parse(lines[0]);
  assert.deepEqual(r.aiTrace,trace);
  assert.equal(r.reason,undefined);
  assert.ok(!lines[0].includes("PRIVATE_"));assert.ok(!lines[0].includes("example.invalid"));
});
test("#280 malformed and mismatched actor trace fails closed without inventing identity",()=>{
  for(const raw of [{...trace,agentId:"other"},{...trace,modelId:"sk_live_fixture"},
    {...trace,runId:"person@example.invalid"},{...trace,latencyMs:-1},
    {...trace,providerId:undefined},{...trace,errorCategory:"timeout"},
    {...trace,approvalId:"p",approverId:"user-a"},{...trace,taskId:"x".repeat(129)}])
    assert.equal(projectAiAuditTrace(raw,identity,"success"),undefined);
  assert.equal(projectAiAuditTrace(trace,undefined,"success"),undefined);
  assert.equal(toStructuredAuditRecord({...event,actorId:"wrong"},timestamp).aiTrace,undefined);
  assert.equal(projectAiAuditTrace({...trace,stage:"decision",approvalId:"p",approverId:"reviewer-a",
    approvalOutcome:"approved"},identity,"success"),undefined);
  assert.equal(projectAiAuditTrace({...trace,errorCategory:"raw private error"},identity,"failure"),undefined);
  assert.equal(projectAiAuditTrace({...trace,errorCategory:"timeout"},identity,"failure")?.errorCategory,"timeout");
});
const action:ActorActionDefinition={toolId:"record.update",action:"record:write",mode:"write",
  userPolicy:{"record:write":["editor"]}};
const humanDecision:ActorActionDefinition={toolId:"record.decide",action:"record:approve",mode:"write",
  userPolicy:{"record:approve":["reviewer"]}};
const grant:ActorGrant={scopeId:"scope-a",toolId:action.toolId,action:action.action,mode:"write"};
const agent={type:"agent",agentId:"agent-a",instanceId:"instance-a",clientId:"client-a",delegatedUserId:"user-a",
  status:"active",instanceStatus:"active",userStatus:"active",clientStatus:"active",consentActive:true,
  credentialActive:true,expiresAt:100000,clientGrants:[grant],agentGrants:[grant]} as const satisfies ResolvedActor;
const ctx={requestId:"req-a",method:"POST",path:"/local-approval"};
const command={scopeId:"scope-a",resourceId:"record-a",expectedTargetVersion:1,paramsJson:'{"value":42}',reason:"PRIVATE_APPROVAL"};
function fixture(){
  let actor:ResolvedActor=agent,now=1000,ids=0,version=1,uncertain=false;
  const events:AuditEvent[]=[];
  const deps:ActorGuardDependencies={resolveActor:async()=>actor,now:()=>now,
    loadMembership:async(userId,scopeId)=>({userId,scopeId,role:userId==="user-a"?"editor":"reviewer"}),
    loadResourceAccess:async(_actor,target)=>({scopeId:target.scopeId,allowed:true}),
    loadEgressGrants:async()=>[grant],audit:{write:e=>{events.push(e);}}};
  const service=new AgentApprovalService({environment:"test",definition:{risk:"write",policyVersion:1,action,
    humanDecision,validateParams:()=>true},store:new InMemoryAgentApprovalStore(),workflowStore:new InMemoryWorkflowStore(),
    mutationGate:{assertMutationAllowed:()=>{}},now:()=>now,generateId:()=>"id-"+(++ids),ttlMs:2000,
    resolveApprover:async()=>"reviewer-a",loadTargetVersion:async()=>version,
    execute:async()=>{if(uncertain)throw Error("PRIVATE_DOWNSTREAM");version++;}});
  return {events,deps,service,human:()=>{actor={type:"human",userId:"reviewer-a",status:"active"};},
    agent:()=>{actor=agent;},revoke:()=>{actor={...agent,consentActive:false};},
    time:(t:number)=>{now=t;},uncertain:()=>{uncertain=true;}};
}
test("#280 actual Actor Guard produces trusted tool and failure trace, not client metadata",async()=>{
  const f=fixture();
  const input={scopeId:command.scopeId,resourceId:command.resourceId};
  assert.equal((await authorizeActorAction(input,action,f.deps,ctx)).allowed,true);
  f.revoke();assert.equal((await authorizeActorAction(input,action,f.deps,ctx)).allowed,false);
  const records=f.events.map(e=>toStructuredAuditRecord(e,timestamp));
  assert.equal(records[0].aiTrace?.stage,"authorization");
  assert.equal(records[0].aiTrace?.toolId,action.toolId);
  assert.equal(records[0].aiTrace?.risk,undefined); // write mode is not a risk classification
  assert.equal(records[1].aiTrace?.errorCategory,"identity_inactive");
  assert.equal(records[1].outcome,"failure");
  assert.equal(records[1].aiTrace?.clientId,"client-a");
  assert.equal(records[1].aiTrace?.providerId,undefined);
});
test("#280 actual proposal, human decision, execution and rejected preflight correlate across requests",async()=>{
  const f=fixture();const p=await f.service.propose(command,f.deps,ctx);
  await assert.rejects(f.service.execute(p.id,p.revision,f.deps,{...ctx,requestId:"req-denied"}),/approval_required/);
  f.human();const a=await f.service.decide(p.id,p.revision,"approve",f.deps,{...ctx,requestId:"req-human"});
  f.agent();await f.service.execute(p.id,a.revision,f.deps,{...ctx,requestId:"req-exec"});
  const records=f.events.map(e=>toStructuredAuditRecord(e,timestamp)).filter(e=>e.aiTrace?.approvalId===p.id);
  assert.equal(records.length,4);
  assert.deepEqual(records.map(e=>e.aiTrace?.stage),["proposal","execution","decision","execution"]);
  assert.deepEqual(records.map(e=>e.actorIdentity?.actorType),["agent","agent","human","agent"]);
  assert.deepEqual(records.map(e=>e.requestId),["req-a","req-denied","req-human","req-exec"]);
  assert.equal(records[1].aiTrace?.errorCategory,"approval_required");
  assert.equal(records[2].aiTrace?.approverId,"reviewer-a");
  assert.equal(records[2].aiTrace?.agentId,"agent-a");
  assert.equal(records[3].aiTrace?.approvalOutcome,"approved");
  assert.ok(records.every(e=>e.aiTrace?.clientId==="client-a"&&e.aiTrace?.delegatedUserId==="user-a"));
  assert.ok(!JSON.stringify(records).includes("PRIVATE_APPROVAL"));
  assert.ok(!JSON.stringify(records).includes("paramsJson"));
});
test("#280 actual negative decision and execution uncertainty retain controlled categories",async()=>{
  const f=fixture();const p=await f.service.propose(command,f.deps,ctx);f.human();
  const r=await f.service.decide(p.id,p.revision,"reject",f.deps,ctx);
  assert.equal(r.state,"rejected");
  assert.equal(toStructuredAuditRecord(f.events.at(-1)!,timestamp).aiTrace?.approvalOutcome,"rejected");
  f.agent();const q=await f.service.propose(command,f.deps,ctx);f.human();
  await assert.rejects(f.service.decide(q.id,q.revision-1,"approve",f.deps,ctx),/conflict/);
  assert.equal(toStructuredAuditRecord(f.events.at(-1)!,timestamp).aiTrace?.errorCategory,"conflict");
  const a=await f.service.decide(q.id,q.revision,"approve",f.deps,ctx);f.agent();f.uncertain();
  await assert.rejects(f.service.execute(q.id,a.revision,f.deps,ctx),/execution_unknown/);
  const e=toStructuredAuditRecord(f.events.at(-1)!,timestamp);
  assert.equal(e.aiTrace?.errorCategory,"execution_unknown");
  assert.ok(!JSON.stringify(e).includes("PRIVATE_DOWNSTREAM"));
});
test("#280 existing durable audit SQL and hash roundtrip preserve bounded trace without content or new store",async()=>{
  const sqlite=new DatabaseSync(":memory:");
  try{
    sqlite.exec(readFileSync("migrations/0016_durable_audit_storage.sql","utf8"));
    const db={prepare(sql:string){const s=sqlite.prepare(sql);return {bind(...args:SQLInputValue[]){
      return {run:async()=>({meta:{changes:Number(s.run(...args).changes)}}),
        all:async()=>({results:s.all(...args)})};}};}} as unknown as D1Database;
    let n=0;
    const store=new D1DurableAuditStore({db,environment:"test",clock:{now:()=>new Date(timestamp)},
      idGenerator:{generate:()=>"id-"+(++n)}});
    const extra={...trace,output:"PRIVATE_OUTPUT",token:"PRIVATE_TOKEN"};
    await store.append({...event,aiTrace:extra,reason:"PRIVATE_REASON"});
    const result=await store.search({requestId:"req-a",limit:10});
    assert.equal(result.items.length,1);assert.deepEqual(result.items[0].record.aiTrace,trace);
    assert.ok(!JSON.stringify(result).includes("PRIVATE_"));
    const other=new D1DurableAuditStore({db,environment:"local"});
    assert.equal((await other.search()).items.length,0);
    sqlite.exec("UPDATE durable_audit_events SET record_json='{}'");
    await assert.rejects(store.search(),/integrity/i);
  }finally{sqlite.close();}
});
