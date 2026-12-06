import {aiRenameFence} from "../../infrastructure/d1-operation-mode-store";
import type { AgentApprovalStore, AgentApprovalRecord, AgentApprovalChange, AgentProposalSnapshot,
  AgentApprovalState } from "./agent-approval-store";

const table="agent_approval_proposals";
interface Row {
  environment:string;id:string;agent_id:string;instance_id:string;client_id:string;
  requester_id:string;approver_id:string;scope_id:string;resource_id:string;tool_id:string;action:string;
  policy_version:number;target_version:number;params_json:string;reason:string;expires_at:number;
  state:AgentApprovalState;revision:number;workflow_id:string|null;decided_by:string|null;
}
const map=(r:Row):AgentApprovalRecord=>({environment:r.environment,id:r.id,
  agent:{actorType:"agent",actorId:r.agent_id,agentInstanceId:r.instance_id,clientId:r.client_id,
    delegatedUserId:r.requester_id},requesterId:r.requester_id,approverId:r.approver_id,
  scopeId:r.scope_id,resourceId:r.resource_id,toolId:r.tool_id,action:r.action,
  policyVersion:r.policy_version,targetVersion:r.target_version,paramsJson:r.params_json,
  reason:r.reason,expiresAt:r.expires_at,state:r.state,revision:r.revision,
  workflowId:r.workflow_id,decidedBy:r.decided_by});
const binding="w.environment=p.environment AND w.resource_type='agent_action_approval' "+
  "AND w.resource_id=p.id AND w.submission_key=p.id AND w.requester_id=p.requester_id "+
  "AND w.definition_key='agent_action_approval' AND w.definition_version=1";
const decisionEvidence=(transition:string,state:string,itemStatus:string)=>`EXISTS (
  SELECT 1 FROM workflow_instances w
  JOIN workflow_transitions t ON t.workflow_instance_id=w.id AND t.environment=w.environment
  JOIN workflow_work_items i ON i.id=t.work_item_id AND i.workflow_instance_id=w.id AND i.environment=w.environment
  WHERE w.id=p.workflow_id AND ${binding} AND w.state='${state}' AND w.version=2
    AND t.sequence=2 AND t.transition='${transition}' AND t.actor_id=p.approver_id
    AND t.definition_version=1 AND t.to_state=w.state AND i.sequence=1 AND i.version=2
    AND i.step_key='human_decision' AND i.status='${itemStatus}'
    AND i.assignee_principal=p.approver_id AND i.completed_by=p.approver_id)`;
const approvedEvidence=decisionEvidence("approve","completed","approved");
const validNow=(n:number)=>Number.isSafeInteger(n)&&n>=0;
export type ApprovalReconciliation="not_found"|"consistent"|"binding_interrupted"|
  "decision_interrupted"|"execution_unconfirmed"|"workflow_mismatch";
/** SQL CAS: no process-local lock, no automatic recovery or claim reuse. */
export class D1AgentApprovalStore implements AgentApprovalStore {
  constructor(private readonly db:D1Database,private readonly enforceAiStop=false){}
  async create(p:AgentProposalSnapshot):Promise<boolean>{
    if(p.requesterId!==p.agent.delegatedUserId||p.agent.actorType!=="agent")throw new TypeError("Invalid proposal actor");
    const r=await this.db.prepare(`INSERT INTO ${table} (environment,id,agent_id,instance_id,client_id,
      requester_id,approver_id,scope_id,resource_id,tool_id,action,policy_version,target_version,
      params_json,reason,expires_at,state,revision) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'initializing',1 WHERE ${this.enforceAiStop?aiRenameFence("?","?"):"1"}
      ON CONFLICT(environment,id) DO NOTHING RETURNING id`)
      .bind(p.environment,p.id,p.agent.actorId,p.agent.agentInstanceId,p.agent.clientId,p.requesterId,
        p.approverId,p.scopeId,p.resourceId,p.toolId,p.action,p.policyVersion,p.targetVersion,
        p.paramsJson,p.reason,p.expiresAt,...(this.enforceAiStop?[p.environment,p.environment,p.agent.actorId]:[])).first<{id:string}>();
    return r!==null;
  }
  async get(environment:string,id:string):Promise<AgentApprovalRecord|null>{
    const r=await this.db.prepare(`SELECT * FROM ${table} WHERE environment=? AND id=?`)
      .bind(environment,id).first<Row>();return r?map(r):null;
  }
  async advance(environment:string,id:string,revision:number,change:AgentApprovalChange):Promise<AgentApprovalRecord|null>{
    if(!Number.isSafeInteger(revision)||revision<1||revision>=Number.MAX_SAFE_INTEGER)return null;
    let set:string,where:string;
    let args:(string|number)[]=[],conditions:(string|number)[]=[];
    switch(change.kind){
      case "bind":
        set="state='pending',workflow_id=?";args=[change.workflowId];
        where=`p.state='initializing' AND EXISTS(SELECT 1 FROM workflow_instances w
          JOIN workflow_work_items i ON i.workflow_instance_id=w.id AND i.environment=w.environment
          WHERE w.id=? AND ${binding} AND w.state='active' AND w.version=1
          AND i.sequence=1 AND i.version=1 AND i.status='open' AND i.step_key='human_decision'
          AND i.assignee_principal=p.approver_id)`;conditions=[change.workflowId];break;
      case "approve":case "reject":case "revise":{
        if(!validNow(change.now))return null;
        const [next,transition,workflowState,itemStatus]=change.kind==="approve"
          ?["approved","approve","completed","approved"]:change.kind==="reject"
          ?["rejected","reject","rejected","rejected"]:["revision_required","return","awaiting_resubmission","returned"];
        set="state=?,decided_by=?";args=[next,change.actorId];
        where=`p.state='pending' AND p.approver_id=? AND p.approver_id<>p.requester_id
          AND p.expires_at>? AND ${decisionEvidence(transition,workflowState,itemStatus)}`;
        conditions=[change.actorId,change.now];break;
      }
      case "expire":
        if(!validNow(change.now))return null;
        set="state='expired'";where="p.state IN ('pending','approved') AND p.expires_at<=?";
        conditions=[change.now];break;
      case "claim":
        if(!validNow(change.now))return null;
        set="state='executing'";where=`p.state='approved' AND p.decided_by=p.approver_id
          AND p.approver_id<>p.requester_id AND p.expires_at>? AND ${approvedEvidence}`;
        conditions=[change.now];break;
      case "success":case "unknown":
        set="state=?";args=[change.kind==="success"?"executed":"unknown"];
        where="p.state='executing'";break;
      default:return null;
    }
    const r=await this.db.prepare(`UPDATE ${table} AS p SET ${set},revision=revision+1
      WHERE p.environment=? AND p.id=? AND p.revision=? AND ${where}${this.enforceAiStop&&change.kind==="claim"?" AND "+aiRenameFence("p.environment","p.agent_id"):""} RETURNING *`)
      .bind(...args,environment,id,revision,...conditions).first<Row>();
    return r?map(r):null;
  }
  /** Read-only classification, for an authorized operator adapter. Never promotes a state. */
  async inspect(environment:string,id:string):Promise<ApprovalReconciliation>{
    const row=await this.db.prepare(`SELECT p.state,
      CASE WHEN EXISTS(SELECT 1 FROM workflow_instances w WHERE w.id=p.workflow_id AND ${binding})
        THEN 1 ELSE 0 END AS bound,
      (SELECT w.state FROM workflow_instances w WHERE w.id=p.workflow_id AND ${binding}) AS workflowState,
      CASE WHEN ${approvedEvidence} THEN 1 ELSE 0 END AS approved
      FROM ${table} p WHERE p.environment=? AND p.id=?`)
      .bind(environment,id).first<{state:AgentApprovalState;bound:number;workflowState:string|null;approved:number}>();
    if(!row)return "not_found";
    if(row.state==="initializing")return "binding_interrupted";
    if(row.state==="executing"||row.state==="unknown")return "execution_unconfirmed";
    if(row.bound!==1)return "workflow_mismatch";
    if(row.state==="pending"&&row.workflowState!=="active")return "decision_interrupted";
    if(row.state==="approved"&&row.approved!==1)return "workflow_mismatch";
    return "consistent";
  }
}
