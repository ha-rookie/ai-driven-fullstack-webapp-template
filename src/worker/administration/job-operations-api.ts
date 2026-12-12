import { isRuntimeEnvironment, type RuntimeEnvironment } from "../../shared/runtime";
import { createScheduledJobIdentity, type AsyncJobState } from "../../shared/async-job";
import { requireAuthenticatedUser, requireScopedAuthorization, type RolePolicy } from "../authorization";
import { consoleAuditLogger, D1DurableAuditStore, type AuditLogger } from "../audit";
import { apiErrorResponse, readJsonBody, requireCsrfProtection, csrfGuardFailureResponse } from "../http";
import {
  OperationRegistry,
  OperationsApplicationService,
  OPERATIONS_POLICY_VERSION,
  type OperationRequest,
} from "../operations";
import {
  JOB_RETRY_OPERATION,
  JobRecoveryRegistry,
  createJobRetryOperationHandler,
  type RecoverableJobRecord,
} from "./job-recovery";

const JOB_VIEW_ACTION = "jobs:view";
const JOB_RETRY_ACTION = "jobs:retry";
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_FILTER_LENGTH = 128;

const defaultAuthorizationPolicy: RolePolicy = {
  [JOB_VIEW_ACTION]: ["system_admin"],
  [JOB_RETRY_ACTION]: ["system_admin"],
};

export interface JobOperationsEnvironment {
  readonly DB: D1Database;
  readonly RUNTIME_ENVIRONMENT?: string;
}

/**
 * Project-owned read adapter. The Project must attest actual schedule and
 * execution-ledger evidence through asOf; no caller input selects a source.
 */
export type ScheduledOccurrenceReader = (input: {
  readonly environment: RuntimeEnvironment;
  readonly scopeId: string;
  readonly asOf: string;
  readonly limit: number;
}) => Promise<unknown>;

export interface JobOperationsApiOptions {
  readonly authorizationPolicy?: RolePolicy;
  readonly recoveryRegistry?: JobRecoveryRegistry;
  readonly auditLogger?: AuditLogger;
  /**
   * Explicit opt-in for ALL Job Operations routes in a single-scope Project.
   * async_job_runs has no scope_id; never expose environment-wide jobs as
   * tenant-owned resources in a multi-scope application.
   */
  readonly singleScopeSummaryId?: string;
  readonly readScheduledOccurrences?: ScheduledOccurrenceReader;
}

interface JobRow {
  readonly job_id: string;
  readonly job_type: string;
  readonly idempotency_key: string;
  readonly payload_fingerprint: string;
  readonly state: AsyncJobState;
  readonly attempt: number;
  readonly requested_at: string;
  readonly started_at: string | null;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly next_attempt_at: string | null;
  readonly lease_expires_at: string | null;
  readonly progress_percent: number | null;
  readonly progress_code: string | null;
  readonly failure_code: string | null;
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const error = (requestId: string, status: number, code: string, message: string): Response =>
  apiErrorResponse({ status, code, message }, requestId);

const bounded = (value: string | null, maxLength = MAX_FILTER_LENGTH): string | undefined => {
  if (value === null) return undefined;
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new TypeError("invalid filter");
  for (const character of normalized) {
    const point = character.codePointAt(0);
    if (point !== undefined && (point < 32 || point === 127)) throw new TypeError("invalid filter");
  }
  return normalized;
};

const requiredScope = (query: URLSearchParams): string => {
  if (query.getAll("scopeId").length !== 1) throw new TypeError("scopeId required exactly once");
  const scopeId = bounded(query.get("scopeId"));
  if (!scopeId) throw new TypeError("scopeId required");
  return scopeId;
};

const isConfiguredScope = (options: JobOperationsApiOptions, scopeId: string): boolean =>
  !!options.singleScopeSummaryId && options.singleScopeSummaryId === scopeId;

const stateFilter = (value: string | null): AsyncJobState | undefined => {
  if (value === null) return undefined;
  if (
    value === "pending" || value === "running" || value === "retrying"
    || value === "completed" || value === "failed" || value === "dead_letter"
  ) return value;
  throw new TypeError("invalid state");
};

const limit = (value: string | null): number => {
  if (value === null) return DEFAULT_LIMIT;
  if (!/^\d{1,2}$/u.test(value)) throw new TypeError("invalid limit");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) throw new TypeError("invalid limit");
  return parsed;
};

// An observation, never a persisted Job state or authority to retry.
const observeLease = (row: JobRow, observedAt: number): "POSSIBLY_STUCK" | "UNKNOWN" | "NO_FINDING" | "NOT_APPLICABLE" => {
  if (row.state !== "running") return "NOT_APPLICABLE";
  if (typeof row.lease_expires_at !== "string") return "UNKNOWN";
  const expiresAt = Date.parse(row.lease_expires_at);
  if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== row.lease_expires_at) return "UNKNOWN";
  return expiresAt <= observedAt ? "POSSIBLY_STUCK" : "NO_FINDING";
};

const OCCURRENCE_LIMIT = 20;
type OccurrenceStatus = "NO_WORK" | "MISSED" | "EXECUTION_OBSERVED" | "UNKNOWN";
type ScheduleObservation = {
  readonly state: "OBSERVED" | "NOT_MONITORED" | "UNKNOWN";
  readonly items: readonly {
    readonly occurrenceId: string;
    readonly scheduleKey: string;
    readonly scheduledFor: string;
    readonly deadlineAt: string;
    readonly status: OccurrenceStatus;
  }[];
};
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
const canonicalTime = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const observeScheduledOccurrences = async (
  reader: ScheduledOccurrenceReader | undefined,
  environment: RuntimeEnvironment, scopeId: string, asOf: string,
): Promise<ScheduleObservation> => {
  if (!reader) return { state: "NOT_MONITORED", items: [] };
  try {
    const snapshot = asRecord(await reader({ environment, scopeId, asOf, limit: OCCURRENCE_LIMIT }));
    if (!snapshot || snapshot.environment !== environment || snapshot.scopeId !== scopeId
      || snapshot.observedAt !== asOf || !Array.isArray(snapshot.items)
      || snapshot.items.length > OCCURRENCE_LIMIT) throw new Error("Invalid schedule evidence");
    const ids = new Set<string>();
    const items: ScheduleObservation["items"][number][] = [];
    for (const raw of snapshot.items) {
      const item = asRecord(raw);
      if (!item || typeof item.scheduleKey !== "string" || !canonicalTime(item.scheduledFor)
        || !canonicalTime(item.deadlineAt) || item.deadlineAt < item.scheduledFor
        || !["NO_WORK", "NOT_STARTED_CONFIRMED", "STARTED", "UNKNOWN"].includes(String(item.result))) {
        throw new Error("Invalid occurrence evidence");
      }
      const identity = createScheduledJobIdentity(item.scheduleKey, new Date(item.scheduledFor));
      if (ids.has(identity.jobId)) throw new Error("Duplicate occurrence evidence");
      ids.add(identity.jobId);
      let status: OccurrenceStatus = "UNKNOWN";
      // A positive result must be observed in this occurrence's time window.
      // NOT_STARTED_CONFIRMED is an explicit ledger attestation, never row absence.
      if (canonicalTime(item.resultObservedAt) && item.resultObservedAt >= item.scheduledFor
        && item.resultObservedAt <= asOf && item.scheduledFor <= asOf) {
        if (item.result === "NO_WORK") status = "NO_WORK";
        else if (item.result === "STARTED") status = "EXECUTION_OBSERVED";
        else if (item.result === "NOT_STARTED_CONFIRMED" && item.deadlineAt <= asOf
          && item.resultObservedAt >= item.deadlineAt) status = "MISSED";
      }
      items.push({ occurrenceId: identity.jobId, scheduleKey: item.scheduleKey,
        scheduledFor: identity.scheduledFor, deadlineAt: item.deadlineAt, status });
    }
    return { state: "OBSERVED", items };
  } catch {
    return { state: "UNKNOWN", items: [] };
  }
};

const toRecoverable = (row: JobRow): RecoverableJobRecord => ({
  jobId: row.job_id,
  type: row.job_type,
  idempotencyKey: row.idempotency_key,
  payloadFingerprint: row.payload_fingerprint,
  state: row.state,
  attempt: row.attempt,
  updatedAt: row.updated_at,
  ...(row.failure_code === null ? {} : { failureCode: row.failure_code }),
});

const loadJob = async (
  db: D1Database,
  environment: RuntimeEnvironment,
  jobId: string,
): Promise<JobRow | null> => db.prepare(`
  SELECT
    job_id, job_type, idempotency_key, payload_fingerprint, state, attempt, requested_at, started_at, updated_at,
    completed_at, next_attempt_at, progress_percent, progress_code, failure_code
  FROM async_job_runs
  WHERE environment = ? AND job_id = ?
  LIMIT 1
`).bind(environment, jobId).first<JobRow>();

type JobAuthorizationResult =
  | { readonly ok: true; readonly actorId: string }
  | { readonly ok: false; readonly response: Response };

const authorize = async (
  request: Request,
  env: JobOperationsEnvironment,
  requestId: string,
  policy: RolePolicy,
  action: string,
  scopeId: string,
): Promise<JobAuthorizationResult> => {
  let authentication;
  try {
    authentication = await requireAuthenticatedUser(request, env.DB);
  } catch {
    return { ok: false, response: error(requestId, 503, "authentication_unavailable", "Authentication is unavailable") };
  }
  if (!authentication.allowed) {
    return { ok: false, response: error(requestId, authentication.status, authentication.code, authentication.message) };
  }
  try {
    const decision = await requireScopedAuthorization({
      db: env.DB,
      userId: authentication.user.id,
      policy,
      action,
      requestedScopeId: scopeId,
      resourceScopeId: scopeId,
    });
    if (!decision.allowed) {
      return { ok: false, response: error(requestId, decision.status, decision.code, decision.message) };
    }
    return { ok: true, actorId: authentication.user.id };
  } catch {
    return { ok: false, response: error(requestId, 503, "authorization_unavailable", "Authorization is unavailable") };
  }
};

const retryRequest = (
  environment: RuntimeEnvironment,
  job: RecoverableJobRecord,
  scopeId: string,
  requestId: string,
  reason?: string,
): OperationRequest => ({
  definition: JOB_RETRY_OPERATION,
  actorKind: "HUMAN",
  environment,
  target: { resourceType: "async_job", resourceId: job.jobId, scopeId },
  affectedCount: 1,
  ...(reason ? { reason } : {}),
  correlationId: requestId,
});

const retryRoute = (pathname: string): { jobId: string; preview: boolean } | null => {
  const match = pathname.match(/^\/api\/admin\/jobs\/([^/]+)\/retry(?:\/(preview))?$/u);
  if (!match) return null;
  try {
    const jobId = decodeURIComponent(match[1]).trim();
    if (!jobId || jobId.length > MAX_FILTER_LENGTH) return null;
    return { jobId, preview: match[2] === "preview" };
  } catch {
    return null;
  }
};

export const handleJobOperationsApi = async (
  request: Request,
  env: JobOperationsEnvironment,
  requestId: string,
  options: JobOperationsApiOptions = {},
): Promise<Response | null> => {
  const url = new URL(request.url);
  const retry = retryRoute(url.pathname);
  const isSummary = url.pathname === "/api/admin/jobs/summary";
  if (url.pathname !== "/api/admin/jobs" && !isSummary && !retry) return null;

  const environment = env.RUNTIME_ENVIRONMENT;
  if (!environment || !isRuntimeEnvironment(environment)) {
    return error(requestId, 503, "runtime_environment_required", "Runtime environment is unavailable");
  }

  const policy = options.authorizationPolicy ?? defaultAuthorizationPolicy;
  const recoveryRegistry = options.recoveryRegistry ?? new JobRecoveryRegistry();

  if (isSummary) {
    if (request.method !== "GET") {
      return error(requestId, 405, "method_not_allowed", "Method not allowed");
    }
    let scopeId: string;
    try {
      // No caller-defined filters: this is a fixed, environment-wide snapshot.
      if ([...url.searchParams.keys()].some((key) => key !== "scopeId")
        || url.searchParams.getAll("scopeId").length !== 1) {
        throw new TypeError("Invalid summary query");
      }
      scopeId = requiredScope(url.searchParams);
    } catch {
      return error(requestId, 400, "invalid_job_query", "Job query is invalid");
    }

    const auth = await authorize(request, env, requestId, policy, JOB_VIEW_ACTION, scopeId);
    if (!auth.ok) return auth.response;
    if (!isConfiguredScope(options, scopeId)) {
      return error(requestId, 404, "job_summary_unavailable", "Job summary is not available for this scope");
    }

    try {
      // One indexed D1 query, not a limited list or all-time event counter.
      // Current state counts (failed/dead_letter) may change after this read.
      const result = await env.DB.prepare(`
        SELECT state, COUNT(*) AS total
        FROM async_job_runs
        WHERE environment = ? AND state IN ('failed', 'dead_letter')
        GROUP BY state
      `).bind(environment).all<{ state: string; total: number }>();
      if (asRecord(result)?.success === false || !Array.isArray(result.results)) {
        throw new Error("Job summary result unavailable");
      }
      let failed = 0;
      let deadLetter = 0;
      const seen = new Set<string>();
      for (const row of result.results) {
        if (seen.has(row.state)) throw new Error("Duplicate job state count");
        seen.add(row.state);
        if (!Number.isSafeInteger(row.total) || row.total < 0) {
          throw new Error("Invalid count");
        }
        if (row.state === "failed") failed = row.total;
        else if (row.state === "dead_letter") deadLetter = row.total;
        else throw new Error("Unexpected job state");
      }
      return json({
        coverage: "environment",
        environment,
        counts: { failed, deadLetter },
        observedAt: new Date().toISOString(),
      });
    } catch {
      return error(requestId, 503, "job_operations_unavailable", "Job operations are unavailable");
    }
  }

  if (url.pathname === "/api/admin/jobs") {
    if (request.method !== "GET") {
      return error(requestId, 405, "method_not_allowed", "Method not allowed");
    }

    let scopeId: string;
    try {
      scopeId = requiredScope(url.searchParams);
    } catch {
      return error(requestId, 400, "invalid_job_query", "Job query is invalid");
    }

    const auth = await authorize(request, env, requestId, policy, JOB_VIEW_ACTION, scopeId);
    if (!auth.ok) return auth.response;
    if (!isConfiguredScope(options, scopeId)) {
      return error(requestId, 404, "job_operations_unavailable", "Job operations are unavailable for this scope");
    }

    let state: AsyncJobState | undefined;
    let jobType: string | undefined;
    let pageSize: number;
    try {
      state = stateFilter(url.searchParams.get("state"));
      jobType = bounded(url.searchParams.get("type"));
      pageSize = limit(url.searchParams.get("limit"));
    } catch {
      return error(requestId, 400, "invalid_job_query", "Job query is invalid");
    }

    try {
      const where = ["environment = ?"];
      const values: (string | number)[] = [environment];
      if (state) {
        where.push("state = ?");
        values.push(state);
      }
      if (jobType) {
        where.push("job_type = ?");
        values.push(jobType);
      }
      values.push(pageSize);

      const result = await env.DB.prepare(`
        SELECT
          job_id, job_type, idempotency_key, payload_fingerprint, state, attempt, requested_at, started_at, updated_at,
          completed_at, next_attempt_at, lease_expires_at, progress_percent, progress_code, failure_code
        FROM async_job_runs
        WHERE ${where.join(" AND ")}
        ORDER BY updated_at DESC, job_id DESC
        LIMIT ?
      `).bind(...values).all<JobRow>();

      if (asRecord(result)?.success === false || !Array.isArray(result.results)) {
        throw new Error("Job list result unavailable");
      }
      const observedAt = Date.now();
      const scheduleObservation = await observeScheduledOccurrences(options.readScheduledOccurrences,
        environment, scopeId, new Date(observedAt).toISOString());
      return json({
        scheduleObservation,
        items: result.results.map((row) => {
          const adapter = recoveryRegistry.get(row.job_type);
          const terminal = row.state === "failed" || row.state === "dead_letter";
          return {
            jobId: row.job_id,
            type: row.job_type,
            state: row.state,
            leaseObservation: observeLease(row, observedAt),
            attempt: row.attempt,
            requestedAt: row.requested_at,
            startedAt: row.started_at,
            updatedAt: row.updated_at,
            completedAt: row.completed_at,
            nextAttemptAt: row.next_attempt_at,
            progress: row.progress_percent === null ? null : {
              percent: row.progress_percent,
              code: row.progress_code,
            },
            failureCode: row.failure_code,
            retry: {
              available: terminal && adapter !== null,
              reason: !terminal
                ? "job_not_terminal"
                : adapter === null
                  ? "recovery_adapter_not_registered"
                  : null,
            },
          };
        }),
        limit: pageSize,
      });
    } catch {
      return error(requestId, 503, "job_operations_unavailable", "Job operations are unavailable");
    }
  }

  if (!retry) return null;
  let scopeId: string;
  try {
    scopeId = requiredScope(url.searchParams);
  } catch {
    return error(requestId, 400, "invalid_job_query", "Job query is invalid");
  }

  if (retry.preview) {
    if (request.method !== "GET") return error(requestId, 405, "method_not_allowed", "Method not allowed");
  } else if (request.method !== "POST") {
    return error(requestId, 405, "method_not_allowed", "Method not allowed");
  }

  const auth = await authorize(request, env, requestId, policy, JOB_RETRY_ACTION, scopeId);
  if (!auth.ok) return auth.response;
  if (!isConfiguredScope(options, scopeId)) {
    return error(requestId, 404, "job_operations_unavailable", "Job operations are unavailable for this scope");
  }

  let row: JobRow | null;
  try {
    row = await loadJob(env.DB, environment, retry.jobId);
  } catch {
    return error(requestId, 503, "job_operations_unavailable", "Job operations are unavailable");
  }
  if (!row) return error(requestId, 404, "job_not_found", "Job was not found");
  const job = toRecoverable(row);
  if (job.state !== "failed" && job.state !== "dead_letter") {
    return error(requestId, 409, "job_not_retryable", "Job is not in a terminal failure state");
  }
  const adapter = recoveryRegistry.get(job.type);
  if (!adapter) {
    return error(requestId, 409, "job_retry_unavailable", "No safe recovery adapter is registered for this job type");
  }

  const service = new OperationsApplicationService(
    new OperationRegistry([createJobRetryOperationHandler({ environment, job, adapter })]),
    options.auditLogger ?? consoleAuditLogger,
    new D1DurableAuditStore({ db: env.DB, environment }),
  );

  if (retry.preview) {
    const operationRequest = retryRequest(environment, job, scopeId, requestId);
    const preview = service.preview({ allowed: true }, operationRequest);
    return json({ preview, policyVersion: OPERATIONS_POLICY_VERSION, expectedUpdatedAt: job.updatedAt, expectedAttempt: job.attempt });
  }

  const csrf = await requireCsrfProtection(request);
  if (!csrf.allowed) return csrfGuardFailureResponse(csrf, requestId);

  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    return apiErrorResponse(
      { status: bodyResult.status, code: bodyResult.code, message: bodyResult.message },
      requestId,
    );
  }
  const body = bodyResult.value as Record<string, unknown>;
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  const confirmed = body.confirmed === true;
  const previewPolicyVersion =
    typeof body.previewPolicyVersion === "string" ? body.previewPolicyVersion : "";
  if (!reason || reason.length > 200 || !confirmed || !previewPolicyVersion) {
    return error(requestId, 400, "invalid_retry_request", "Reason, confirmation, and preview policy version are required");
  }

  // Bind the POST to the precise failure generation that the human reviewed.
  if (body.expectedUpdatedAt !== job.updatedAt || body.expectedAttempt !== job.attempt) {
    return error(requestId, 409, "job_retry_stale", "Job changed; review the current state before retrying");
  }

  const operationRequest = retryRequest(environment, job, scopeId, requestId, reason);
  const preview = service.preview({ allowed: true }, operationRequest);
  const result = await service.execute(
    operationRequest,
    preview,
    {
      actorId: auth.actorId,
      requestContext: { requestId, method: request.method, path: url.pathname },
      previewPolicyVersion,
      evidence: { confirmed, reason },
      executionId: crypto.randomUUID(),
    },
  );
  return json(result, result.execution.result === "SUCCESS" ? 200 :
    result.execution.result === "UNKNOWN" || result.execution.result === "PARTIAL" ? 503 : 409);
};
