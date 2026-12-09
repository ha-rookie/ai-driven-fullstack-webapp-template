import {D1OperationModeStore} from "../../infrastructure/d1-operation-mode-store";
import {
  createEnvironmentFeatureFlagProvider,defineFeatureFlags,toFeatureFlagSettingKey,
  RuntimeConfigReader,type RuntimeEnvironment,
} from "../../shared/runtime";
import {authorizeActorAction,type ActorActionDefinition,type ActorGuardDependencies,type ActorResourceInput} from "./actor-guard";
import type {AuditActorIdentity,RequestContext} from "../audit/types";
import type {OperationModeGuard} from "../http/operation-mode";

export const travelSearchAction:ActorActionDefinition={toolId:"workhub.travel.search",action:"workhub.travel:search",mode:"read",
  userPolicy:{"workhub.travel:search":["newcomer","employee","manager","accounting","corporate","system_admin"]}};
export const travelDraftAction:ActorActionDefinition={toolId:"workhub.travel.createDraft",action:"workhub.travel:createDraft",mode:"write",
  userPolicy:{"workhub.travel:createDraft":["employee"]}};
export const AI_CONTROL_TOOLS=["example_resource.rename","workhub.inquiry.classify","workhub.travel.search","workhub.travel.createDraft"] as const;
export type AiControlTool=typeof AI_CONTROL_TOOLS[number];
export const AI_CONTROL_STAGES=["start","execute","provider_invoke","provider_publish","inspect","cleanup"] as const;
export type AiControlStage=typeof AI_CONTROL_STAGES[number];
const flags=defineFeatureFlags({
  ai_global:{defaultValue:true},
  ai_tool_example_rename:{defaultValue:true},
  ai_tool_inquiry_classify:{defaultValue:true},
  ai_provider_local_score:{defaultValue:true},
  ai_tool_travel_search:{defaultValue:true},
  ai_tool_travel_draft:{defaultValue:true},
});
type FlagKey=keyof typeof flags;
const tools:Readonly<Record<AiControlTool,{readonly definition:ActorActionDefinition;readonly flag:FlagKey;
  readonly stages:readonly AiControlStage[];readonly provider?:FlagKey}>>={
  "example_resource.rename":{
    definition:{toolId:"example_resource.rename",action:"example_resource:write",mode:"write",
      userPolicy:{"example_resource:write":["employee"]}},
    flag:"ai_tool_example_rename",stages:["start","execute","inspect","cleanup"],
  },
  "workhub.travel.search":{definition:travelSearchAction,flag:"ai_tool_travel_search",stages:["start"]},
  "workhub.travel.createDraft":{definition:travelDraftAction,flag:"ai_tool_travel_draft",stages:["start"]},
  "workhub.inquiry.classify":{
    definition:{toolId:"workhub.inquiry.classify",action:"workhub.inquiry:classify",mode:"read",
      userPolicy:{"workhub.inquiry:classify":["employee"]}},
    flag:"ai_tool_inquiry_classify",provider:"ai_provider_local_score",
    stages:["start","provider_invoke","provider_publish"],
  },
};
type AgentIdentity=Extract<AuditActorIdentity,{actorType:"agent"}>;
export type AiControlDenyReason="unsupported"|"forbidden"|"global_disabled"|"tool_disabled"|
  "provider_disabled"|"operation_mode"|"unavailable";
export type AiControlDecision=
  |{readonly allowed:true;readonly actor:AgentIdentity}
  |{readonly allowed:false;readonly reason:AiControlDenyReason};
export interface AiOperationControlOptions{
  readonly environment:RuntimeEnvironment;
  readonly config:RuntimeConfigReader;
  readonly operationMode:Pick<OperationModeGuard,"check">;
}
/**
 * Local/Test composition only. Never accept tool/stage from a client.
 * A successful check is not a grant or lease; repeat at each actual boundary.
 * Callers retain existing authorization, approval, CAS and mutation guards.
 */
export function createAiOperationControl(options:AiOperationControlOptions){
  const {environment,config,operationMode}=options;
  const provider=createEnvironmentFeatureFlagProvider({environment,config,definitions:flags});
  const denied=(reason:AiControlDenyReason):AiControlDecision=>({allowed:false,reason});
  const enabled=(key:FlagKey):boolean=>{
    // The shared provider treats blank as missing. For a stop boundary, an
    // explicitly blank setting must not silently inherit a true Local default.
    const raw=config.optionalSetting(toFeatureFlagSettingKey(environment,key));
    if(raw!==undefined&&raw.trim()==="")throw Error("invalid AI control setting");
    return provider.isEnabled(key);
  };
  return {
    async check(request:Request,tool:AiControlTool,stage:AiControlStage,target:ActorResourceInput,
      deps:ActorGuardDependencies,ctx:RequestContext):Promise<AiControlDecision>{
      if(environment!=="local"&&environment!=="test")return denied("unsupported");
      if(!Object.hasOwn(tools,tool)||!AI_CONTROL_STAGES.includes(stage))return denied("unsupported");
      const registered=tools[tool];
      if(!registered.stages.includes(stage)||
        (stage==="inspect"?request.method!=="GET":request.method!=="POST"))return denied("unsupported");
      try{
        // Current state must be authoritative even for inspection/cleanup.
        const auth=await authorizeActorAction(target,registered.definition,deps,ctx);
        if(!auth.allowed||auth.actor.actorType!=="agent")return denied("forbidden");
        if(!(await operationMode.check(request)).allowed)return denied("operation_mode");
        // Stopping AI does not prevent an otherwise authorized task cleanup.
        if(stage!=="inspect"&&stage!=="cleanup"){
          if(!enabled("ai_global"))return denied("global_disabled");
          if(!enabled(registered.flag))return denied("tool_disabled");
          if(stage==="provider_invoke"||stage==="provider_publish"){
            if(!registered.provider||!enabled(registered.provider))return denied("provider_disabled");
          }
        }
        return {allowed:true,actor:auth.actor};
      }catch{return denied("unavailable");}
    },
  };
}

/** Trusted service hook; the existing service still owns authorization and CAS. */
export type AiEffectGate=(target:ActorResourceInput,stage:"start"|"execute",
  actor:AgentIdentity,deps:ActorGuardDependencies,ctx:RequestContext)=>Promise<void>;
export const sameAiAgent=(a:AgentIdentity,b:AgentIdentity)=>
  a.actorId===b.actorId&&a.agentInstanceId===b.agentInstanceId&&a.clientId===b.clientId&&a.delegatedUserId===b.delegatedUserId;

/** Read only fixed known settings from trusted Worker bindings, never secrets or request fields. */
export function createLocalAiBoundary(env:{DB:D1Database},operationMode:Pick<OperationModeGuard,"check">,request:Request){
  return {
    async check(tool:AiControlTool,stage:AiControlStage,target:ActorResourceInput,deps:ActorGuardDependencies,ctx:RequestContext){
      const settings:Record<string,string|undefined>={};
      for(const flag of Object.keys(flags)){
        const key=toFeatureFlagSettingKey("local",flag),value:unknown=Reflect.get(env,key);
        if(value!==undefined)settings[key]=typeof value==="string"?value:"invalid";
      }
      const decision=await createAiOperationControl({environment:"local",config:new RuntimeConfigReader({settings}),operationMode})
        .check(request,tool,stage,target,deps,ctx);
      if(!decision.allowed||stage==="inspect"||stage==="cleanup")return decision;
      try{
        const state=await new D1OperationModeStore(env.DB,"local").readAiControl();
        if(!state.global)return {allowed:false as const,reason:"global_disabled" as const};
        if((tool==="example_resource.rename"&&!state.rename)||(tool==="workhub.inquiry.classify"&&!state.triage))
          return {allowed:false as const,reason:"tool_disabled" as const};
        if((stage==="provider_invoke"||stage==="provider_publish")&&!state.provider)
          return {allowed:false as const,reason:"provider_disabled" as const};
        return decision;
      }catch{return {allowed:false as const,reason:"unavailable" as const};}
    },
  };
}
