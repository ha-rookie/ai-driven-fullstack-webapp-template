import type { AuditActorIdentity } from "../audit/types";

export type AgentApprovalState = "initializing" | "pending" | "approved" |
  "rejected" | "revision_required" | "expired" | "executing" | "executed" | "unknown";

export interface AgentProposalSnapshot {
  readonly id: string;
  readonly environment: string;
  readonly agent: Extract<AuditActorIdentity,{actorType:"agent"}>;
  readonly requesterId: string;
  readonly approverId: string;
  readonly scopeId: string;
  readonly resourceId: string;
  readonly toolId: string;
  readonly action: string;
  readonly policyVersion: number;
  readonly targetVersion: number;
  readonly paramsJson: string;
  readonly reason: string;
  readonly expiresAt: number;
}
export interface AgentApprovalRecord extends AgentProposalSnapshot {
  readonly state: AgentApprovalState;
  readonly revision: number;
  readonly workflowId: string | null;
  readonly decidedBy: string | null;
}
export type AgentApprovalChange =
  | { readonly kind: "bind"; readonly workflowId: string }
  | { readonly kind: "approve" | "reject" | "revise"; readonly actorId: string; readonly now: number }
  | { readonly kind: "expire" | "claim"; readonly now: number }
  | { readonly kind: "success" | "unknown" };

/** Trusted persistence port: create is insert-only; advance must atomically compare
 * environment, id, revision, state, approver and expiry, and never replace snapshot.
 * A failed/uncertain claim must not invoke the operation. No claim recycling. */
export interface AgentApprovalStore {
  create(snapshot: AgentProposalSnapshot): Promise<boolean>;
  get(environment: string, id: string): Promise<AgentApprovalRecord | null>;
  advance(environment: string, id: string, expectedRevision: number,
    change: AgentApprovalChange): Promise<AgentApprovalRecord | null>;
}

const copy = (record: AgentApprovalRecord): AgentApprovalRecord =>
  ({...record, agent:{...record.agent}});

/** Local reference only; not a durable or distributed store. No awaits between
 * compare and write. The same store instance must be shared by local callers. */
export class InMemoryAgentApprovalStore implements AgentApprovalStore {
  private readonly records = new Map<string, AgentApprovalRecord>();
  private key(environment:string,id:string) { return JSON.stringify([environment,id]); }
  async create(snapshot:AgentProposalSnapshot):Promise<boolean> {
    const key=this.key(snapshot.environment,snapshot.id);
    if(this.records.has(key))return false;
    this.records.set(key,copy({...snapshot,state:"initializing",revision:1,workflowId:null,decidedBy:null}));
    return true;
  }
  async get(environment:string,id:string):Promise<AgentApprovalRecord|null> {
    const record=this.records.get(this.key(environment,id));
    return record?copy(record):null;
  }
  async advance(environment:string,id:string,expectedRevision:number,
    change:AgentApprovalChange):Promise<AgentApprovalRecord|null> {
    const key=this.key(environment,id), record=this.records.get(key);
    if(!record||record.revision!==expectedRevision)return null;
    let next:AgentApprovalRecord;
    switch(change.kind) {
      case "bind":
        if(record.state!=="initializing"||!change.workflowId)return null;
        next={...record,state:"pending",workflowId:change.workflowId};break;
      case "approve":case "reject":case "revise":
        if(record.state!=="pending"||change.actorId!==record.approverId||
          change.actorId===record.requesterId||!Number.isSafeInteger(change.now)||change.now>=record.expiresAt)return null;
        next={...record,decidedBy:change.actorId,state:change.kind==="approve"?"approved":
          change.kind==="reject"?"rejected":"revision_required"};break;
      case "expire":
        if((record.state!=="pending"&&record.state!=="approved")||
          !Number.isSafeInteger(change.now)||change.now<record.expiresAt)return null;
        next={...record,state:"expired"};break;
      case "claim":
        if(record.state!=="approved"||record.decidedBy!==record.approverId||
          record.approverId===record.requesterId||!record.workflowId||
          !Number.isSafeInteger(change.now)||change.now>=record.expiresAt)return null;
        next={...record,state:"executing"};break;
      case "success":case "unknown":
        if(record.state!=="executing")return null;
        next={...record,state:change.kind==="success"?"executed":"unknown"};break;
      default:return null;
    }
    const updated={...next,revision:record.revision+1};
    this.records.set(key,updated);
    return copy(updated);
  }
}
