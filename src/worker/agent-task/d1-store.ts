import {aiRenameFence} from "../../infrastructure/d1-operation-mode-store";
import {verifyAsyncJobEnvelope} from "../../shared/async-job/async-job";
import {AgentTaskError,type AgentTaskRecord,type AgentTaskStore} from "./lifecycle";
type Gate=AgentTaskRecord["gate"];
interface Row {
  environment:string;task_id:string;run_id:string;agent_id:string;instance_id:string;client_id:string;
  requester_id:string;scope_id:string;resource_id:string;tool_id:string;action:string;mode:"read"|"write";
  submission_key:string;fingerprint:string;correlation_id:string;created_at:string;updated_at:string;
  expires_at:number;revision:number;gate:Gate;approval_id:string|null;
}
const match=`p.environment=t.environment AND p.agent_id=t.agent_id AND p.instance_id=t.instance_id
  AND p.client_id=t.client_id AND p.requester_id=t.requester_id AND p.scope_id=t.scope_id
  AND p.resource_id=t.resource_id AND p.tool_id=t.tool_id AND p.action=t.action`;
const valid=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const local=(v:string)=>v==="local"||v==="test";
async function map(r:Row):Promise<AgentTaskRecord>{
  const target={scopeId:r.scope_id,resourceId:r.resource_id};
  const record:AgentTaskRecord={environment:r.environment,taskId:r.task_id,runId:r.run_id,
    actor:{actorType:"agent",actorId:r.agent_id,agentInstanceId:r.instance_id,clientId:r.client_id,delegatedUserId:r.requester_id},
    target,mode:r.mode,revision:r.revision,gate:r.gate,expiresAt:r.expires_at,updatedAt:r.updated_at,
    ...(r.approval_id?{approvalId:r.approval_id}:{}),
    envelope:{version:1,type:"agent.task",jobId:r.run_id,idempotencyKey:r.submission_key,correlationId:r.correlation_id,
      requestedAt:r.created_at,payloadFingerprint:r.fingerprint,payload:{taskId:r.task_id,runId:r.run_id,...target,toolId:r.tool_id,action:r.action}}};
  await verifyAsyncJobEnvelope(record.envelope);
  return record;
}
/** Only local/test metadata. #51 retains job state/lease/attempt authority. */
export class D1AgentTaskStore implements AgentTaskStore {
  constructor(private readonly db:D1Database,private readonly enforceAiStop=false){}
  private async row(sql:string,...args:(string|number)[]):Promise<AgentTaskRecord|null>{
    const r=await this.db.prepare(sql).bind(...args).first<Row>();return r?map(r):null;
  }
  async get(environment:string,taskId:string):Promise<AgentTaskRecord|null>{
    if(!local(environment))return null;
    return this.row("SELECT * FROM agent_tasks WHERE environment=? AND task_id=?",environment,taskId);
  }
  /** Exact owner and target candidate selection; caller must reauthorize each projection. */
  async queryIds(environment:string,owner:AgentTaskRecord["actor"],scopeId:string,resourceId:string,
    toolId:string,action:string,limit:number,after?:string):Promise<string[]>{
    if(!local(environment)||!Number.isSafeInteger(limit)||limit<1||limit>26)
      throw new AgentTaskError("invalid_input");
    const rows=await this.db.prepare(`SELECT task_id FROM agent_tasks
      WHERE environment=? AND agent_id=? AND instance_id=? AND client_id=? AND requester_id=?
      AND scope_id=? AND resource_id=? AND tool_id=? AND action=? AND mode='write' AND task_id>?
      ORDER BY task_id ASC LIMIT ?`).bind(environment,owner.actorId,owner.agentInstanceId,owner.clientId,
      owner.delegatedUserId,scopeId,resourceId,toolId,action,after??"",limit).all<{task_id:string}>();
    if(!rows.success||!rows.results)throw new AgentTaskError("execution_unknown");
    return rows.results.map(r=>r.task_id);
  }
  async insertOrGet(r:AgentTaskRecord):Promise<AgentTaskRecord>{
    if(!local(r.environment)||r.approvalId||r.revision!==1)throw new AgentTaskError("invalid_input");
    await verifyAsyncJobEnvelope(r.envelope);
    const fence=this.enforceAiStop?" WHERE "+aiRenameFence("?","?"):" WHERE 1";
    const inserted=await this.db.prepare(`INSERT INTO agent_tasks(environment,task_id,run_id,agent_id,instance_id,client_id,
      requester_id,scope_id,resource_id,tool_id,action,mode,submission_key,fingerprint,correlation_id,
      created_at,updated_at,expires_at,revision,gate)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?${fence} ON CONFLICT(environment,submission_key) DO NOTHING`)
      .bind(r.environment,r.taskId,r.runId,r.actor.actorId,r.actor.agentInstanceId,r.actor.clientId,
        r.actor.delegatedUserId,r.target.scopeId,r.target.resourceId,r.envelope.payload.toolId,r.envelope.payload.action,
        r.mode,r.envelope.idempotencyKey,r.envelope.payloadFingerprint,r.envelope.correlationId??r.taskId,
        r.envelope.requestedAt,r.updatedAt,r.expiresAt,r.gate,...(this.enforceAiStop?[r.environment,r.environment,r.actor.actorId]:[])).run();
    if(!inserted.success)throw new AgentTaskError("execution_unknown");
    const actual=await this.row("SELECT * FROM agent_tasks WHERE environment=? AND submission_key=?",r.environment,r.envelope.idempotencyKey);
    if(!actual)throw new AgentTaskError(this.enforceAiStop?"forbidden":"execution_unknown");return actual;
  }
  async advance(environment:string,taskId:string,revision:number,gate:Gate,updatedAt:string):Promise<AgentTaskRecord|null>{
    if(!local(environment)||!valid(revision)||!["released","cancelled","expired"].includes(gate))return null;
    const n=Date.parse(updatedAt);
    if(!valid(n)||new Date(n).toISOString()!==updatedAt)return null;
    const condition=gate==="released"?"gate='ready' AND expires_at>?":
      gate==="cancelled"?"gate IN ('ready','waiting_approval') AND expires_at>?":
      "gate IN ('ready','waiting_approval') AND expires_at<=?";
    return this.row(`UPDATE agent_tasks SET gate=?,updated_at=?,revision=revision+1
      WHERE environment=? AND task_id=? AND revision=? AND updated_at<=? AND ${condition}${this.enforceAiStop&&gate==="released"?" AND "+aiRenameFence("agent_tasks.environment","agent_tasks.agent_id"):""} RETURNING *`,
      gate,updatedAt,environment,taskId,revision,updatedAt,n);
  }
  async bindApproval(environment:string,taskId:string,revision:number,approvalId:string,now:number):Promise<AgentTaskRecord|null>{
    if(!local(environment)||!valid(revision)||!valid(now))return null;
    const at=new Date(now).toISOString();
    return this.row(`UPDATE agent_tasks AS t SET approval_id=?,revision=revision+1,updated_at=?
      WHERE environment=? AND task_id=? AND revision=? AND gate='waiting_approval' AND approval_id IS NULL
      AND expires_at>? AND updated_at<=?
      AND NOT EXISTS(SELECT 1 FROM agent_tasks x WHERE x.environment=t.environment AND x.approval_id=?)
      AND EXISTS(SELECT 1 FROM agent_approval_proposals p WHERE p.id=? AND ${match}
        AND p.state IN ('pending','approved') AND p.expires_at>?)${this.enforceAiStop?" AND "+aiRenameFence("t.environment","t.agent_id"):""} RETURNING *`,
      approvalId,at,environment,taskId,revision,now,at,approvalId,approvalId,now);
  }
  async releaseApproved(environment:string,taskId:string,revision:number,approvalId:string,approvalRevision:number,now:number):Promise<AgentTaskRecord|null>{
    if(!local(environment)||!valid(revision)||!valid(approvalRevision)||!valid(now))return null;
    const at=new Date(now).toISOString();
    return this.row(`UPDATE agent_tasks AS t SET gate='released',revision=revision+1,updated_at=?
      WHERE environment=? AND task_id=? AND revision=? AND gate='waiting_approval' AND approval_id=?
      AND expires_at>? AND updated_at<=?
      AND EXISTS(SELECT 1 FROM agent_approval_proposals p WHERE p.id=t.approval_id AND ${match}
        AND p.revision=? AND p.state='approved' AND p.decided_by=p.approver_id AND p.approver_id<>p.requester_id
        AND p.expires_at>?)${this.enforceAiStop?" AND "+aiRenameFence("t.environment","t.agent_id"):""} RETURNING *`,at,environment,taskId,revision,approvalId,now,at,approvalRevision,now);
  }
}
