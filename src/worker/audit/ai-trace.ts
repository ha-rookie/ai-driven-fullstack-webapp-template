import type { AuditActorIdentity, AuditOutcome } from "./types";

export const AI_AUDIT_ERRORS = [
  "invalid_input","invalid_action","identity_unavailable","identity_inactive",
  "client_scope_denied","actor_capability_denied","egress_denied","membership_denied",
  "resource_denied","role_denied","admin_denied","forbidden","not_found","conflict",
  "approval_required","expired","stale_target","execution_unknown","dependency_failure",
  "not_configured","invalid_request","unauthorized","rate_limited","timeout","unavailable",
  "invalid_response"
] as const;
export type AiAuditErrorCategory = typeof AI_AUDIT_ERRORS[number];

/** Server-owned audit metadata only. Provider/model are registered aliases;
 * task/run IDs are issued by the application, never copied from prompts,
 * provider payloads, credentials, or client-supplied correlation fields. */
export interface AiClassificationTrace {
  readonly phase:"start"|"finish";
  readonly decisionId:string;
  readonly version:number;
  readonly threshold:number;
  readonly route?:"auto"|"human_review"|"no_decision"|"reject";
  readonly source?:"rule"|"provider"|"none";
  readonly choice?:string;
  readonly probability?:number;
}
export interface AiAuditTrace {
  readonly stage:"tool_call"|"authorization"|"proposal"|"decision"|"execution"|"provider"|"task"|"classification";
  readonly agentId:string;
  readonly agentInstanceId:string;
  readonly clientId:string;
  readonly delegatedUserId:string;
  readonly toolId:string;
  readonly operation:string;
  readonly risk?:"read"|"write"|"approval"|"destructive";
  readonly approvalId?:string;
  readonly approverId?:string;
  readonly approvalOutcome?:"pending"|"approved"|"rejected"|"revision_required"|"expired";
  readonly providerId?:string;
  readonly modelId?:string;
  readonly taskId?:string;
  readonly runId?:string;
  readonly errorCategory?:AiAuditErrorCategory;
  readonly latencyMs?:number;
  readonly inputUnits?:number;
  readonly outputUnits?:number;
  readonly classification?:AiClassificationTrace;
}
const errors=new Set<string>(AI_AUDIT_ERRORS);
export function isAiAuditErrorCategory(value:unknown):value is AiAuditErrorCategory {
  return typeof value==="string"&&errors.has(value);
}
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9._:-]{1,128}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const enumOf=<T extends string>(v:unknown,allowed:readonly T[]):v is T=>
  typeof v==="string"&&allowed.includes(v as T);
const boundedInt=(v:unknown,max:number):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0&&v<=max;

/** Detached, flat allowlist projection shared by console and durable Audit.
 * Invalid recognized metadata drops the trace rather than guessing. Extra
 * properties are ignored without invoking getters, including raw payloads.
 * Shape validation is not proof of provenance or a general secret detector. */
export function projectAiAuditTrace(raw:unknown,actor:AuditActorIdentity|undefined,outcome:AuditOutcome):AiAuditTrace|undefined {
  if(!raw||typeof raw!=="object"||!actor)return undefined;
  try{
    const proto=Object.getPrototypeOf(raw);
    if(proto!==Object.prototype&&proto!==null)return undefined;
    const get=(key:string):unknown=>{
      const d=Object.getOwnPropertyDescriptor(raw,key);
      if(d&&!Object.hasOwn(d,"value"))throw new TypeError("invalid trace");
      return d?.value;
    };
    const stage=get("stage"),agentId=get("agentId"),agentInstanceId=get("agentInstanceId"),
      clientId=get("clientId"),delegatedUserId=get("delegatedUserId"),toolId=get("toolId"),operation=get("operation");
    if(!enumOf(stage,["tool_call","authorization","proposal","decision","execution","provider","task","classification"] as const)||
      !id(agentId)||!id(agentInstanceId)||!id(clientId)||!id(delegatedUserId)||!id(toolId)||!id(operation))return undefined;
    const approvalId=get("approvalId"),approverId=get("approverId"),approvalOutcome=get("approvalOutcome"),
      risk=get("risk"),providerId=get("providerId"),modelId=get("modelId"),taskId=get("taskId"),runId=get("runId"),
      errorCategory=get("errorCategory"),latencyMs=get("latencyMs"),inputUnits=get("inputUnits"),outputUnits=get("outputUnits");
    if([approvalId,approverId,providerId,modelId,taskId,runId].some(v=>v!==undefined&&!id(v)))return undefined;
    if(stage==="tool_call"&&[approvalId,approverId,approvalOutcome,providerId,modelId,taskId,runId].some(v=>v!==undefined))return undefined;
    if(stage==="task"&&(!id(taskId)||!id(runId)))return undefined;
    if((providerId===undefined)!==(modelId===undefined)||
      (approvalId===undefined)!==(approverId===undefined)||
      (approvalOutcome!==undefined&&approvalId===undefined)||
      (approvalId!==undefined&&approverId===delegatedUserId))return undefined;
    if(risk!==undefined&&!enumOf(risk,["read","write","approval","destructive"] as const))return undefined;
    if(approvalOutcome!==undefined&&!enumOf(approvalOutcome,["pending","approved","rejected","revision_required","expired"] as const))return undefined;
    if(outcome==="failure"?!isAiAuditErrorCategory(errorCategory):errorCategory!==undefined)return undefined;
    if(latencyMs!==undefined&&!boundedInt(latencyMs,86400000))return undefined;
    if([inputUnits,outputUnits].some(v=>v!==undefined&&!boundedInt(v,1000000000)))return undefined;
    if(stage==="proposal"||stage==="decision"||stage==="execution"){
      if(!id(approvalId)||!id(approverId)||risk===undefined)return undefined;
      if(outcome==="success"&&(
        stage==="proposal"&&approvalOutcome!=="pending"||
        stage==="decision"&&!enumOf(approvalOutcome,["approved","rejected","revision_required"] as const)||
        stage==="execution"&&approvalOutcome!=="approved"))return undefined;
    }
    const classification=get("classification");
    let classificationView:AiClassificationTrace|undefined;
    if(stage==="classification"){
      if(!id(runId)||risk===undefined||!classification||typeof classification!=="object"||
        (Object.getPrototypeOf(classification)!==Object.prototype&&Object.getPrototypeOf(classification)!==null)||
        approvalId!==undefined||approverId!==undefined||approvalOutcome!==undefined)return undefined;
      const field=(key:string):unknown=>{
        const d=Object.getOwnPropertyDescriptor(classification,key);
        if(d&&!Object.hasOwn(d,"value"))throw new TypeError("invalid classification trace");
        return d?.value;
      };
      const phase=field("phase"),decisionId=field("decisionId"),version=field("version"),threshold=field("threshold"),
        route=field("route"),source=field("source"),choice=field("choice"),probability=field("probability");
      const fraction=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>=0&&v<=1;
      if(!enumOf(phase,["start","finish"] as const)||!id(decisionId)||!boundedInt(version,2147483647)||
        version===0||!fraction(threshold))return undefined;
      if(phase==="start"){
        if(outcome!=="success"||[route,source,choice,probability,providerId,modelId,latencyMs].some(v=>v!==undefined))return undefined;
      }else{
        if(!enumOf(route,["auto","human_review","no_decision","reject"] as const)||
          !enumOf(source,["rule","provider","none"] as const)||
          latencyMs===undefined||
          (choice!==undefined&&!id(choice))||(probability!==undefined&&!fraction(probability))||
          (probability!==undefined&&choice===undefined)||
          (route==="auto"&&(risk!=="read"||choice===undefined))||
          (source==="provider"&&(!id(providerId)||!id(modelId)||!id(choice)||!fraction(probability)||
            (route!=="auto"&&route!=="human_review")))||
          (source==="rule"&&(providerId!==undefined||probability!==undefined||route==="no_decision"))||
          (source==="none"&&(choice!==undefined||probability!==undefined||route!=="no_decision"))||
          ((route==="reject"||route==="no_decision")!== (outcome==="failure")))return undefined;
      }
      classificationView={phase,decisionId,version,threshold,
        ...(route!==undefined?{route:route as AiClassificationTrace["route"]}:{}),
        ...(source!==undefined?{source:source as AiClassificationTrace["source"]}:{}),
        ...(id(choice)?{choice}:{}),...(fraction(probability)?{probability}:{})};
    }else if(classification!==undefined)return undefined;
    if(stage==="decision"){
      if(actor.actorType!=="human"||actor.actorId!==approverId)return undefined;
    }else{
      if(actor.actorType!=="agent"||actor.actorId!==agentId||actor.agentInstanceId!==agentInstanceId||
        actor.clientId!==clientId||actor.delegatedUserId!==delegatedUserId)return undefined;
    }
    return {stage,agentId,agentInstanceId,clientId,delegatedUserId,toolId,operation,
      ...(id(approvalId)?{approvalId}:{}),...(id(approverId)?{approverId}:{}),
      ...(approvalOutcome!==undefined?{approvalOutcome:approvalOutcome as AiAuditTrace["approvalOutcome"]}:{}),
      ...(risk!==undefined?{risk:risk as AiAuditTrace["risk"]}:{}),
      ...(id(providerId)&&id(modelId)?{providerId,modelId}:{}),
      ...(id(taskId)?{taskId}:{}),...(id(runId)?{runId}:{}),
      ...(isAiAuditErrorCategory(errorCategory)?{errorCategory}:{}),
      ...(boundedInt(latencyMs,86400000)?{latencyMs}:{}),
      ...(boundedInt(inputUnits,1000000000)?{inputUnits}:{}),
      ...(boundedInt(outputUnits,1000000000)?{outputUnits}:{}),
      ...(classificationView?{classification:classificationView}:{})};
  }catch{return undefined;}
}
