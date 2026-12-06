import {createDecisionService,type DecisionDefinition,type DecisionProviderConfig,
  type DecisionProviderRegistry,type DecisionResult,type DecisionGuards} from "./decision";
import {projectAiAuditTrace,type AiAuditTrace,type AiClassificationTrace} from "../../worker/audit/ai-trace";
import type {AuditActorIdentity,AuditEvent,RequestContext} from "../../worker/audit/types";
import type {DurableAuditSink} from "../../worker/audit/durable-audit-store";

export interface DecisionAuditContext {
  readonly sink:DurableAuditSink;
  readonly request:RequestContext;
  readonly actor:Extract<AuditActorIdentity,{actorType:"agent"}>;
  readonly scopeId:string;readonly resourceId:string;
  readonly toolId:string;readonly operation:string;
  readonly now?:()=>number;readonly generateRunId?:()=>string;
  readonly authorizeProviderPublication?:()=>Promise<boolean>;
}
export class DecisionAuditError extends Error {
  constructor(readonly phase:"before_invocation"|"result_unconfirmed"){
    super("Decision audit "+phase);this.name="DecisionAuditError";
  }
}
/** Trusted server caller has already authenticated/authorized the actor.
 * Mandatory guard repeats the current authorization; a result is not a grant. */
export function createAuditedDecisionService<C extends string>(definition:DecisionDefinition<C>,
  registry:DecisionProviderRegistry,config:DecisionProviderConfig,context:DecisionAuditContext){
  const service=createDecisionService(definition,registry,config);
  const d={decisionId:definition.decisionId,version:definition.version,threshold:definition.policy.threshold};
  const actor={...context.actor},request={...context.request},risk=definition.policy.risk;
  const {sink,scopeId,resourceId,toolId,operation}=context;
  const now=context.now??Date.now,generate=context.generateRunId??(()=>crypto.randomUUID());
  const validId=(v:string)=>/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(v)&&
    !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
  return {async decide(input:string,guards:DecisionGuards<C>):Promise<DecisionResult<C>>{
    const runId=generate(),started=now();
    const base={stage:"classification" as const,agentId:actor.actorId,agentInstanceId:actor.agentInstanceId,
      clientId:actor.clientId,delegatedUserId:actor.delegatedUserId,toolId,operation,risk,runId};
    const event={...request,category:"system" as const,actorId:actor.actorId,actorIdentity:actor,
      scopeId,resourceType:"decision_reference",resourceId};
    async function append(phase:"start"|"finish",classification:AiClassificationTrace,extra:Partial<AiAuditTrace>,
      outcome:AuditEvent["outcome"]){
      const errorPhase=phase==="start"?"before_invocation":"result_unconfirmed";
      try{
        const trace=projectAiAuditTrace({...base,...extra,classification},actor,outcome);
        if(!trace||![scopeId,resourceId,request.requestId].every(validId))throw Error("invalid decision audit");
        await sink.append({...event,action:"ai.classification."+phase,outcome,aiTrace:trace});
      }catch{throw new DecisionAuditError(errorPhase);}
    }
    await append("start",{phase:"start",...d},{},"success");
    let result:DecisionResult<C>;
    try{
      result=await service.decide(input,request.requestId,guards);
      // A revoked grant after scoring must not publish even a read recommendation.
      if(await guards.authorize()!==true)result={...d,correlationId:request.requestId,
        route:"reject",source:"rule",errorCategory:"unauthorized"};
      else if(result.source==="provider"&&context.authorizeProviderPublication&&!(await context.authorizeProviderPublication()))
        result={...d,correlationId:request.requestId,route:"no_decision",source:"none",errorCategory:"unavailable"};
    }catch{
      result={...d,correlationId:request.requestId,route:"no_decision",source:"none",errorCategory:"unavailable"};
    }
    const elapsed=now()-started,latencyMs=Number.isSafeInteger(elapsed)&&elapsed>=0&&elapsed<=86400000?elapsed:0;
    const failed=result.route==="reject"||result.route==="no_decision";
    await append("finish",{phase:"finish",...d,route:result.route,source:result.source,
      ...(result.choice!==undefined?{choice:result.choice}:{}),
      ...(result.probability!==undefined?{probability:result.probability}:{})},
    {latencyMs,...(result.providerId&&result.modelId?{providerId:result.providerId,modelId:result.modelId}:{}),
      ...(failed?{errorCategory:result.errorCategory??"forbidden"}:{})},failed?"failure":"success");
    return result;
  }};
}
