import type {RuntimeEnvironment} from "../shared/runtime";
import {UsageMeterError,type UsageLedger,type UsageEvent,type UsageQuery,type UsageExecutionQuery,type UsageAppendResult} from "../server/usage/usage-meter";
type Row={environment:string;occurrence_key:string;fingerprint:string;tenant_id:string;occurred_at:string;record_json:string};
const columns="environment,occurrence_key,fingerprint,tenant_id,occurred_at,record_json";
function decode(row:Row):UsageEvent{
  const e=JSON.parse(row.record_json) as UsageEvent;
  if(!e||e.environment!==row.environment||e.key!==row.occurrence_key||e.fingerprint!==row.fingerprint||
    e.tenantId!==row.tenant_id||e.occurredAt!==row.occurred_at)throw new UsageMeterError("unavailable");
  return e;
}
/** Local shared persistent adapter. Only use through trusted UsageMeter.
 * Atomic uniqueness is in D1, not a process lock. No automatic retention. */
export class D1UsageLedger implements UsageLedger{
  constructor(private readonly db:D1Database,private readonly environment:"local"|"test"){
    if(environment!=="local"&&environment!=="test")throw new UsageMeterError("invalid");
  }
  private check(env:RuntimeEnvironment,limit=1){
    if(env!==this.environment||!Number.isSafeInteger(limit)||limit<1||limit>10001)
      throw new UsageMeterError("unavailable");
  }
  async append(event:UsageEvent):Promise<UsageAppendResult>{
    this.check(event.environment);
    const row=await this.db.prepare(`INSERT INTO usage_ledger(${columns}) VALUES(?,?,?,?,?,?)
      ON CONFLICT(environment,occurrence_key) DO NOTHING RETURNING ${columns}`)
      .bind(event.environment,event.key,event.fingerprint,event.tenantId,event.occurredAt,JSON.stringify(event)).first<Row>();
    if(row)return {kind:"recorded",event:decode(row)};
    const prior=await this.db.prepare(`SELECT ${columns} FROM usage_ledger WHERE environment=? AND tenant_id=? AND occurrence_key=?`)
      .bind(this.environment,event.tenantId,event.key).first<Row>();
    if(!prior)throw new UsageMeterError("unavailable");
    const decoded=decode(prior);
    return decoded.fingerprint===event.fingerprint?{kind:"duplicate",event:decoded}:{kind:"conflict"};
  }
  private async rows(where:string,args:(string|number)[],limit:number):Promise<readonly UsageEvent[]>{
    const r=await this.db.prepare(`SELECT ${columns} FROM usage_ledger WHERE environment=? AND ${where}
      ORDER BY occurred_at,occurrence_key LIMIT ?`).bind(this.environment,...args,limit).all<Row>();
    if(!r.success||!r.results)throw new UsageMeterError("unavailable");
    return r.results.map(decode);
  }
  async list(environment:RuntimeEnvironment,q:UsageQuery,limit:number):Promise<readonly UsageEvent[]>{
    this.check(environment,limit);
    const where=["tenant_id=?","occurred_at>=?","occurred_at<?"],args:(string|number)[]=[q.tenantId,q.from,q.to];
    for(const [value,path] of [[q.unit,"$.unit"],[q.action,"$.action"],[q.subjectType,"$.subject.actorType"],
      [q.subjectId,"$.subject.actorId"],[q.delegatedUserId,"$.subject.delegatedUserId"],[q.apiClientId,"$.apiClientId"]] as const){
      if(value!==undefined){where.push("json_extract(record_json,'"+path+"')=?");args.push(value);}
    }
    return this.rows(where.join(" AND "),args,limit);
  }
  async findExecution(environment:RuntimeEnvironment,q:UsageExecutionQuery,limit:number):Promise<readonly UsageEvent[]>{
    this.check(environment,limit);
    return this.rows("tenant_id=? AND json_extract(record_json,'$.execution.kind')=? AND json_extract(record_json,'$.execution.id')=?",
      [q.tenantId,q.kind,q.id],limit);
  }
}
