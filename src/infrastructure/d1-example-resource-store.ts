import {aiRenameFence} from "./d1-operation-mode-store";
import {
  canTransitionExampleResource,
  isTerminalExampleResourceStatus,
  type ExampleResource,
  type ExampleResourceStatus,
} from "../domain/example-resource";

export type IntegrityFailureReason =
  | "not_found"
  | "stale"
  | "immutable"
  | "state_changed"
  | "invalid_transition";

export type IntegrityMutationResult =
  | { ok: true; resource: ExampleResource }
  | { ok: false; reason: IntegrityFailureReason; current: ExampleResource | null };

interface ExampleResourceRow {
  id: string;
  name: string;
  status: ExampleResourceStatus;
  version: number;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  updatedBy: string | null;
  deletedAt: string | null;
  deletedBy: string | null;
}

const normalizeActorId = (actorId: string): string => {
  const normalized = actorId.trim();
  if (!normalized || normalized.length > 128) {
    throw new TypeError("actorId must be between 1 and 128 characters");
  }
  return normalized;
};

const mapRow = (row: ExampleResourceRow): ExampleResource => ({
  id: row.id,
  name: row.name,
  status: row.status,
  version: Number(row.version),
  createdAt: row.createdAt,
  createdBy: row.createdBy,
  updatedAt: row.updatedAt,
  updatedBy: row.updatedBy,
  deletedAt: row.deletedAt,
  deletedBy: row.deletedBy,
});

const changedRows = (result: D1Result<unknown>): number => Number(result.meta?.changes ?? 0);

export const loadExampleResource = async (
  db: D1Database,
  id: string,
  options: { includeDeleted?: boolean } = {},
): Promise<ExampleResource | null> => {
  const includeDeleted = options.includeDeleted === true;
  const row = await db
    .prepare(
      `SELECT id, name, status, version,
              created_at AS createdAt, created_by AS createdBy,
              updated_at AS updatedAt, updated_by AS updatedBy,
              deleted_at AS deletedAt, deleted_by AS deletedBy
         FROM example_resources
        WHERE id = ?${includeDeleted ? "" : " AND deleted_at IS NULL"}`,
    )
    .bind(id)
    .first<ExampleResourceRow>();

  return row ? mapRow(row) : null;
};

export const createExampleResource = async (
  db: D1Database,
  input: {
    id: string;
    name: string;
    actorId: string;
    createdAt: string;
  },
): Promise<ExampleResource> => {
  const actorId = normalizeActorId(input.actorId);
  const result = await db
    .prepare(
      `INSERT INTO example_resources(
         id, name, status, version, created_at, created_by, updated_at, updated_by
       ) VALUES(?, ?, 'draft', 1, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.name,
      input.createdAt,
      actorId,
      input.createdAt,
      actorId,
    )
    .run();

  if (changedRows(result) !== 1) {
    throw new Error("example_resource_create_failed");
  }

  const created = await loadExampleResource(db, input.id);
  if (!created) {
    throw new Error("example_resource_missing_after_create");
  }
  return created;
};

const classifyMutationFailure = async (
  db: D1Database,
  id: string,
  expectedVersion: number,
  expectedStatus?: ExampleResourceStatus,
): Promise<IntegrityMutationResult> => {
  const current = await loadExampleResource(db, id);

  if (!current) {
    return { ok: false, reason: "not_found", current: null };
  }

  if (current.version !== expectedVersion) {
    return { ok: false, reason: "stale", current };
  }

  if (isTerminalExampleResourceStatus(current.status)) {
    return { ok: false, reason: "immutable", current };
  }

  if (expectedStatus && current.status !== expectedStatus) {
    return { ok: false, reason: "state_changed", current };
  }

  return { ok: false, reason: "state_changed", current };
};

const completeSuccessfulMutation = async (
  db: D1Database,
  id: string,
  options: { includeDeleted?: boolean } = {},
): Promise<IntegrityMutationResult> => {
  const resource = await loadExampleResource(db, id, options);
  if (!resource) {
    throw new Error("runtime_integrity_resource_missing_after_mutation");
  }
  return { ok: true, resource };
};

export const renameExampleResource = async (
  db: D1Database,
  input: {
    id: string;
    name: string;
    expectedVersion: number;
    changedAt: string;
    actorId: string;
    /** Internal opt-in Agent approval guard; never construct from HTTP body. */
    approval?: { environment:string;proposalId:string;scopeId:string;idempotencyKey:string;
      fingerprint:string;action:string;now:number;enforceAiStop?:boolean };
  },
): Promise<IntegrityMutationResult> => {
  const actorId = normalizeActorId(input.actorId);
  const nextVersion = input.expectedVersion + 1;
  const a=input.approval;
  const guard=a?`
    AND EXISTS(SELECT 1 FROM example_resource_scope_bindings b
      WHERE b.resource_id=example_resources.id AND b.scope_id=?)
    AND EXISTS(SELECT 1 FROM operation_modes m WHERE m.environment=? AND m.mode='normal')
    AND EXISTS(SELECT 1 FROM agent_approval_proposals p
      WHERE p.environment=? AND p.id=? AND p.state='executing' AND p.decided_by=p.approver_id
        AND p.scope_id=? AND p.resource_id=example_resources.id AND p.requester_id=?
        AND p.action=? AND p.tool_id='example_resource.rename' AND p.target_version=example_resources.version
        AND p.expires_at>? AND json_extract(p.params_json,'$.name')=?${a.enforceAiStop?" AND "+aiRenameFence("p.environment","p.agent_id"):""})
    AND EXISTS(SELECT 1 FROM idempotency_records k
      WHERE k.idempotency_key=? AND k.actor_id=? AND k.scope_id=? AND k.action=?
        AND k.fingerprint=? AND k.state='in_progress')`:"";
  const guardArgs=a?[a.scopeId,a.environment,a.environment,a.proposalId,a.scopeId,actorId,
    a.action,a.now,input.name,a.idempotencyKey,actorId,a.scopeId,a.action,a.fingerprint]:[];

  const [updateResult, changeResult] = await db.batch([
    db
      .prepare(
        `UPDATE example_resources
            SET name = ?, updated_at = ?, updated_by = ?, version = version + 1
          WHERE id = ?
            AND version = ?
            AND deleted_at IS NULL
            AND status <> 'finalized'${guard}`,
      )
      .bind(input.name, input.changedAt, actorId, input.id, input.expectedVersion,...guardArgs),
    db
      .prepare(
        `INSERT INTO example_resource_changes(
           resource_id, version, change_kind, from_status, to_status, created_at
         )
         SELECT id, version, 'rename', NULL, NULL, ?
           FROM example_resources
          WHERE id = ?
            AND version = ?
            AND deleted_at IS NULL${a?" AND changes()=1":""}
            AND NOT EXISTS (
              SELECT 1
                FROM example_resource_changes
               WHERE resource_id = ? AND version = ?
            )`,
      )
      .bind(input.changedAt, input.id, nextVersion, input.id, nextVersion),
  ]);

  const updated = changedRows(updateResult);
  const recorded = changedRows(changeResult);

  if (updated === 1 && recorded === 1) {
    return completeSuccessfulMutation(db, input.id);
  }

  if (updated !== recorded) {
    throw new Error("runtime_integrity_batch_mismatch");
  }

  return classifyMutationFailure(db, input.id, input.expectedVersion);
};

export const transitionExampleResourceStatus = async (
  db: D1Database,
  input: {
    id: string;
    fromStatus: ExampleResourceStatus;
    toStatus: ExampleResourceStatus;
    expectedVersion: number;
    changedAt: string;
    actorId: string;
  },
): Promise<IntegrityMutationResult> => {
  if (!canTransitionExampleResource(input.fromStatus, input.toStatus)) {
    return { ok: false, reason: "invalid_transition", current: null };
  }

  const actorId = normalizeActorId(input.actorId);
  const nextVersion = input.expectedVersion + 1;

  const [updateResult, changeResult] = await db.batch([
    db
      .prepare(
        `UPDATE example_resources
            SET status = ?, updated_at = ?, updated_by = ?, version = version + 1
          WHERE id = ?
            AND version = ?
            AND deleted_at IS NULL
            AND status = ?
            AND status <> 'finalized'`,
      )
      .bind(
        input.toStatus,
        input.changedAt,
        actorId,
        input.id,
        input.expectedVersion,
        input.fromStatus,
      ),
    db
      .prepare(
        `INSERT INTO example_resource_changes(
           resource_id, version, change_kind, from_status, to_status, created_at
         )
         SELECT id, version, 'status_transition', ?, ?, ?
           FROM example_resources
          WHERE id = ?
            AND version = ?
            AND deleted_at IS NULL
            AND status = ?
            AND NOT EXISTS (
              SELECT 1
                FROM example_resource_changes
               WHERE resource_id = ? AND version = ?
            )`,
      )
      .bind(
        input.fromStatus,
        input.toStatus,
        input.changedAt,
        input.id,
        nextVersion,
        input.toStatus,
        input.id,
        nextVersion,
      ),
  ]);

  const updated = changedRows(updateResult);
  const recorded = changedRows(changeResult);

  if (updated === 1 && recorded === 1) {
    return completeSuccessfulMutation(db, input.id);
  }

  if (updated !== recorded) {
    throw new Error("runtime_integrity_batch_mismatch");
  }

  return classifyMutationFailure(
    db,
    input.id,
    input.expectedVersion,
    input.fromStatus,
  );
};

const classifySoftDeleteFailure = async (
  db: D1Database,
  id: string,
  expectedVersion: number,
): Promise<IntegrityMutationResult> => {
  const current = await loadExampleResource(db, id, { includeDeleted: true });
  if (!current) {
    return { ok: false, reason: "not_found", current: null };
  }
  if (current.version !== expectedVersion) {
    return { ok: false, reason: "stale", current };
  }
  return { ok: false, reason: "state_changed", current };
};

export const softDeleteExampleResource = async (
  db: D1Database,
  input: {
    id: string;
    expectedVersion: number;
    changedAt: string;
    actorId: string;
  },
): Promise<IntegrityMutationResult> => {
  const actorId = normalizeActorId(input.actorId);
  const result = await db
    .prepare(
      `UPDATE example_resources
          SET deleted_at = ?, deleted_by = ?,
              updated_at = ?, updated_by = ?, version = version + 1
        WHERE id = ?
          AND version = ?
          AND deleted_at IS NULL`,
    )
    .bind(
      input.changedAt,
      actorId,
      input.changedAt,
      actorId,
      input.id,
      input.expectedVersion,
    )
    .run();

  if (changedRows(result) === 1) {
    return completeSuccessfulMutation(db, input.id, { includeDeleted: true });
  }
  return classifySoftDeleteFailure(db, input.id, input.expectedVersion);
};

export const restoreExampleResource = async (
  db: D1Database,
  input: {
    id: string;
    expectedVersion: number;
    changedAt: string;
    actorId: string;
  },
): Promise<IntegrityMutationResult> => {
  const actorId = normalizeActorId(input.actorId);
  const result = await db
    .prepare(
      `UPDATE example_resources
          SET deleted_at = NULL, deleted_by = NULL,
              updated_at = ?, updated_by = ?, version = version + 1
        WHERE id = ?
          AND version = ?
          AND deleted_at IS NOT NULL`,
    )
    .bind(input.changedAt, actorId, input.id, input.expectedVersion)
    .run();

  if (changedRows(result) === 1) {
    return completeSuccessfulMutation(db, input.id);
  }
  return classifySoftDeleteFailure(db, input.id, input.expectedVersion);
};
