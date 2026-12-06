import {systemClock,type Clock,type RuntimeEnvironment} from "../../shared/runtime";
import type {AuditActorIdentity,AuditEvent,RequestContext} from "../audit/types";
import {RateLimitGuard,LocalRateLimitStore,hashRateLimitIdentifier,RateLimitConfigurationError,
  rateLimitRejectionResponse,type RateLimitStore,type RateLimitRejectDecision} from "../http/rate-limit";

export const QUOTA_DIMENSIONS=["agent","user","service","tenant","tool"] as const;
export type QuotaDimension=typeof QUOTA_DIMENSIONS[number];
export type QuotaRisk="read"|"write"|"approval"|"destructive";
const risks=["read","write","approval","destructive"] as const;
type AgentIdentity=Extract<AuditActorIdentity,{actorType:"agent"}>;
export interface QuotaSubject{
  readonly actor:AuditActorIdentity;
  /** Resolved by the trusted adapter after authorization, never a client quota key. */
  readonly tenantId:string;
  readonly toolId:string;
  readonly risk:QuotaRisk;
}
export interface DimensionLimit{
  readonly burst:number;readonly quota:number;readonly concurrency:number;
}
export interface QuotaPolicy{
  readonly burstWindowSeconds:number;readonly rollingWindowSeconds:number;readonly leaseSeconds:number;
  readonly limits:Readonly<Record<QuotaDimension,DimensionLimit>>;
}
export type QuotaPolicies=Readonly<Partial<Record<QuotaRisk,QuotaPolicy>>>;
export interface QuotaBucket{
  readonly key:string;readonly dimension:QuotaDimension;
  readonly quota:number;readonly concurrency:number;readonly windowMs:number;
}
export interface QuotaLease{
  readonly id:string;readonly ownerKey:string;readonly expiresAtMs:number;
}
export interface QuotaAcquireInput{
  readonly nowMs:number;readonly lease:QuotaLease;readonly buckets:readonly QuotaBucket[];
}
export type QuotaAcquireResult=
  |{readonly kind:"allow";readonly lease:QuotaLease}
  |{readonly kind:"reject";readonly dimension:QuotaDimension;readonly reason:"quota"|"concurrency";readonly retryAtMs:number};
export type QuotaReleaseResult="released"|"absent"|"owner_mismatch";
/** Shared adapters MUST atomically check all rolling buckets and reserve all
 * concurrency slots or none. Burst increment remains the existing contract.
 * A rejected acquire never creates a lease or consumes rolling quota.
 * Release removes slots, never refunds rolling quota. A lease is internal only.
 * Adapters must provide shared authoritative time/order or reject clock regressions. */
export interface AgentQuotaStore extends RateLimitStore{
  acquire(input:QuotaAcquireInput):Promise<QuotaAcquireResult>;
  release(lease:QuotaLease,nowMs:number):Promise<QuotaReleaseResult>;
}
export type QuotaRejection=RateLimitRejectDecision&{
  readonly dimension:QuotaDimension;readonly reason:"burst"|"quota"|"concurrency";
};
export type QuotaDecision=
  |{readonly kind:"allow";readonly lease:QuotaLease}
  |QuotaRejection
  |{readonly kind:"unavailable"};
const id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9._:-]{1,128}$/u.test(v)&&
  !/^(?:sk[-_]|pk[-_](?:live|test)|gh[pousr]_|github_pat_|bearer_|xox[baprs]-|AIza|eyJ)/iu.test(v);
const integer=(v:unknown,min:number,max:number):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=min&&v<=max;
function policyCopy(p:QuotaPolicy):QuotaPolicy{
  if(!p||!integer(p.burstWindowSeconds,1,86400)||!integer(p.rollingWindowSeconds,1,86400)||
    p.rollingWindowSeconds<p.burstWindowSeconds||!integer(p.leaseSeconds,1,300)||!p.limits)
    throw new RateLimitConfigurationError("invalid quota policy");
  const limits={} as Record<QuotaDimension,DimensionLimit>;
  for(const d of QUOTA_DIMENSIONS){
    const x=p.limits[d];
    if(!x||!integer(x.burst,1,1000000)||!integer(x.quota,1,1000000)||!integer(x.concurrency,1,1000000))
      throw new RateLimitConfigurationError("invalid quota dimension");
    limits[d]={burst:x.burst,quota:x.quota,concurrency:x.concurrency};
  }
  return {burstWindowSeconds:p.burstWindowSeconds,rollingWindowSeconds:p.rollingWindowSeconds,leaseSeconds:p.leaseSeconds,limits};
}
function dimensions(s:QuotaSubject):readonly [QuotaDimension,readonly string[]][]{
  if(!s||!s.actor||!id(s.actor.actorId)||!id(s.tenantId)||!id(s.toolId)||!risks.includes(s.risk))
    throw new RateLimitConfigurationError("invalid quota subject");
  const a=s.actor;
  const result:[QuotaDimension,readonly string[]][]=[];
  if(a.actorType==="agent"){
    if(!id(a.delegatedUserId)||!id(a.agentInstanceId)||!id(a.clientId))
      throw new RateLimitConfigurationError("invalid delegated identity");
    result.push(["agent",[a.actorId]],["user",[a.delegatedUserId]]);
  }else if(a.actorType==="human")result.push(["user",[a.actorId]]);
  else if(a.actorType==="service")result.push(["service",[a.actorId]]);
  else throw new RateLimitConfigurationError("invalid actor kind");
  result.push(["tenant",[s.tenantId]],["tool",[s.tenantId,s.toolId]]);
  return result;
}
function timestamp(clock:Clock):number{
  const now=clock.now().getTime();
  if(!integer(now,0,Number.MAX_SAFE_INTEGER-86400000))throw new RateLimitConfigurationError("invalid quota clock");
  return now;
}
function rejection(d:QuotaDimension,reason:"quota"|"concurrency",limit:number,now:number,retryAtMs:number):QuotaRejection{
  return {kind:"reject",dimension:d,reason,limit,remaining:0,
    retryAfterSeconds:Math.max(1,Math.ceil((retryAtMs-now)/1000)),resetAtEpochSeconds:Math.ceil(retryAtMs/1000)};
}
/** This boundary consumes attempts, not tokens or billable units. Call only
 * after authorization and emergency-stop admission; it never grants permission.
 * Risk classes use distinct server-selected buckets. Same risk: Agent/User
 * aggregate across tools and tenants; Tenant aggregates all actors and tools;
 * Tool aggregates all actors within its tenant. No caller-supplied counter key. */
export function createAgentRateLimiter(store:AgentQuotaStore,policies:QuotaPolicies,clock:Clock=systemClock){
  const configured:Partial<Record<QuotaRisk,QuotaPolicy>>={};
  for(const risk of risks)if(Object.hasOwn(policies,risk))configured[risk]=policyCopy(policies[risk]!);
  return {
    async acquire(subject:QuotaSubject):Promise<QuotaDecision>{
      try{
        const dims=dimensions(subject),risk=subject.risk,p=configured[risk];
        if(!p)return {kind:"unavailable"};
        const now=timestamp(clock),keys=await Promise.all(dims.map(async([dimension,parts])=>({
          dimension,key:await hashRateLimitIdentifier(JSON.stringify(["ai-quota-v1",risk,dimension,...parts]))
        })));
        const burst=new RateLimitGuard(store,{now:()=>new Date(now)});
        // Sequential attempt counters intentionally do not refund earlier dimensions
        // if a later dimension denies. A retry consumes a new attempt.
        for(const {dimension,key} of keys){
          const d=await burst.check({policy:{endpointId:"ai-"+risk+"-"+dimension,
            limit:p.limits[dimension].burst,windowSeconds:p.burstWindowSeconds},subject:{kind:"actor",id:key}});
          if(d.kind==="reject")return {...d,dimension,reason:"burst"};
        }
        const ownerKey=await hashRateLimitIdentifier(JSON.stringify(["ai-lease-v1",risk,subject.actor.actorType,
          subject.actor.actorId,subject.actor.actorType==="agent"?subject.actor.delegatedUserId:null,
          subject.tenantId,subject.toolId]));
        const lease={id:crypto.randomUUID(),ownerKey,expiresAtMs:now+p.leaseSeconds*1000};
        const buckets=keys.map(({dimension,key})=>({dimension,key,quota:p.limits[dimension].quota,
          concurrency:p.limits[dimension].concurrency,windowMs:p.rollingWindowSeconds*1000}));
        const r=await store.acquire({nowMs:now,lease:{...lease},buckets:buckets.map(b=>({...b}))});
        if(r?.kind==="allow"&&r.lease?.id===lease.id&&r.lease.ownerKey===lease.ownerKey&&r.lease.expiresAtMs===lease.expiresAtMs)
          return {kind:"allow",lease};
        if(r?.kind==="reject"&&(r.reason==="quota"||r.reason==="concurrency")&&
          keys.some(k=>k.dimension===r.dimension)&&integer(r.retryAtMs,now+1,now+86400000))
          return rejection(r.dimension,r.reason,p.limits[r.dimension][r.reason],now,r.retryAtMs);
        return {kind:"unavailable"};
      }catch{return {kind:"unavailable"};}
    },
    async release(lease:QuotaLease):Promise<boolean>{
      try{
        if(!id(lease.id)||!/^[0-9a-f]{64}$/u.test(lease.ownerKey)||!integer(lease.expiresAtMs,1,Number.MAX_SAFE_INTEGER))return false;
        const r=await store.release({...lease},timestamp(clock));
        return r==="released"||r==="absent";
      }catch{return false;}
    }
  };
}
type LocalLease={readonly lease:QuotaLease;readonly keys:readonly string[]};
type LocalEvent={readonly at:number;readonly expires:number};
/** Deterministic LOCAL/TEST adapter only; never wire isolate memory to production.
 * All operations are synchronous within the isolate before returning promises.
 * Lease TTL is recovery for abandoned work, not a cancellation mechanism.
 * Runtime adapter must bound actual work to the lease or retain an uncertain slot. */
export class LocalAgentQuotaStore extends LocalRateLimitStore implements AgentQuotaStore{
  private readonly events=new Map<string,LocalEvent[]>();
  private readonly leases=new Map<string,LocalLease>();
  private lastNow=-1;
  constructor(environment:RuntimeEnvironment){
    super();
    if(environment!=="local"&&environment!=="test")throw new RateLimitConfigurationError("local quota store cannot serve remote runtime");
  }
  private prune(now:number){
    if(!integer(now,0,Number.MAX_SAFE_INTEGER)||now<this.lastNow)throw Error("quota clock regression");
    this.lastNow=now;
    for(const [key,list] of this.events){
      const current=list.filter(e=>e.expires>now);
      if(current.length)this.events.set(key,current);else this.events.delete(key);
    }
    for(const [key,l] of this.leases)if(l.lease.expiresAtMs<=now)this.leases.delete(key);
  }
  async acquire(input:QuotaAcquireInput):Promise<QuotaAcquireResult>{
    const {nowMs:now,lease,buckets}=input;
    this.prune(now);
    if(!id(lease.id)||!/^[0-9a-f]{64}$/u.test(lease.ownerKey)||!integer(lease.expiresAtMs,now+1,now+300000)||
      this.leases.has(lease.id)||!Array.isArray(buckets)||buckets.length<1||buckets.length>5||
      new Set(buckets.map(b=>b.key)).size!==buckets.length||new Set(buckets.map(b=>b.dimension)).size!==buckets.length)
      throw Error("invalid quota acquire");
    for(const b of buckets){
      if(!QUOTA_DIMENSIONS.includes(b.dimension)||!/^[0-9a-f]{64}$/u.test(b.key)||
        !integer(b.quota,1,1000000)||!integer(b.concurrency,1,1000000)||!integer(b.windowMs,1000,86400000))
        throw Error("invalid quota bucket");
      const events=this.events.get(b.key)??[];
      if(events.length>=b.quota){
        const ordered=events.map(e=>e.expires).sort((a,c)=>a-c);
        return {kind:"reject",dimension:b.dimension,reason:"quota",retryAtMs:ordered[events.length-b.quota]};
      }
      const active=[...this.leases.values()].filter(l=>l.keys.includes(b.key));
      if(active.length>=b.concurrency){
        const ordered=active.map(l=>l.lease.expiresAtMs).sort((a,c)=>a-c);
        return {kind:"reject",dimension:b.dimension,reason:"concurrency",retryAtMs:ordered[active.length-b.concurrency]};
      }
    }
    const count=[...this.events.values()].reduce((n,v)=>n+v.length,0);
    if(count+buckets.length>100000||this.leases.size>=10000)throw Error("local quota capacity");
    for(const b of buckets){
      const list=this.events.get(b.key)??[];
      list.push({at:now,expires:now+b.windowMs});this.events.set(b.key,list);
    }
    this.leases.set(lease.id,{lease:{...lease},keys:buckets.map(b=>b.key)});
    return {kind:"allow",lease:{...lease}};
  }
  async release(lease:QuotaLease,nowMs:number):Promise<QuotaReleaseResult>{
    this.prune(nowMs);
    const current=this.leases.get(lease.id);
    if(!current)return "absent";
    if(current.lease.ownerKey!==lease.ownerKey||current.lease.expiresAtMs!==lease.expiresAtMs)return "owner_mismatch";
    this.leases.delete(lease.id);return "released";
  }
}
/** Existing response envelope and audit contract, no counter/lease key or raw input. */
export function quotaRejectionResponse(decision:QuotaRejection,requestId:string):Response{
  return rateLimitRejectionResponse(decision,requestId);
}
export function quotaRejectionAudit(subject:QuotaSubject,decision:QuotaRejection,ctx:RequestContext):AuditEvent{
  dimensions(subject);
  if(!QUOTA_DIMENSIONS.includes(decision.dimension)||!["burst","quota","concurrency"].includes(decision.reason))
    throw new RateLimitConfigurationError("invalid quota rejection");
  const a=subject.actor;
  const trace=a.actorType==="agent"?{
    stage:"authorization" as const,agentId:(a as AgentIdentity).actorId,agentInstanceId:a.agentInstanceId,
    clientId:a.clientId,delegatedUserId:a.delegatedUserId,toolId:subject.toolId,
    operation:"quota.admission",risk:subject.risk,errorCategory:"rate_limited" as const
  }:undefined;
  return {...ctx,category:"system",action:"rate_limit_guard."+decision.dimension+"."+decision.reason,outcome:"failure",actorId:a.actorId,actorIdentity:{...a},
    scopeId:subject.tenantId,resourceType:"ai_tool",resourceId:subject.toolId,
    reason:"rate_limited",...(trace?{aiTrace:trace}:{})};
}
