import assert from "node:assert/strict";
import test from "node:test";

import { handleJobOperationsApi, JobRecoveryRegistry } from "../src/worker/administration";
import type { ScheduledOccurrenceReader } from "../src/worker/administration/job-operations-api";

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
const scopedJobFixture = (role = "system_admin", state = "failed", leaseExpiresAt: string | null = null,
  fault: "none" | "missing-results" | "failed-result" | "duplicate-summary" | "read-error" | "empty" = "none") => {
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
          if (sql.includes("FROM async_job_runs")) {
            if (fault === "read-error") throw new Error("private database diagnostic");
            return fault === "empty" ? null : row;
          }
          throw new Error("Unexpected query");
        },
        async all() {
          if (fault === "read-error") throw new Error("private database diagnostic");
          if (fault === "missing-results") return {};
          if (fault === "failed-result") return { success: false, results: [] };
          if (fault === "empty") return { success: true, results: [] };
          if (sql.includes("GROUP BY state")) {
            const count = { state: "failed", total: 1 };
            return { results: fault === "duplicate-summary" ? [count, count] : [count] };
          }
          return { results: [row] };
        },
        async run() { return { meta: { changes: 1 } }; },
      }; } };
    },
  } as unknown as D1Database;
  const registry = new JobRecoveryRegistry([{ jobType: "test.recovery", async recover() {
    effects++; return { result: "SUCCESS" };
  } }]);
  const call = (path: string, method: string, query: string, scope?: string, readScheduledOccurrences?: ScheduledOccurrenceReader) =>
    handleJobOperationsApi(new Request("https://example.test/api/admin/jobs" + path + query, {
      method, headers: { cookie: "app_session=test-fixture-token" },
    }), { DB: db, RUNTIME_ENVIRONMENT: "test" }, "req-job-scope",
    { singleScopeSummaryId: scope, recoveryRegistry: registry, readScheduledOccurrences });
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

test("#430 scheduled occurrences require authoritative planned time and explicit result evidence", async () => {
  const f = scopedJobFixture();
  const query = "?scopeId=" + configuredScope;
  const read: ScheduledOccurrenceReader = async ({ environment, scopeId, asOf, limit }) => {
    assert.equal(environment, "test");
    assert.equal(scopeId, configuredScope);
    assert.equal(limit, 20);
    const time = (minutes: number) => new Date(Date.parse(asOf) + minutes * 60_000).toISOString();
    const row = (scheduleKey: string, result: string, observed: string | null, scheduledFor = time(-60), deadlineAt = time(-30)) =>
      ({ scheduleKey, result, resultObservedAt: observed, scheduledFor, deadlineAt, privatePayload: "not-public" });
    return { environment, scopeId, observedAt: asOf, items: [
      row("no-work", "NO_WORK", time(-40)),
      row("missed", "NOT_STARTED_CONFIRMED", time(-10)),
      row("before-deadline", "NOT_STARTED_CONFIRMED", time(-40)),
      row("unknown", "UNKNOWN", null),
      row("future", "NO_WORK", time(20), time(10), time(30)),
      row("started", "STARTED", time(-55)),
      row("no-proof", "NO_WORK", null),
    ] };
  };
  const response = await f.call("", "GET", query, configuredScope, read);
  assert.equal(response?.status, 200);
  assert.ok(response);
  const body = await response.json() as { scheduleObservation: { state: string; items: { occurrenceId: string; status: string }[] } };
  assert.equal(body.scheduleObservation.state, "OBSERVED");
  assert.deepEqual(body.scheduleObservation.items.map(row => row.status),
    ["NO_WORK", "MISSED", "UNKNOWN", "UNKNOWN", "UNKNOWN", "EXECUTION_OBSERVED", "UNKNOWN"]);
  assert.match(body.scheduleObservation.items[0]!.occurrenceId, /^scheduled:no-work:/u);
  assert.doesNotMatch(JSON.stringify(body), /not-public|resultObservedAt|privatePayload/);
  assert.deepEqual(f.counts(), { jobReads: 1, effects: 0, auditWrites: 0 });
});

test("#430 scheduled occurrence source fails closed, is bounded and never accessed before authorization", async () => {
  const f = scopedJobFixture();
  const query = "?scopeId=" + configuredScope;
  const observation = async (read?: ScheduledOccurrenceReader) => {
    const response = await f.call("", "GET", query, configuredScope, read);
    assert.equal(response?.status, 200);
    assert.ok(response);
    return (await response.json() as { scheduleObservation: unknown }).scheduleObservation;
  };
  assert.deepEqual(await observation(), { state: "NOT_MONITORED", items: [] });
  const empty: ScheduledOccurrenceReader = async ({ environment, scopeId, asOf }) =>
    ({ environment, scopeId, observedAt: asOf, items: [] });
  assert.deepEqual(await observation(empty), { state: "OBSERVED", items: [] });
  for (const read of [
    async () => { throw new Error("source unavailable"); },
    async (input: Parameters<ScheduledOccurrenceReader>[0]) => ({ ...await empty(input) as object, scopeId: "foreign" }),
    async (input: Parameters<ScheduledOccurrenceReader>[0]) => ({ ...await empty(input) as object, environment: "production" }),
    async (input: Parameters<ScheduledOccurrenceReader>[0]) => ({ ...await empty(input) as object, observedAt: "2000-01-01T00:00:00.000Z" }),
    async (input: Parameters<ScheduledOccurrenceReader>[0]) => ({ ...await empty(input) as object, items: Array(21).fill(null) }),
    async (input: Parameters<ScheduledOccurrenceReader>[0]) => {
      const row = { scheduleKey: "duplicate", scheduledFor: input.asOf, deadlineAt: input.asOf, result: "UNKNOWN", resultObservedAt: null };
      return { ...await empty(input) as object, items: [row, row] };
    },
  ] satisfies ScheduledOccurrenceReader[]) {
    assert.deepEqual(await observation(read), { state: "UNKNOWN", items: [] });
  }
  let reads = 0;
  const read: ScheduledOccurrenceReader = async input => { reads++; return empty(input); };
  assert.equal((await f.call("", "GET", "?scopeId=foreign", configuredScope, read))?.status, 404);
  assert.equal((await scopedJobFixture("employee").call("", "GET", query, configuredScope, read))?.status, 403);
  assert.equal(reads, 0);
});


test("#430 Job observation distinguishes unavailable results from genuine empty results", async () => {
  const query = "?scopeId=" + configuredScope;
  for (const fault of ["missing-results", "failed-result", "read-error"] as const) {
    const f = scopedJobFixture("system_admin", "failed", null, fault);
    for (const path of ["/summary", ""]) {
      const response = await f.call(path, "GET", query, configuredScope);
      assert.equal(response?.status, 503);
      const body = await response!.text();
      assert.match(body, /job_operations_unavailable/u);
      assert.doesNotMatch(body, /private database diagnostic/u);
    }
    assert.deepEqual(f.counts(), { jobReads: 2, effects: 0, auditWrites: 0 });
  }
  const duplicate = scopedJobFixture("system_admin", "failed", null, "duplicate-summary");
  assert.equal((await duplicate.call("/summary", "GET", query, configuredScope))?.status, 503);
  const empty = scopedJobFixture("system_admin", "failed", null, "empty");
  const summary = await empty.call("/summary", "GET", query, configuredScope);
  const list = await empty.call("", "GET", query, configuredScope);
  assert.equal(summary?.status, 200);
  assert.deepEqual((await summary!.json() as { counts: unknown }).counts, { failed: 0, deadLetter: 0 });
  assert.equal(list?.status, 200);
  assert.deepEqual((await list!.json() as { items: unknown }).items, []);
});

test("#430 Job retry lookup failure stops before audit or side effects", async () => {
  const query = "?scopeId=" + configuredScope;
  const f = scopedJobFixture("system_admin", "failed", null, "read-error");
  for (const [path, method] of [["/job-1/retry/preview", "GET"], ["/job-1/retry", "POST"]]) {
    const response = await f.call(path, method, query, configuredScope);
    assert.equal(response?.status, 503);
    const body = await response!.text();
    assert.match(body, /job_operations_unavailable/u);
    assert.doesNotMatch(body, /private database diagnostic/u);
  }
  assert.deepEqual(f.counts(), { jobReads: 2, effects: 0, auditWrites: 0 });
  const empty = scopedJobFixture("system_admin", "failed", null, "empty");
  assert.equal((await empty.call("/job-1/retry/preview", "GET", query, configuredScope))?.status, 404);
  assert.deepEqual(empty.counts(), { jobReads: 1, effects: 0, auditWrites: 0 });
});
