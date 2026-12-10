import assert from "node:assert/strict";
import test from "node:test";

import { handleJobOperationsApi, JobRecoveryRegistry } from "../src/worker/administration";

const dbWithoutSession = {
  prepare() {
    return {
      bind() {
        return {
          first: async () => null,
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 0 } }),
        };
      },
    };
  },
} as unknown as D1Database;

test("returns null outside the job operations route", async () => {
  const response = await handleJobOperationsApi(
    new Request("https://example.test/api/admin/other"),
    { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" },
    "req-job-1",
  );
  assert.equal(response, null);
});

test("rejects mutation methods before authentication", async () => {
  const response = await handleJobOperationsApi(
    new Request("https://example.test/api/admin/jobs?scopeId=scope-1", { method: "POST" }),
    { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" },
    "req-job-2",
  );
  assert.equal(response?.status, 405);
});

test("requires authentication", async () => {
  const response = await handleJobOperationsApi(
    new Request("https://example.test/api/admin/jobs?scopeId=scope-1"),
    { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" },
    "req-job-3",
  );
  assert.equal(response?.status, 401);
});

test("rejects invalid state filter", async () => {
  const response = await handleJobOperationsApi(
    new Request("https://example.test/api/admin/jobs?scopeId=scope-1&state=unknown"),
    { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" },
    "req-job-4",
  );
  assert.equal(response?.status, 401);
});

test("summary is read-only and refuses unauthenticated callers", async () => {
  const target = "https://example.test/api/admin/jobs/summary?scopeId=workhub-company";
  const env = { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" };
  const method = await handleJobOperationsApi(new Request(target, { method: "POST" }), env, "req-summary-method", {
    singleScopeSummaryId: "workhub-company",
  });
  assert.equal(method?.status, 405);
  const anonymous = await handleJobOperationsApi(new Request(target), env, "req-summary-anonymous", {
    singleScopeSummaryId: "workhub-company",
  });
  assert.equal(anonymous?.status, 401);
  const unrelated = await handleJobOperationsApi(new Request("https://example.test/api/admin/jobs/metrics"), env, "req-summary-unknown");
  assert.equal(unrelated, null);
});

test("summary rejects arbitrary caller-defined filters and missing scope", async () => {
  const env = { DB: dbWithoutSession, RUNTIME_ENVIRONMENT: "test" };
  const options = { singleScopeSummaryId: "workhub-company" };
  for (const query of ["", "?scopeId=workhub-company&state=failed", "?scopeId=workhub-company&scopeId=workhub-company"]) {
    const response = await handleJobOperationsApi(
      new Request("https://example.test/api/admin/jobs/summary" + query),
      env, "req-summary-bad-query", options,
    );
    assert.equal(response?.status, 400);
  }
});

const configuredScope = "workhub-company";
const fixtureTime = "2026-12-10T00:00:00.000Z";
const scopedJobFixture = (role = "system_admin", state = "failed", leaseExpiresAt: string | null = null) => {
  let jobReads = 0;
  let effects = 0;
  let auditWrites = 0;
  const row = { job_id: "job-1", job_type: "test.recovery", state, attempt: 1, lease_expires_at: leaseExpiresAt,
    requested_at: fixtureTime, started_at: fixtureTime, updated_at: fixtureTime, completed_at: fixtureTime,
    next_attempt_at: null, progress_percent: null, progress_code: null, failure_code: "failed",
    idempotency_key: "private-key", payload_fingerprint: "private-fingerprint" };
  const db = {
    prepare(sql: string) {
      if (sql.includes("FROM async_job_runs")) jobReads++;
      if (sql.includes("INSERT INTO durable_audit_events")) auditWrites++;
      return { bind(...args: unknown[]) { return {
        async first() {
          if (sql.includes("FROM application_sessions")) return {
            id: "operator", displayName: null, expiresAt: "2099-01-01T00:00:00.000Z",
            lastSeenAt: new Date().toISOString(),
          };
          if (sql.includes("FROM scope_memberships")) return {
            scopeId: args[1], userId: "operator", role,
          };
          if (sql.includes("FROM async_job_runs")) return row;
          throw new Error("Unexpected query");
        },
        async all() { return { results: [row] }; },
        async run() { return { meta: { changes: 1 } }; },
      }; } };
    },
  } as unknown as D1Database;
  const registry = new JobRecoveryRegistry([{ jobType: "test.recovery", async recover() {
    effects++; return { result: "SUCCESS" };
  } }]);
  const call = (path: string, method: string, query: string, scope?: string) =>
    handleJobOperationsApi(new Request("https://example.test/api/admin/jobs" + path + query, {
      method, headers: { cookie: "app_session=test-fixture-token" },
    }), { DB: db, RUNTIME_ENVIRONMENT: "test" }, "req-job-scope",
    { singleScopeSummaryId: scope, recoveryRegistry: registry });
  return { call, counts: () => ({ jobReads, effects, auditWrites }) };
};

test("#430 configured single scope permits authorized bounded list and retry preview", async () => {
  const f = scopedJobFixture();
  const query = "?scopeId=" + configuredScope;
  const list = await f.call("", "GET", query, configuredScope);
  assert.equal(list?.status, 200);
  assert.ok(list);
  const payload = await list.json() as { items: { jobId: string }[] };
  assert.equal(payload.items[0].jobId, "job-1");
  assert.doesNotMatch(JSON.stringify(payload), /private-key|private-fingerprint/);
  const preview = await f.call("/job-1/retry/preview", "GET", query, configuredScope);
  assert.equal(preview?.status, 200);
  assert.ok(preview);
  const body = await preview.json() as { expectedAttempt: number; expectedUpdatedAt: string };
  assert.equal(body.expectedAttempt, 1);
  assert.equal(body.expectedUpdatedAt, fixtureTime);
  assert.deepEqual(f.counts(), { jobReads: 2, effects: 0, auditWrites: 0 });
});

test("#430 Job Operations denies authorized other scope and missing opt-in before resource access", async () => {
  for (const [path, method] of [["/summary", "GET"], ["", "GET"], ["/job-1/retry/preview", "GET"], ["/job-1/retry", "POST"]]) {
    for (const [query, scope] of [["?scopeId=other-scope", configuredScope], ["?scopeId=" + configuredScope, undefined]] as const) {
      const f = scopedJobFixture();
      const response = await f.call(path, method, query, scope);
      assert.equal(response?.status, 404);
      assert.doesNotMatch(await response!.text(), /job-1|private-key|private-fingerprint/);
      assert.deepEqual(f.counts(), { jobReads: 0, effects: 0, auditWrites: 0 });
    }
  }
});

test("#430 Job Operations rejects ambiguous scope and preserves role denial", async () => {
  for (const [path, method] of [["/summary", "GET"], ["", "GET"], ["/job-1/retry/preview", "GET"], ["/job-1/retry", "POST"]]) {
    const f = scopedJobFixture("employee");
    const duplicate = await f.call(path, method, "?scopeId=" + configuredScope + "&scopeId=other", configuredScope);
    assert.equal(duplicate?.status, 400);
    const denied = await f.call(path, method, "?scopeId=" + configuredScope, configuredScope);
    assert.equal(denied?.status, 403);
    assert.deepEqual(f.counts(), { jobReads: 0, effects: 0, auditWrites: 0 });
  }
});

test("#430 Job lease finding preserves persisted state and never permits running retry", async () => {
  for (const [state, expiry, observation] of [
    ["running", "2000-01-01T00:00:00.000Z", "POSSIBLY_STUCK"],
    ["running", "2099-01-01T00:00:00.000Z", "NO_FINDING"],
    ["running", null, "UNKNOWN"],
    ["running", "invalid", "UNKNOWN"],
    ["running", "2026-01-01", "UNKNOWN"],
    ["failed", "2000-01-01T00:00:00.000Z", "NOT_APPLICABLE"],
  ] as const) {
    const f = scopedJobFixture("system_admin", state, expiry);
    const response = await f.call("", "GET", "?scopeId=" + configuredScope, configuredScope);
    assert.equal(response?.status, 200);
    assert.ok(response);
    const body = await response.json() as { items: { state: string; leaseObservation: string; retry: { available: boolean } }[] };
    assert.equal(body.items[0].state, state);
    assert.equal(body.items[0].leaseObservation, observation);
    assert.equal(body.items[0].retry.available, state === "failed");
    assert.doesNotMatch(JSON.stringify(body), /lease_expires_at|leaseExpiresAt|leaseToken/);
    assert.deepEqual(f.counts(), { jobReads: 1, effects: 0, auditWrites: 0 });
  }
});
