import {AIProviderError,type AIProviderErrorCode} from "./provider";

export type DecisionRisk="read"|"write"|"approval"|"destructive";
export type DecisionRoute="auto"|"human_review"|"no_decision"|"reject";
export type DecisionChoice<C extends string=string>=Readonly<{choice:C;probability:number}>;
export interface DecisionRequest<C extends string=string>{
  readonly decisionId:string;readonly version:number;readonly choices:readonly C[];
  readonly input:string;readonly correlationId:string;readonly model:string;
}
export interface DecisionProvider {
  decide<C extends string>(request:DecisionRequest<C>,signal:AbortSignal):Promise<readonly DecisionChoice<C>[]>;
}
export type DecisionProviderFactory=(config:Readonly<{model:string;timeoutMs:number}>)=>DecisionProvider;
export type DecisionProviderRegistry=Readonly<Record<string,DecisionProviderFactory>>;
export interface DecisionProviderConfig{
  readonly provider?:string;readonly model?:string;readonly timeoutMs?:number;
}
export interface DecisionPolicy<C extends string>{
  readonly threshold:number;readonly minimumLead:number;readonly risk:DecisionRisk;
  readonly autoChoices:readonly C[];
}
export interface DecisionDefinition<C extends string>{
  readonly decisionId:string;readonly version:number;readonly choices:readonly C[];readonly policy:DecisionPolicy<C>;
}
export type RuleResult<C extends string>=
  | {readonly kind:"deny"|"review"|"undecided"}
  | {readonly kind:"resolved";readonly choice:C};
export interface DecisionGuards<C extends string>{
  /** Trusted server composition, not HTTP/provider fields. Must check current
   * authorization, security, legal and egress policy before any AI invocation. */
  readonly authorize:()=>boolean|Promise<boolean>;
  readonly rule:()=>RuleResult<C>|Promise<RuleResult<C>>;
}
export interface DecisionResult<C extends string>{
  readonly decisionId:string;readonly version:number;readonly correlationId:string;
  readonly route:DecisionRoute;readonly source:"rule"|"provider"|"none";
  readonly choice?:C;readonly probability?:number;readonly alternatives?:readonly DecisionChoice<C>[];
  readonly providerId?:string;readonly modelId?:string;readonly threshold:number;
  readonly errorCategory?:AIProviderErrorCode;
}
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const probability=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v)&&v>=0&&v<=1;
const bad=():never=>{throw new AIProviderError("invalid_request");};
const errors:readonly AIProviderErrorCode[]=["not_configured","invalid_request","unauthorized","rate_limited","timeout","unavailable","invalid_response"];
const safeError=(e:unknown):AIProviderErrorCode=>e instanceof AIProviderError&&errors.includes(e.code)?e.code:"unavailable";
function validateDefinition<C extends string>(d:DecisionDefinition<C>):void{
  if(!id(d.decisionId)||!Number.isSafeInteger(d.version)||d.version<1||
    !Array.isArray(d.choices)||d.choices.length<2||d.choices.length>16||
    !d.choices.every(id)||new Set(d.choices).size!==d.choices.length||
    !d.policy||!probability(d.policy.threshold)||!probability(d.policy.minimumLead)||
    !["read","write","approval","destructive"].includes(d.policy.risk)||
    !Array.isArray(d.policy.autoChoices)||d.policy.autoChoices.length>d.choices.length||
    new Set(d.policy.autoChoices).size!==d.policy.autoChoices.length||
    !d.policy.autoChoices.every((c:C)=>d.choices.includes(c)))bad();
}
/** Do not trust provider-supplied winner, policy, metadata or accessors. */
function normalize<C extends string>(raw:unknown,choices:readonly C[]):readonly DecisionChoice<C>[]{
  const invalid=():never=>{throw new AIProviderError("invalid_response");};
  if(!Array.isArray(raw)||raw.length!==choices.length)return invalid();
  const result:DecisionChoice<C>[]=[],seen=new Set<string>();
  for(let i=0;i<raw.length;i++){
    const element=Object.getOwnPropertyDescriptor(raw,String(i));
    if(!element||!("value" in element))return invalid();
    const row:unknown=element.value;
    if(!row||typeof row!=="object"||Object.getPrototypeOf(row)!==Object.prototype||
      Reflect.ownKeys(row).length!==2)return invalid();
    const c=Object.getOwnPropertyDescriptor(row,"choice"),p=Object.getOwnPropertyDescriptor(row,"probability");
    if(!c||!("value" in c)||!p||!("value" in p)||!id(c.value)||!choices.includes(c.value as C)||
      seen.has(c.value)||!probability(p.value))return invalid();
    seen.add(c.value);result.push({choice:c.value as C,probability:p.value});
  }
  if(Math.abs(result.reduce((s,r)=>s+r.probability,0)-1)>0.000001)return invalid();
  return result.sort((a,b)=>b.probability-a.probability||choices.indexOf(a.choice)-choices.indexOf(b.choice));
}
/** Pure routing policy, not authorization or an action executor. */
function routeChoice<C extends string>(policy:DecisionPolicy<C>,choice:C,confidence?:number,lead?:number):DecisionRoute{
  if(policy.risk!=="read"||!policy.autoChoices.includes(choice))return "human_review";
  if(confidence!==undefined&&(confidence<policy.threshold||lead===undefined||lead<=0||lead<policy.minimumLead))
    return "human_review";
  return "auto";
}
/** Config is trusted server-owned; provider input never controls routing. */
export function createDecisionService<C extends string>(definition:DecisionDefinition<C>,
  registry:DecisionProviderRegistry,config:DecisionProviderConfig={}){
  validateDefinition(definition);
  const d:DecisionDefinition<C>={decisionId:definition.decisionId,version:definition.version,
    choices:[...definition.choices],policy:{...definition.policy,autoChoices:[...definition.policy.autoChoices]}};
  const providerId=config.provider,modelId=config.model,timeoutMs=config.timeoutMs??3000;
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000||
    (providerId!==undefined&&!id(providerId))||(modelId!==undefined&&!id(modelId)))bad();
  // Resolve the factory only after authorization/rules; missing config stays optional.
  const factory=providerId&&modelId&&Object.hasOwn(registry,providerId)?registry[providerId]:undefined;
  return {
    async decide(input:string,correlationId:string,guards:DecisionGuards<C>):Promise<DecisionResult<C>>{
      if(typeof input!=="string"||!input.trim()||input.length>8192||!id(correlationId))return bad();
      const base={decisionId:d.decisionId,version:d.version,correlationId,threshold:d.policy.threshold};
      const noDecision=(errorCategory:AIProviderErrorCode):DecisionResult<C>=>({...base,route:"no_decision",source:"none",errorCategory});
      try{
        if(await guards.authorize()!==true)return {...base,route:"reject",source:"rule",errorCategory:"unauthorized"};
        const rule=await guards.rule();
        if(rule.kind==="deny")return {...base,route:"reject",source:"rule"};
        if(rule.kind==="review")return {...base,route:"human_review",source:"rule"};
        if(rule.kind==="resolved"){
          if(!d.choices.includes(rule.choice))return noDecision("invalid_request");
          return {...base,source:"rule",choice:rule.choice,route:routeChoice(d.policy,rule.choice)};
        }
        if(rule.kind!=="undecided")return noDecision("invalid_request");
      }catch{return {...base,route:"reject",source:"rule",errorCategory:"unavailable"};}
      if(!factory||!providerId||!modelId)return noDecision("not_configured");
      const controller=new AbortController();
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const adapter=factory({model:modelId,timeoutMs});
        const request:DecisionRequest<C>={decisionId:d.decisionId,version:d.version,choices:[...d.choices],
          input,correlationId,model:modelId};
        const raw=await Promise.race([
          Promise.resolve().then(()=>adapter.decide(request,controller.signal)),
          new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
            reject(new AIProviderError("timeout"));controller.abort();
          },timeoutMs);})
        ]);
        const distribution=normalize(raw,d.choices),top=distribution[0],next=distribution[1];
        return {...base,source:"provider",providerId,modelId,choice:top.choice,probability:top.probability,
          alternatives:distribution.slice(1),route:routeChoice(d.policy,top.choice,top.probability,top.probability-next.probability)};
      }catch(e){
        return {...noDecision(safeError(e)),providerId,modelId};
      }finally{if(timer!==undefined)clearTimeout(timer);}
    }
  };
}
/** Fixed local distribution; no network, model SDK or random output. */
export function createFakeDecisionProvider(scores:readonly DecisionChoice[]):DecisionProvider{
  const copy=scores.map(s=>({choice:s.choice,probability:s.probability}));
  return {async decide<C extends string>(request:DecisionRequest<C>,signal:AbortSignal):Promise<readonly DecisionChoice<C>[]>{
    if(signal.aborted)throw new AIProviderError("timeout");
    return normalize(copy,request.choices);
  }};
}
