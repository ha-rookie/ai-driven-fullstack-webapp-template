import type {AgentQuotaStore,QuotaAcquireInput,QuotaAcquireResult,QuotaLease,QuotaReleaseResult,QuotaDimension} from "../worker/authorization/agent-rate-limit";
import {QUOTA_DIMENSIONS} from "../worker/authorization/agent-rate-limit";
import type {RateLimitStoreIncrement} from "../worker/http/rate-limit";

const nowSql="CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)";
const int=(v:unknown,min:number,max:number):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=(v:string)=>/^[0-9a-f]{64}$/u.test(v);
const safeLease=(l:QuotaLease)=>/^[A-Za-z0-9._:-]{1,128}$/u.test(l.id)&&hash(l.ownerKey)&&int(l.expiresAtMs,1,Number.MAX_SAFE_INTEGER);
const maxRows=100000;
export type QuotaExecutionReference={readonly kind:"task"|"approval";readonly id:string;readonly revision:number};
type ExecutionOwner={actorId:string;agentInstanceId:string;clientId:string;delegatedUserId:string};
export type UnresolvedQuota={leaseId:string;expiresAtMs:number;kind:"task"|"approval"|null;executionId:string|null;revision:number|null;recoverable:boolean};
const safeId=(v:string)=>/^[A-Za-z0-9._:-]{1,128}$/u.test(v);
// Exact immutable linkage, no inference from a similar request or expired job.
// Only successful terminal effects are eligible. Unknown remains held.
const terminalEvidence=`(
  (q.execution_kind='approval' AND EXISTS(SELECT 1 FROM agent_approval_proposals p
    WHERE p.environment=q.environment AND p.id=q.execution_id AND p.state='executed' AND p.revision=q.execution_revision+2))
  OR (q.execution_kind='task' AND EXISTS(SELECT 1 FROM agent_tasks t
    JOIN async_job_runs j ON j.environment=t.environment AND j.job_id=t.run_id
      AND j.idempotency_key=t.submission_key AND j.payload_fingerprint=t.fingerprint AND j.job_type='agent.task'
    JOIN agent_approval_proposals p ON p.environment=t.environment AND p.id=t.approval_id
      AND p.agent_id=t.agent_id AND p.instance_id=t.instance_id AND p.client_id=t.client_id
      AND p.requester_id=t.requester_id AND p.scope_id=t.scope_id AND p.resource_id=t.resource_id
      AND p.tool_id=t.tool_id AND p.action=t.action
    WHERE t.environment=q.environment AND t.task_id=q.execution_id AND t.revision=q.execution_revision+1
      AND t.gate='released' AND j.state='completed' AND j.completed_at IS NOT NULL
      AND j.lease_token IS NULL AND j.lease_expires_at IS NULL AND p.state='executed'))
)`;
/** Local shared D1 implementation. Unsettled leases never silently expire
 * into new capacity. A deadline is a fence, not cancellation or recovery.
 * Unresolved effects require reconciliation, not replay. */
export class D1AgentQuotaStore implements AgentQuotaStore{
  constructor(private readonly db:D1Database,private readonly environment:"local"|"test"){
    if(environment!=="local"&&environment!=="test")throw Error("unsupported quota environment");
  }
  private async time(requestNow:number):Promise<number>{
    if(!int(requestNow,0,Number.MAX_SAFE_INTEGER-86400000))throw Error("invalid quota time");
    const r=await this.db.prepare("SELECT "+nowSql+" AS now").bind().first<{now:number}>();
    if(!r||!int(r.now,0,Number.MAX_SAFE_INTEGER-86400000)||Math.abs(r.now-requestNow)>5000)throw Error("quota clock skew");
    return r.now;
  }
  async increment(input:RateLimitStoreIncrement):Promise<number>{
    const {key,nowMs,resetAtMs}=input,now=await this.time(nowMs);
    if(!/^rate-limit:v1:ai-(?:read|write|approval|destructive)-(?:agent|user|service|tenant|tool):actor:[0-9a-f]{64}:[0-9]+$/u.test(key)||
      !int(resetAtMs,nowMs+1,nowMs+86400000)||resetAtMs<=now)throw Error("invalid or elapsed burst window");
    await this.db.prepare("DELETE FROM agent_rate_buckets WHERE environment=? AND reset_at_ms<="+nowSql).bind(this.environment).run();
    const r=await this.db.prepare(`INSERT INTO agent_rate_buckets(environment,bucket_key,count,reset_at_ms)
      SELECT ?,?,1,? WHERE ?>${nowSql} AND ((SELECT count(*) FROM agent_rate_buckets WHERE environment=?)<${maxRows}
      OR EXISTS(SELECT 1 FROM agent_rate_buckets WHERE environment=? AND bucket_key=?))
      ON CONFLICT(environment,bucket_key) DO UPDATE SET count=count+1
      WHERE reset_at_ms=excluded.reset_at_ms AND reset_at_ms>${nowSql} RETURNING count`)
      .bind(this.environment,key,resetAtMs,resetAtMs,this.environment,this.environment,key).first<{count:number}>();
    if(!r||!int(r.count,1,Number.MAX_SAFE_INTEGER))throw Error("burst counter unavailable");
    return r.count;
  }
  async acquire(input:QuotaAcquireInput):Promise<QuotaAcquireResult>{
    const {nowMs,lease,buckets}=input,now=await this.time(nowMs);
    if(!safeLease(lease)||!int(lease.expiresAtMs,nowMs+1,nowMs+300000)||lease.expiresAtMs<=now||
      !Array.isArray(buckets)||buckets.length<1||buckets.length>5||
      new Set(buckets.map(b=>b.key)).size!==buckets.length||new Set(buckets.map(b=>b.dimension)).size!==buckets.length||
      buckets.some(b=>!hash(b.key)||!QUOTA_DIMENSIONS.includes(b.dimension)||!int(b.quota,1,1000000)||
        !int(b.concurrency,1,1000000)||!int(b.windowMs,1000,86400000)||b.windowMs!==buckets[0].windowMs))
      throw Error("invalid durable quota acquire");
    const spec=JSON.stringify(buckets),keys=JSON.stringify(buckets.map(b=>b.key)),window=buckets[0].windowMs;
    await this.db.prepare("DELETE FROM agent_quota_reservations WHERE environment=? AND released=1 AND quota_expires_at_ms<="+nowSql)
      .bind(this.environment).run();
    // All bucket predicates and insertion execute in a single SQLite writer
    // statement. Separate D1 instances cannot both consume the final slot.
    const r=await this.db.prepare(`WITH limits AS (SELECT json_extract(value,'$.key') AS k,
      json_extract(value,'$.quota') AS q,json_extract(value,'$.concurrency') AS c FROM json_each(?))
      INSERT INTO agent_quota_reservations(environment,lease_id,owner_key,bucket_keys,quota_expires_at_ms,lease_expires_at_ms)
      SELECT ?,?,?,?,${nowSql}+?,? WHERE ?>${nowSql}
      AND (SELECT count(*) FROM agent_quota_reservations WHERE environment=?)<${maxRows}
      AND NOT EXISTS(SELECT 1 FROM limits b WHERE
        (SELECT count(*) FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j
         WHERE r.environment=? AND j.value=b.k AND r.quota_expires_at_ms>${nowSql})>=b.q
        OR (SELECT count(*) FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j
         WHERE r.environment=? AND j.value=b.k AND r.released=0)>=b.c
        OR EXISTS(SELECT 1 FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j
         WHERE r.environment=? AND j.value=b.k AND r.released=0 AND r.lease_expires_at_ms<=${nowSql}))
      RETURNING lease_id AS id`).bind(spec,this.environment,lease.id,lease.ownerKey,keys,window,
        lease.expiresAtMs,lease.expiresAtMs,this.environment,this.environment,this.environment,this.environment).first<{id:string}>();
    if(r?.id===lease.id)return {kind:"allow",lease:{...lease}};
    // This read is diagnostic only. If state changed since rejection, fail
    // closed rather than inventing a successful reservation or a retry.
    const blocked=await this.db.prepare(`WITH limits AS (SELECT json_extract(value,'$.key') AS k,
      json_extract(value,'$.dimension') AS d,json_extract(value,'$.quota') AS q,
      json_extract(value,'$.concurrency') AS c,CAST(key AS INTEGER) AS ord FROM json_each(?)),
      stats AS (SELECT b.*,
        (SELECT count(*) FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j WHERE r.environment=? AND j.value=b.k AND r.quota_expires_at_ms>${nowSql}) AS used,
        (SELECT count(*) FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j WHERE r.environment=? AND j.value=b.k AND r.released=0) AS active,
        (SELECT min(r.lease_expires_at_ms) FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j WHERE r.environment=? AND j.value=b.k AND r.released=0) AS oldest
        FROM limits b)
      SELECT d AS dimension,CASE WHEN oldest<=${nowSql} THEN 'uncertain' WHEN used>=q THEN 'quota' ELSE 'concurrency' END AS reason,
        CASE WHEN used>=q THEN (SELECT r.quota_expires_at_ms FROM agent_quota_reservations r JOIN json_each(r.bucket_keys) j
          WHERE r.environment=? AND j.value=stats.k AND r.quota_expires_at_ms>${nowSql} ORDER BY r.quota_expires_at_ms LIMIT 1) ELSE oldest END AS retryAtMs
      FROM stats WHERE oldest<=${nowSql} OR used>=q OR active>=c ORDER BY ord LIMIT 1`)
      .bind(spec,this.environment,this.environment,this.environment,this.environment).first<{dimension:QuotaDimension;reason:string;retryAtMs:number}>();
    if(blocked&&(blocked.reason==="quota"||blocked.reason==="concurrency")&&QUOTA_DIMENSIONS.includes(blocked.dimension)&&
      int(blocked.retryAtMs,nowMs+1,nowMs+86400000))
      return {kind:"reject",dimension:blocked.dimension,reason:blocked.reason,retryAtMs:blocked.retryAtMs};
    throw Error("quota reservation unavailable");
  }
  /** Called only by a trusted, already authorized admission gate before execution. */
  async bindExecution(lease:QuotaLease,ref:QuotaExecutionReference,actor:ExecutionOwner,scope:string):Promise<void>{
    if(!safeLease(lease)||!safeId(ref.id)||!int(ref.revision,1,Number.MAX_SAFE_INTEGER-2)||
      ![actor.actorId,actor.agentInstanceId,actor.clientId,actor.delegatedUserId,scope].every(safeId)||
      (ref.kind!=="task"&&ref.kind!=="approval"))throw Error("invalid execution reference");
    const table=ref.kind==="task"?"agent_tasks":"agent_approval_proposals";
    const id=ref.kind==="task"?"task_id":"id";
    const eligible=ref.kind==="task"?"x.gate='waiting_approval' AND x.approval_id IS NOT NULL":"x.state='approved'";
    const result=await this.db.prepare(`UPDATE agent_quota_reservations AS q SET execution_kind=?,execution_id=?,execution_revision=?
      WHERE q.environment=? AND q.lease_id=? AND q.owner_key=? AND q.lease_expires_at_ms=? AND q.released=0
      AND q.execution_kind IS NULL AND q.lease_expires_at_ms>${nowSql}
      AND EXISTS(SELECT 1 FROM ${table} x WHERE x.environment=q.environment AND x.${id}=? AND x.revision=?
      AND x.agent_id=? AND x.instance_id=? AND x.client_id=? AND x.requester_id=? AND x.scope_id=?
      AND x.tool_id='example_resource.rename' AND x.action='example_resource:write' AND ${eligible})
      RETURNING lease_id AS id`).bind(ref.kind,ref.id,ref.revision,this.environment,lease.id,lease.ownerKey,lease.expiresAtMs,
      ref.id,ref.revision,actor.actorId,actor.agentInstanceId,actor.clientId,actor.delegatedUserId,scope).first<{id:string}>();
    if(result?.id!==lease.id)throw Error("execution binding unavailable");
  }
  async unresolved():Promise<UnresolvedQuota[]>{
    const r=await this.db.prepare(`SELECT q.lease_id AS leaseId,q.lease_expires_at_ms AS expiresAtMs,
      q.execution_kind AS kind,q.execution_id AS executionId,q.execution_revision AS revision,
      CASE WHEN ${terminalEvidence} THEN 1 ELSE 0 END AS recoverable
      FROM agent_quota_reservations q WHERE q.environment=? AND q.released=0 AND q.lease_expires_at_ms<=${nowSql}
      ORDER BY recoverable DESC,q.lease_expires_at_ms,q.lease_id LIMIT 25`).bind(this.environment).all<Omit<UnresolvedQuota,"recoverable">&{recoverable:number}>();
    if(!r.success||!r.results)throw Error("quota inspection unavailable");
    return r.results.map(x=>({...x,recoverable:x.recoverable===1}));
  }
  /** Same transaction as existing durable audit. No client-provided evidence,
   * force release or job mutation. Audit statement must abort on zero changes. */
  async reconcile(input:{leaseId:string;expectedExpiresAtMs:number;actorId:string;scopeId:string},audit:D1PreparedStatement):Promise<void>{
    if(!safeId(input.leaseId)||!int(input.expectedExpiresAtMs,1,Number.MAX_SAFE_INTEGER)||
      !safeId(input.actorId)||!safeId(input.scopeId))throw Error("invalid reconciliation command");
    const change=this.db.prepare(`UPDATE agent_quota_reservations AS q SET released=1
      WHERE q.environment=? AND q.lease_id=? AND q.lease_expires_at_ms=? AND q.released=0
      AND q.lease_expires_at_ms<=${nowSql} AND ${terminalEvidence}
      AND EXISTS(SELECT 1 FROM operation_modes m WHERE m.environment=q.environment AND m.mode='normal')
      AND EXISTS(SELECT 1 FROM users u JOIN scope_memberships m ON m.user_id=u.id
        WHERE u.id=? AND u.status='active' AND m.scope_id=? AND m.role='system_admin')`)
      .bind(this.environment,input.leaseId,input.expectedExpiresAtMs,input.actorId,input.scopeId);
    const results=await this.db.batch([change,audit]);
    if(results.length!==2||results.some(r=>!r.success||r.meta.changes!==1))throw Error("reconciliation unconfirmed");
  }
  async release(lease:QuotaLease,nowMs:number):Promise<QuotaReleaseResult>{
    await this.time(nowMs);if(!safeLease(lease))throw Error("invalid quota lease");
    const r=await this.db.prepare(`UPDATE agent_quota_reservations SET released=1
      WHERE environment=? AND lease_id=? AND owner_key=? AND lease_expires_at_ms=? AND released=0 RETURNING lease_id AS id`)
      .bind(this.environment,lease.id,lease.ownerKey,lease.expiresAtMs).first<{id:string}>();
    if(r?.id===lease.id)return "released";
    const existing=await this.db.prepare("SELECT owner_key AS ownerKey,lease_expires_at_ms AS expiresAtMs FROM agent_quota_reservations WHERE environment=? AND lease_id=?")
      .bind(this.environment,lease.id).first<{ownerKey:string;expiresAtMs:number}>();
    return existing&&(existing.ownerKey!==lease.ownerKey||existing.expiresAtMs!==lease.expiresAtMs)?"owner_mismatch":"absent";
  }
}
