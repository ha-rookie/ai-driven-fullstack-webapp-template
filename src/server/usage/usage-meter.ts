import {systemClock,type Clock,type RuntimeEnvironment} from "../../shared/runtime";
import type {AuditActorIdentity} from "../../worker/audit/types";

export const USAGE_UNITS=["request","business_action","tool_invocation"] as const;
export type UsageUnit=typeof USAGE_UNITS[number];
export type UsageOutcome="success"|"failure"|"unknown";
export type UsageSubject=AuditActorIdentity;
export interface TokenObservation{
  readonly input?:number;readonly output?:number;readonly cachedInput?:number;
}
export interface UsageOccurrence{
  readonly tenantId:string;readonly subject:UsageSubject;readonly apiClientId?:string;
  readonly action:string;readonly occurrenceId:string;readonly unit:UsageUnit;
  readonly quantity:number;readonly outcome:UsageOutcome;readonly occurredAt:string;
  readonly execution?:{readonly kind:"job"|"approval"|"request"|"business_receipt";readonly id:string};
  readonly tokens?:TokenObservation;
}
export interface UsageEvent extends UsageOccurrence{
  readonly environment:RuntimeEnvironment;readonly key:string;readonly fingerprint:string;readonly recordedAt:string;
}
export type UsageAppendResult={readonly kind:"recorded"|"duplicate";readonly event:UsageEvent}|{readonly kind:"conflict"};
export interface UsageQuery{
  readonly tenantId:string;readonly from:string;readonly to:string;readonly unit?:UsageUnit;
  readonly action?:string;readonly subjectType?:UsageSubject["actorType"];readonly subjectId?:string;
  readonly delegatedUserId?:string;readonly apiClientId?:string;
}
export interface UsageAggregate{
  readonly unit:UsageUnit;readonly outcome:UsageOutcome;readonly quantity:number;readonly occurrences:number;
  readonly tokens:Readonly<Record<keyof TokenObservation,{readonly reported:number;readonly total:number}>>;
}
export interface UsageExecutionQuery{
  readonly tenantId:string;readonly kind:NonNullable<UsageOccurrence["execution"]>["kind"];readonly id:string;
}
/** Append is atomic create-or-compare within the environment and tenant.
 * Never update existing occurrences, even when a later observation differs.
 * A duplicate returns the original recordedAt. No mutation replay.
 * Reads must be tenant- and environment-scoped, bounded and complete or fail. */
export interface UsageLedger{
  append(event:UsageEvent):Promise<UsageAppendResult>;
  list(environment:RuntimeEnvironment,query:UsageQuery,limit:number):Promise<readonly UsageEvent[]>;
  findExecution(environment:RuntimeEnvironment,query:UsageExecutionQuery,limit:number):Promise<readonly UsageEvent[]>;
}
export class UsageMeterError extends Error{
  constructor(readonly code:"invalid"|"unavailable"|"conflict"|"capacity"){super("usage "+code);}
}
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const integer=(v:unknown,min:number,max:number):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const keys=(v:object,allowed:readonly string[])=>Object.keys(v).every(k=>allowed.includes(k));
const invalid=():never=>{throw new UsageMeterError("invalid");};
function instant(v:unknown):string{
  if(typeof v!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(v))return invalid();
  const t=Date.parse(v);if(!Number.isFinite(t)||new Date(t).toISOString()!==v)return invalid();return v;
}
const environments=["local","test","preview","production"] as const;
const outcomes=["success","failure","unknown"] as const;
const executionKinds=["job","approval","request","business_receipt"] as const;
const subjectTypes=["human","agent","service"] as const;
const tokenKeys=["input","output","cachedInput"] as const;
const maxRows=10000;
function normalizeSubject(s:UsageSubject):UsageSubject{
  if(!s||!id(s.actorId)||!subjectTypes.includes(s.actorType))return invalid();
  if(s.actorType==="agent"){
    if(!keys(s,["actorType","actorId","agentInstanceId","clientId","delegatedUserId"])||
      !id(s.agentInstanceId)||!id(s.clientId)||!id(s.delegatedUserId))return invalid();
    return {actorType:"agent",actorId:s.actorId,agentInstanceId:s.agentInstanceId,clientId:s.clientId,delegatedUserId:s.delegatedUserId};
  }
  if(!keys(s,["actorType","actorId"]))return invalid();
  return {actorType:s.actorType,actorId:s.actorId};
}
/** Inputs must originate from trusted execution/observation, not request bodies.
 * Strict field allowlist prevents accidental payload or credential propagation;
 * opaque IDs still require the caller to supply only authorized identifiers. */
function normalize(o:UsageOccurrence):UsageOccurrence{
  if(!o||!keys(o,["tenantId","subject","apiClientId","action","occurrenceId","unit","quantity","outcome","occurredAt","execution","tokens"])||
    !id(o.tenantId)||!id(o.action)||!id(o.occurrenceId)||!USAGE_UNITS.includes(o.unit)||
    !integer(o.quantity,1,1000000000)||!outcomes.includes(o.outcome))return invalid();
  const subject=normalizeSubject(o.subject);
  if(o.apiClientId!==undefined&&(!id(o.apiClientId)||(subject.actorType==="agent"&&subject.clientId!==o.apiClientId)))return invalid();
  const apiClientId=subject.actorType==="agent"?subject.clientId:o.apiClientId;
  let execution:UsageOccurrence["execution"];
  if(o.execution!==undefined){
    if(!o.execution||!keys(o.execution,["kind","id"])||!executionKinds.includes(o.execution.kind)||!id(o.execution.id))return invalid();
    execution={kind:o.execution.kind,id:o.execution.id};
  }
  let tokens:TokenObservation|undefined;
  if(o.tokens!==undefined){
    if(!o.tokens||!keys(o.tokens,tokenKeys))return invalid();
    const t:Record<string,number>={};
    for(const k of tokenKeys){
      const n=o.tokens[k];if(n===undefined)continue;
      if(!integer(n,0,1000000000))return invalid();t[k]=n;
    }
    if(t.cachedInput!==undefined&&t.input!==undefined&&t.cachedInput>t.input)return invalid();
    if(Object.keys(t).length)tokens=t;
  }
  return {tenantId:o.tenantId,subject,...(apiClientId!==undefined?{apiClientId}:{}),action:o.action,
    occurrenceId:o.occurrenceId,unit:o.unit,quantity:o.quantity,outcome:o.outcome,occurredAt:instant(o.occurredAt),
    ...(execution?{execution}:{}),...(tokens?{tokens}:{})};
}
async function hash(value:string):Promise<string>{
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))))
    .map(b=>b.toString(16).padStart(2,"0")).join("");
}
function normalizeQuery(q:UsageQuery):UsageQuery{
  if(!q||!keys(q,["tenantId","from","to","unit","action","subjectType","subjectId","delegatedUserId","apiClientId"])||
    !id(q.tenantId)||(q.unit!==undefined&&!USAGE_UNITS.includes(q.unit))||
    (q.subjectType!==undefined&&!subjectTypes.includes(q.subjectType))||
    [q.action,q.subjectId,q.delegatedUserId,q.apiClientId].some(v=>v!==undefined&&!id(v)))return invalid();
  const from=instant(q.from),to=instant(q.to);
  if(from>=to||Date.parse(to)-Date.parse(from)>366*86400000)return invalid();
  return {...q,from,to};
}
const matches=(e:UsageEvent,q:UsageQuery)=>e.tenantId===q.tenantId&&e.occurredAt>=q.from&&e.occurredAt<q.to&&
  (q.unit===undefined||e.unit===q.unit)&&(q.action===undefined||e.action===q.action)&&
  (q.subjectType===undefined||e.subject.actorType===q.subjectType)&&(q.subjectId===undefined||e.subject.actorId===q.subjectId)&&
  (q.apiClientId===undefined||e.apiClientId===q.apiClientId)&&
  (q.delegatedUserId===undefined||(e.subject.actorType==="agent"&&e.subject.delegatedUserId===q.delegatedUserId));
const clone=<T>(v:T):T=>JSON.parse(JSON.stringify(v)) as T;
function checkedAdd(a:number,b:number):number{
  const n=a+b;if(!Number.isSafeInteger(n))throw new UsageMeterError("capacity");return n;
}
export function createUsageMeter(ledger:UsageLedger,environment:RuntimeEnvironment,clock:Clock=systemClock){
  if(!environments.includes(environment))return invalid();
  async function makeEvent(input:UsageOccurrence):Promise<UsageEvent>{
    const o=normalize(input);
    const key=await hash(JSON.stringify(["usage-occurrence-v1",environment,o.tenantId,o.action,o.unit,o.occurrenceId]));
    const fingerprint=await hash(JSON.stringify(["usage-event-v1",environment,o]));
    const recordedAt=instant(clock.now().toISOString());
    if(o.occurredAt>recordedAt)return invalid();
    return {...o,environment,key,fingerprint,recordedAt};
  }
  async function validateEvent(e:UsageEvent):Promise<UsageEvent>{
    const {key,fingerprint,recordedAt,environment:env,...o}=e;
    if(env!==environment||instant(recordedAt)<o.occurredAt)throw new UsageMeterError("unavailable");
    const expected=await makeEvent(o);
    if(expected.key!==key||expected.fingerprint!==fingerprint)throw new UsageMeterError("unavailable");
    return {...expected,recordedAt};
  }
  async function checkedRows(rows:readonly UsageEvent[],predicate:(e:UsageEvent)=>boolean){
    if(!Array.isArray(rows))throw new UsageMeterError("unavailable");
    if(rows.length>maxRows)throw new UsageMeterError("capacity");
    const seen=new Set<string>(),result:UsageEvent[]=[];
    for(const row of rows){
      const e=await validateEvent(row);
      if(!predicate(e)||seen.has(e.key))throw new UsageMeterError("unavailable");
      seen.add(e.key);result.push(e);
    }
    return result;
  }
  return {
    async record(input:UsageOccurrence):Promise<Exclude<UsageAppendResult,{kind:"conflict"}>>{
      const event=await makeEvent(input);
      try{
        const result=await ledger.append(clone(event));
        if(result.kind==="conflict")throw new UsageMeterError("conflict");
        if(result.kind!=="recorded"&&result.kind!=="duplicate")throw new UsageMeterError("unavailable");
        const actual=await validateEvent(result.event);
        if(actual.key!==event.key||actual.fingerprint!==event.fingerprint||
          (result.kind==="recorded"&&actual.recordedAt!==event.recordedAt))throw new UsageMeterError("unavailable");
        return {kind:result.kind,event:actual};
      }catch(e){if(e instanceof UsageMeterError)throw e;throw new UsageMeterError("unavailable");}
    },
    async aggregate(query:UsageQuery):Promise<readonly UsageAggregate[]>{
      const q=normalizeQuery(query);
      try{
        const rows=await checkedRows(await ledger.list(environment,q,maxRows+1),e=>matches(e,q));
        const groups=new Map<string,UsageAggregate>();
        for(const e of rows){
          const key=e.unit+":"+e.outcome,old=groups.get(key);
          const tokens={input:{reported:0,total:0},output:{reported:0,total:0},cachedInput:{reported:0,total:0}};
          for(const k of tokenKeys){
            const v=e.tokens?.[k],prev=old?.tokens[k];
            tokens[k]={reported:checkedAdd(prev?.reported??0,v===undefined?0:1),total:checkedAdd(prev?.total??0,v??0)};
          }
          groups.set(key,{unit:e.unit,outcome:e.outcome,quantity:checkedAdd(old?.quantity??0,e.quantity),
            occurrences:checkedAdd(old?.occurrences??0,1),tokens});
        }
        return [...groups.values()].sort((a,b)=>(a.unit+":"+a.outcome).localeCompare(b.unit+":"+b.outcome));
      }catch(e){if(e instanceof UsageMeterError)throw e;throw new UsageMeterError("unavailable");}
    },
    /** Existing stable execution reference lookup. Absence is not proof of
     * failure and never authorizes replay of a business mutation. */
    async findExecution(query:UsageExecutionQuery):Promise<readonly UsageEvent[]>{
      if(!query||!keys(query,["tenantId","kind","id"])||!id(query.tenantId)||!id(query.id)||
        !executionKinds.includes(query.kind))return invalid();
      try{return await checkedRows(await ledger.findExecution(environment,{...query},maxRows+1),
        e=>e.tenantId===query.tenantId&&e.execution?.kind===query.kind&&e.execution.id===query.id);}
      catch(e){if(e instanceof UsageMeterError)throw e;throw new UsageMeterError("unavailable");}
    }
  };
}
/** Single-process Local/Test contract adapter. No production persistence,
 * expiry-based eviction, billing calculations or hidden retries. */
export class LocalUsageLedger implements UsageLedger{
  private readonly events=new Map<string,UsageEvent>();
  constructor(private readonly environment:"local"|"test"){
    if(environment!=="local"&&environment!=="test")return invalid();
  }
  private check(environment:RuntimeEnvironment){if(environment!==this.environment)throw new UsageMeterError("unavailable");}
  async append(event:UsageEvent):Promise<UsageAppendResult>{
    this.check(event.environment);
    const prior=this.events.get(event.key);
    if(prior)return prior.fingerprint===event.fingerprint?{kind:"duplicate",event:clone(prior)}:{kind:"conflict"};
    if(this.events.size>=maxRows)throw new UsageMeterError("capacity");
    this.events.set(event.key,clone(event));return {kind:"recorded",event:clone(event)};
  }
  async list(environment:RuntimeEnvironment,q:UsageQuery,limit:number):Promise<readonly UsageEvent[]>{
    this.check(environment);return [...this.events.values()].filter(e=>matches(e,q)).slice(0,limit).map(clone);
  }
  async findExecution(environment:RuntimeEnvironment,q:UsageExecutionQuery,limit:number):Promise<readonly UsageEvent[]>{
    this.check(environment);return [...this.events.values()].filter(e=>e.tenantId===q.tenantId&&e.execution?.kind===q.kind&&e.execution.id===q.id)
      .slice(0,limit).map(clone);
  }
}
