import {
  isOperationMode, isSafeOperationMetadata, OperationModeUnavailableError,
  type OperationModeState, type OperationModeStore, type OperationModeUpdate,
  type OperationModeUpdateResult,
} from "../domain/operation-mode";
import { parseRuntimeEnvironment, systemClock, type Clock, type RuntimeEnvironment } from "../shared/runtime";

const columns = "environment, mode, version, updated_at AS updatedAt, updated_by AS updatedBy, reason";

export const AI_OPERATION_KEYS=["global","rename","triage","provider"] as const;
export type AiOperationKey=typeof AI_OPERATION_KEYS[number];
const aiColumns={global:"ai_global_enabled",rename:"ai_rename_enabled",triage:"ai_triage_enabled",provider:"ai_provider_enabled"} as const;
export interface AiOperationState {
  readonly environment:RuntimeEnvironment;readonly version:number;
  readonly global:boolean;readonly rename:boolean;readonly triage:boolean;readonly provider:boolean;
  readonly updatedAt:string|null;readonly updatedBy:string|null;readonly reason:string|null;
}
export type AiAgentStatus="active"|"disabled"|"revoked";
export interface AiAgentControlState {
  readonly agentId:string;readonly status:AiAgentStatus;readonly version:number;
}
export const isAiControlAgentId=(v:unknown):v is string=>typeof v==="string"&&
  /^agent-[A-Za-z0-9._:-]{1,122}$/u.test(v)&&
  !/^agent-(?:sk[-_]|gh[pousr]_|github_pat_|bearer_|AIza|eyJ)/iu.test(v);
interface AiRow {environment:string;version:number;global:number;rename:number;triage:number;provider:number;
  updatedAt:string|null;updatedBy:string|null;reason:string|null}
const aiProjection="environment, ai_version AS version, ai_global_enabled AS 'global', ai_rename_enabled AS rename, ai_triage_enabled AS triage, ai_provider_enabled AS provider, ai_updated_at AS updatedAt, ai_updated_by AS updatedBy, ai_reason AS reason";
/** SQL predicates used only by the existing opt-in Local AI execution adapters.
 * All identifiers are fixed server constants, not client-supplied SQL. */
export const aiRenameFence=(environmentSql:string,agentSql:string):string=>
  `EXISTS(SELECT 1 FROM operation_modes ai_mode WHERE ai_mode.environment=${environmentSql} AND ai_mode.mode='normal'
    AND ai_mode.ai_global_enabled=1 AND ai_mode.ai_rename_enabled=1)
  AND EXISTS(SELECT 1 FROM agent_identities ai_actor WHERE ai_actor.environment=${environmentSql} AND ai_actor.id=${agentSql} AND ai_actor.status='active')`;

export class D1OperationModeStore implements OperationModeStore {
  private readonly environment: RuntimeEnvironment;

  constructor(private readonly db: D1Database, environment: RuntimeEnvironment, private readonly clock: Clock = systemClock) {
    this.environment = parseRuntimeEnvironment(environment);
  }

  private validateState(value: OperationModeState): OperationModeState {
    if (value.environment !== this.environment || !isOperationMode(value.mode) ||
      !Number.isSafeInteger(value.version) || value.version < 1 ||
      typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)) ||
      !isSafeOperationMetadata(value.updatedBy, 128) || !isSafeOperationMetadata(value.reason, 512)) {
      throw new OperationModeUnavailableError("invalid_state");
    }
    return { environment: value.environment, mode: value.mode, version: value.version,
      updatedAt: value.updatedAt, updatedBy: value.updatedBy, reason: value.reason };
  }

  private async execute(statement: D1PreparedStatement): Promise<OperationModeState | null> {
    try {
      const row = await statement.first<OperationModeState>();
      return row === null ? null : this.validateState(row);
    } catch (error) {
      if (error instanceof OperationModeUnavailableError) throw error;
      throw new OperationModeUnavailableError("dependency_failure");
    }
  }

  async read(): Promise<OperationModeState> {
    try {
      const state = await this.execute(this.db.prepare(`SELECT ${columns} FROM operation_modes WHERE environment = ?`).bind(this.environment));
      if (!state) throw new OperationModeUnavailableError("missing");
      return state;
    } catch (error) {
      if (error instanceof OperationModeUnavailableError) throw error;
      throw new OperationModeUnavailableError("dependency_failure");
    }
  }

  async readAiControl():Promise<AiOperationState>{
    if(this.environment!=="local"&&this.environment!=="test")throw new OperationModeUnavailableError("invalid_state");
    const r=await this.db.prepare(`SELECT ${aiProjection} FROM operation_modes WHERE environment=?`)
      .bind(this.environment).first<AiRow>();
    if(!r||r.environment!==this.environment||!Number.isSafeInteger(r.version)||r.version<1||
      ![r.global,r.rename,r.triage,r.provider].every(v=>v===0||v===1)||
      (r.version===1?(r.updatedAt!==null||r.updatedBy!==null||r.reason!==null):
      (typeof r.updatedAt!=="string"||!Number.isFinite(Date.parse(r.updatedAt))||
        !isSafeOperationMetadata(r.updatedBy,128)||!isSafeOperationMetadata(r.reason,200))))
      throw new OperationModeUnavailableError("invalid_state");
    return {...r,environment:this.environment,global:r.global===1,rename:r.rename===1,triage:r.triage===1,provider:r.provider===1};
  }

  /** The caller supplies a required audit statement using the established
   * changes()=1 / NOT NULL batch guard (same pattern as AgentClientLifecycle).
   * No successful stop or resume without its receipt in the same D1 batch. */
  async updateAiControl(input:{key:AiOperationKey;enabled:boolean;expectedVersion:number;actorId:string;scopeId:string;reason:string},
    audit:D1PreparedStatement):Promise<void>{
    if((this.environment!=="local"&&this.environment!=="test")||!Object.hasOwn(aiColumns,input.key)||
      typeof input.enabled!=="boolean"||!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1||
      input.expectedVersion>=Number.MAX_SAFE_INTEGER||!isSafeOperationMetadata(input.actorId,128)||
      !isSafeOperationMetadata(input.scopeId,128)||!isSafeOperationMetadata(input.reason,200))
      throw new TypeError("invalid AI control change");
    const field=aiColumns[input.key];
    const change=this.db.prepare(`UPDATE operation_modes SET ${field}=?,ai_version=ai_version+1,
      ai_updated_at=?,ai_updated_by=?,ai_reason=? WHERE environment=? AND ai_version=? AND mode='normal'
      AND EXISTS(SELECT 1 FROM users u JOIN scope_memberships m ON m.user_id=u.id
        WHERE u.id=? AND u.status='active' AND m.scope_id=? AND m.role='system_admin')`)
      .bind(input.enabled?1:0,this.clock.now().toISOString(),input.actorId,input.reason,this.environment,input.expectedVersion,
        input.actorId,input.scopeId);
    const results=await this.db.batch([change,audit]);
    if(results.length!==2||results.some(r=>!r.success||r.meta.changes!==1))
      throw new OperationModeUnavailableError("dependency_failure");
  }

  /** Single snapshot of the authoritative identity and shared AI revision.
   * Never project grants, credentials, delegated users or connections. */
  async readAiAgentControl(agentId:string):Promise<AiAgentControlState|null>{
    if((this.environment!=="local"&&this.environment!=="test")||!isAiControlAgentId(agentId))
      throw new TypeError("invalid agent control target");
    const r=await this.db.prepare(`SELECT a.id AS agentId,a.status AS status,m.ai_version AS version
      FROM agent_identities a JOIN operation_modes m ON m.environment=a.environment
      WHERE a.environment=? AND a.id=?`).bind(this.environment,agentId).first<AiAgentControlState>();
    if(!r)return null;
    if(r.agentId!==agentId||!["active","disabled","revoked"].includes(r.status)||
      !Number.isSafeInteger(r.version)||r.version<1)throw new OperationModeUnavailableError("invalid_state");
    return {agentId:r.agentId,status:r.status,version:r.version};
  }

  /** Shared version serializes changes across global/tool/provider/agent.
   * The second statement must change exactly one identity, and the required
   * audit must abort on zero changes. D1 batch rolls back all three together.
   * No credential, grant, consent or client mutation; revoked is terminal. */
  async updateAiAgentControl(input:{agentId:string;enabled:boolean;expectedVersion:number;actorId:string;scopeId:string;reason:string},
    audit:D1PreparedStatement):Promise<void>{
    if((this.environment!=="local"&&this.environment!=="test")||!isAiControlAgentId(input.agentId)||
      typeof input.enabled!=="boolean"||!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1||
      input.expectedVersion>=Number.MAX_SAFE_INTEGER||!isSafeOperationMetadata(input.actorId,128)||
      !isSafeOperationMetadata(input.scopeId,128)||!isSafeOperationMetadata(input.reason,200))
      throw new TypeError("invalid agent control change");
    const expected=input.enabled?"disabled":"active",next=input.enabled?"active":"disabled";
    const version=this.db.prepare(`UPDATE operation_modes SET ai_version=ai_version+1,
      ai_updated_at=?,ai_updated_by=?,ai_reason=? WHERE environment=? AND ai_version=? AND mode='normal'
      AND EXISTS(SELECT 1 FROM users u JOIN scope_memberships m ON m.user_id=u.id
        WHERE u.id=? AND u.status='active' AND m.scope_id=? AND m.role='system_admin')
      AND EXISTS(SELECT 1 FROM agent_identities a WHERE a.environment=operation_modes.environment AND a.id=? AND a.status=?)`)
      .bind(this.clock.now().toISOString(),input.actorId,input.reason,this.environment,input.expectedVersion,
        input.actorId,input.scopeId,input.agentId,expected);
    const change=this.db.prepare(`UPDATE agent_identities SET status=? WHERE environment=? AND id=? AND status=? AND changes()=1`)
      .bind(next,this.environment,input.agentId,expected);
    const results=await this.db.batch([version,change,audit]);
    if(results.length!==3||results.some(r=>!r.success||r.meta.changes!==1))
      throw new OperationModeUnavailableError("dependency_failure");
  }

  async update(input: OperationModeUpdate): Promise<OperationModeUpdateResult> {
    if (!isOperationMode(input.mode) || !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0 || input.expectedVersion >= Number.MAX_SAFE_INTEGER ||
      !isSafeOperationMetadata(input.updatedBy, 128) || !isSafeOperationMetadata(input.reason, 512)) {
      throw new TypeError("Operation mode update is invalid");
    }
    const now = this.clock.now();
    if (!Number.isFinite(now.getTime())) throw new TypeError("Operation mode clock is invalid");
    const updatedAt = now.toISOString();
    try {
      const statement = input.expectedVersion === 0
        ? this.db.prepare(`INSERT INTO operation_modes(environment, mode, version, updated_at, updated_by, reason)
            VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT(environment) DO NOTHING RETURNING ${columns}`)
          .bind(this.environment, input.mode, updatedAt, input.updatedBy, input.reason)
        : this.db.prepare(`UPDATE operation_modes SET mode = ?, version = version + 1,
            updated_at = ?, updated_by = ?, reason = ? WHERE environment = ? AND version = ? RETURNING ${columns}`)
          .bind(input.mode, updatedAt, input.updatedBy, input.reason, this.environment, input.expectedVersion);
      const state = await this.execute(statement);
      return state ? { kind: "updated", state } : { kind: "conflict" };
    } catch (error) {
      if (error instanceof OperationModeUnavailableError) throw error;
      throw new OperationModeUnavailableError("dependency_failure");
    }
  }
}
