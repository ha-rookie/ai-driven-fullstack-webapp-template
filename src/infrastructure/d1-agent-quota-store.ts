import type {AgentQuotaStore,QuotaAcquireInput,QuotaAcquireResult,QuotaLease,QuotaReleaseResult,QuotaDimension} from "../worker/authorization/agent-rate-limit";
import {QUOTA_DIMENSIONS} from "../worker/authorization/agent-rate-limit";
import type {RateLimitStoreIncrement} from "../worker/http/rate-limit";

const nowSql="CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)";
const int=(v:unknown,min:number,max:number):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const hash=(v:string)=>/^[0-9a-f]{64}$/u.test(v);
const safeLease=(l:QuotaLease)=>/^[A-Za-z0-9._:-]{1,128}$/u.test(l.id)&&hash(l.ownerKey)&&int(l.expiresAtMs,1,Number.MAX_SAFE_INTEGER);
const maxRows=100000;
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
