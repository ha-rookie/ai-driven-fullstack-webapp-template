import assert from "node:assert/strict";
import test from "node:test";
import {RuntimeConfigReader,toFeatureFlagSettingKey,type RuntimeEnvironment} from "../src/shared/runtime";
import {OperationModeGuard} from "../src/worker/http/operation-mode";
import type {OperationMode} from "../src/domain/operation-mode";
import {createAiOperationControl,type AiControlTool,type AiControlStage} from "../src/worker/authorization/ai-operation-control";
import type {ActorGrant,ActorGuardDependencies,ResolvedActor,ActorStatus} from "../src/worker/authorization/actor-guard";

const scopeId="workhub-company",target={scopeId,resourceId:"agent-approval-ref-fixture"};
const rename="example_resource.rename",classify="workhub.inquiry.classify";
const grants:readonly ActorGrant[]=[
  {scopeId,toolId:rename,action:"example_resource:write",mode:"write"},
  {scopeId,toolId:classify,action:"workhub.inquiry:classify",mode:"read"},
];
function fixture(environment:RuntimeEnvironment="local"){
  const settings:Record<string,string|undefined>={};
  let status:ActorStatus="active",consent=true,credential=true,expiresAt=2000,
    membership=true,resource=true,actorAvailable=true,egress=true,clientGrant=true,agentGrant=true;
  let mode:OperationMode="normal",modeFailure=false,actorFailure=false,actorReads=0,human=false;
  const deps:ActorGuardDependencies={
    now:()=>1000,audit:{write:()=>{}},
    resolveActor:async():Promise<ResolvedActor|null>=>{
      actorReads++;
      if(actorFailure)throw Error("private dependency");
      if(!actorAvailable)return null;
      if(human)return {type:"human",userId:"user-1",status:"active"};
      return {type:"agent",agentId:"agent-1",instanceId:"instance-1",clientId:"client-1",delegatedUserId:"user-1",
        status,instanceStatus:"active",userStatus:"active",clientStatus:"active",consentActive:consent,
        credentialActive:credential,expiresAt,clientGrants:clientGrant?grants:[],agentGrants:agentGrant?grants:[]};
    },
    loadMembership:async(userId,s)=>membership?{userId,scopeId:s,role:"employee"}:null,
    loadResourceAccess:async(_actor,input)=>({scopeId:input.scopeId,allowed:resource}),
    loadEgressGrants:async()=>egress?grants:[],
  };
  const operationMode=new OperationModeGuard({
    read:async()=>{
      if(modeFailure)throw Error("private mode failure");
      return {environment,mode,version:1,updatedAt:"2026-12-06T00:00:00.000Z",updatedBy:"fixture",reason:"fixture"};
    },
    update:async()=>{throw Error("not a mutation test");},
  },{environment,retryAfterSeconds:30});
  const control=createAiOperationControl({environment,config:new RuntimeConfigReader({settings}),operationMode});
  const check=(tool:AiControlTool,stage:AiControlStage,method=stage==="inspect"?"GET":"POST")=>{
    const path="/api/local/ai-control-fixture";
    return control.check(new Request("http://localhost"+path,{method}),tool,stage,target,deps,
      {requestId:"req-1",method,path});
  };
  return {check,settings,set:(key:string,value:string|undefined)=>{settings[toFeatureFlagSettingKey(environment,key)]=value;},
    state:{set status(v:ActorStatus){status=v;},set consent(v:boolean){consent=v;},set credential(v:boolean){credential=v;},
      set expiresAt(v:number){expiresAt=v;},set membership(v:boolean){membership=v;},set resource(v:boolean){resource=v;},
      set actorAvailable(v:boolean){actorAvailable=v;},set egress(v:boolean){egress=v;},set clientGrant(v:boolean){clientGrant=v;},
      set agentGrant(v:boolean){agentGrant=v;},set mode(v:OperationMode){mode=v;},set modeFailure(v:boolean){modeFailure=v;},
      set actorFailure(v:boolean){actorFailure=v;},set human(v:boolean){human=v;},get actorReads(){return actorReads;}}};
}
test("#282 Local/Test defaults retain existing synthetic paths; no remote activation",async()=>{
  for(const environment of ["local","test"] as const){
    const f=fixture(environment);
    for(const stage of ["start","execute","inspect","cleanup"] as const)assert.equal((await f.check(rename,stage)).allowed,true);
    for(const stage of ["start","provider_invoke","provider_publish"] as const)assert.equal((await f.check(classify,stage)).allowed,true);
  }
  for(const environment of ["preview","production"] as const){
    const f=fixture(environment);f.set("ai_global","true");
    assert.deepEqual(await f.check(rename,"start"),{allowed:false,reason:"unsupported"});
    assert.equal(f.state.actorReads,0);
  }
});
test("#282 global stop blocks new admission and effect boundaries but retains authorized cleanup",async()=>{
  const f=fixture();f.set("ai_global","false");
  for(const stage of ["start","execute"] as const)assert.deepEqual(await f.check(rename,stage),{allowed:false,reason:"global_disabled"});
  for(const stage of ["start","provider_invoke","provider_publish"] as const)
    assert.deepEqual(await f.check(classify,stage),{allowed:false,reason:"global_disabled"});
  assert.equal((await f.check(rename,"inspect")).allowed,true);
  assert.equal((await f.check(rename,"cleanup")).allowed,true);
  f.set("ai_global","true");assert.equal((await f.check(rename,"start")).allowed,true);
});
test("#282 tool and provider stops are isolated; deterministic entry remains independent of provider",async()=>{
  const f=fixture();f.set("ai_tool_example_rename","false");
  assert.deepEqual(await f.check(rename,"start"),{allowed:false,reason:"tool_disabled"});
  assert.deepEqual(await f.check(rename,"execute"),{allowed:false,reason:"tool_disabled"});
  assert.equal((await f.check(rename,"cleanup")).allowed,true);
  assert.equal((await f.check(classify,"provider_invoke")).allowed,true);
  f.set("ai_tool_example_rename","true");f.set("ai_provider_local_score","false");
  assert.equal((await f.check(rename,"execute")).allowed,true);
  assert.equal((await f.check(classify,"start")).allowed,true);
  for(const stage of ["provider_invoke","provider_publish"] as const)
    assert.deepEqual(await f.check(classify,stage),{allowed:false,reason:"provider_disabled"});
  f.set("ai_tool_inquiry_classify","false");
  assert.deepEqual(await f.check(classify,"start"),{allowed:false,reason:"tool_disabled"});
});
test("#282 rechecks current agent state and every existing authorization dimension",async()=>{
  for(const disable of [
    (f:ReturnType<typeof fixture>)=>{f.state.status="disabled";},
    (f:ReturnType<typeof fixture>)=>{f.state.status="revoked";},
    (f:ReturnType<typeof fixture>)=>{f.state.consent=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.credential=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.expiresAt=1000;},
    (f:ReturnType<typeof fixture>)=>{f.state.membership=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.resource=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.actorAvailable=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.egress=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.clientGrant=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.agentGrant=false;},
    (f:ReturnType<typeof fixture>)=>{f.state.human=true;},
  ]){
    const f=fixture();assert.equal((await f.check(rename,"start")).allowed,true);
    disable(f);assert.deepEqual(await f.check(rename,"execute"),{allowed:false,reason:"forbidden"});
    assert.deepEqual(await f.check(rename,"cleanup"),{allowed:false,reason:"forbidden"});
    assert.equal(f.state.actorReads,3);
  }
});
test("#282 same control object re-evaluates settings at admission, release and publication",async()=>{
  const f=fixture();assert.equal((await f.check(rename,"start")).allowed,true);
  f.set("ai_global","false");
  assert.deepEqual(await f.check(rename,"execute"),{allowed:false,reason:"global_disabled"});
  f.set("ai_global","true");assert.equal((await f.check(classify,"provider_invoke")).allowed,true);
  f.set("ai_provider_local_score","false");
  assert.deepEqual(await f.check(classify,"provider_publish"),{allowed:false,reason:"provider_disabled"});
  assert.equal(f.state.actorReads,4);
});
test("#282 operation mode remains authoritative even during cleanup",async()=>{
  const f=fixture();f.set("ai_global","false");f.state.mode="read-only";
  assert.equal((await f.check(rename,"inspect")).allowed,true);
  assert.deepEqual(await f.check(rename,"cleanup"),{allowed:false,reason:"operation_mode"});
  f.state.mode="maintenance";
  assert.deepEqual(await f.check(rename,"inspect"),{allowed:false,reason:"operation_mode"});
  f.state.modeFailure=true;f.state.mode="normal";
  assert.deepEqual(await f.check(rename,"start"),{allowed:false,reason:"operation_mode"});
});
test("#282 blank, invalid configuration and dependency errors fail closed; environment keys do not fall back",async()=>{
  const f=fixture();
  for(const value of ["","  ","yes","1"]){
    f.set("ai_global",value);assert.deepEqual(await f.check(rename,"start"),{allowed:false,reason:"unavailable"});
  }
  f.set("ai_global",undefined);
  f.settings.FEATURE_FLAG__PREVIEW__AI_GLOBAL="false";
  assert.equal((await f.check(rename,"start")).allowed,true);
  f.state.actorFailure=true;
  assert.deepEqual(await f.check(rename,"execute"),{allowed:false,reason:"unavailable"});
});
test("#282 unknown tools, stages and method combinations cannot use cleanup as a bypass",async()=>{
  const f=fixture();f.set("ai_global","false");
  assert.deepEqual(await f.check("unregistered" as unknown as AiControlTool,"start"),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(rename,"resume" as unknown as AiControlStage),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(rename,"provider_invoke"),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(classify,"inspect"),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(rename,"inspect","POST"),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(rename,"cleanup","GET"),{allowed:false,reason:"unsupported"});
  assert.deepEqual(await f.check(rename,"execute","GET"),{allowed:false,reason:"unsupported"});
  assert.equal(f.state.actorReads,0);
});
