#!/usr/bin/env node
/**
 * #547 minimal development-loop resumption advisor.
 * Purely read-only: issue/PR/actions GET, never merge, re-run, dispatch,
 * modify GitHub resources, deploy, handle secrets or mutate databases.
 *
 * GitHub is authoritative; an old assistant summary or snapshot is NOT.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const SHA = /^[a-f0-9]{40}$/u;
const REPO = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u;
// Reviewed against the existing workflow definitions at main 964a3fbcd.
// This is a deliberately bounded applicability contract, not a YAML interpreter.
// An inventory change requires re-review; it must never silently exclude a CI.
const WORKFLOW_BLOBS = Object.freeze({
  "browser-e2e.yml":"3180b0ef1bb3905a891076d8e77f7b1906320a74",
  "ci.yml":"227a530ccdbbb3ebdc6225eeef955c783ffb0a4a",
  "d1-performance-benchmark.yml":"31a49e92d8de07e004c348f587960bf067b08206",
  "d1-recovery-rehearsal.yml":"ce76d09cbb15d6153eb7046309ec50c605e96a49",
  "dependency-vulnerability.yml":"cabdea5b1709b7008df0bb3f24b3bf6a35293c02",
  "fork-monitor.yml":"5ba87049d05e0250b449db026a24c6d5847b2a0a",
  "frontend-performance-compare.yml":"f1ea850effd4e062c94cf7dc5d7e4391cfae36ff",
  "http-load-evidence.yml":"df919e7e2358ee6ad9b6fe3be1948475bb937000",
  "license-inventory.yml":"3cc7bd7498266553e13d8cc9a9cf3ea5316edc93",
  "lockfile-integrity.yml":"c111040265f06a6c04c5ab0c5e40c78c7f9ce7b5",
  "preview-account-switch-smoke.yml":"5d270836ed584862236b7b4f38d226337387eb89",
  "preview-auth-metrics.yml":"717750e610a08361109161ce9e4ef1b806f72e83",
  "preview-browser-smoke.yml":"688eca7e6e7af70b3f1cf981039030f2c29e414a",
  "preview-d1-migration.yml":"009e20af5962bc36cb5ef27b5d3b4f6e20f8c2e6",
  "preview-deploy-gateway.yml":"ee14bc75df12d321357c21e796e09234465224cc",
  "preview-deploy.yml":"de06325e02bf437ab158946a65a98e370bb0c62f",
  "preview-showcase-readonly.yml":"ef82fb067544705f1e7fd0f53c61b68138098f25",
  "preview-smoke.yml":"bd85c3e66be28bf2e09197c23747c2f95d1d55d6",
  "preview-workhub-demo-fixture.yml":"faf3bdfedd6a83cda3e78e4eb6de5ea49ca5d6cb",
  "production-deploy.yml":"2761dba9b860b18b19689620ea92a2fa5ed94a70",
  "production-migration-preflight.yml":"6718b67af6d1d3292e5cbf1ebbea9ad4079af169",
  "production-migration.yml":"f264831f1fb48e88bea8b4a6939c0ed257bc4e24",
  "production-rollback.yml":"16130476cde7b615685c5216120b7fbadc39649d",
  "production-schema-verification.yml":"d777e8478c3bdd0a1adff282779781b82e866efa",
  "production-smoke.yml":"8f39d03bb53f029cfa0d5acff340dfe07b17e9dd",
  "release-evidence-bundle.yml":"42b1f89668973100700731d261baf4bd46990346",
  "runtime-evidence-status.yml":"7ecfa543c6f1e8c3a50e1c6b39a538e01b4219a6",
  "sbom.yml":"de5284dc213e122b430a3f9efa20a053f02b06bd",
  "scs-mapping.yml":"0af0ead3b86daabf58862b9ddf769768c52d4970",
  "secret-detection.yml":"88e4863bb4cd48fcf245ea5e2735c3de7b10e4a7",
  "security-configuration.yml":"764da2ea026891a8fb27fdfa239f00233f001df4",
});
const dependencyPaths = ["package.json", "package-lock.json", "scripts/validate-lockfile-integrity.mjs"];
const authPaths = ["src/worker/auth/**", "src/worker/authorization/**"];
const RULES = Object.freeze({
  validate: { file: "ci.yml", job: "validate" },
  secrets: { file: "secret-detection.yml", job: "scan-secrets" },
  browser: { file: "browser-e2e.yml", job: "chromium", paths: [
    "src/App.tsx", "src/main.tsx", "src/*.css", "src/frontend/**", "src/reference/**",
    "src/shared/**", "src/domain/**", "e2e/harness/**", "e2e/tests/**", "index.html",
    "vite.config.ts", "package.json", "package-lock.json", "playwright.config.ts",
  ] },
  http: { file: "http-load-evidence.yml", job: "local-smoke", skippedJob: "preview-load", paths: [
    "src/worker/**", "src/shared/**", "migrations/**", "scripts/http-load-test.mjs", "package.json", "package-lock.json",
  ] },
  dependency: { file: "dependency-vulnerability.yml", job: "audit-dependencies", paths: dependencyPaths },
  lockfile: { file: "lockfile-integrity.yml", job: "validate-lockfile", paths: dependencyPaths },
  license: { file: "license-inventory.yml", job: "license-inventory", paths: [
    ...dependencyPaths, "config/license-policy.json", "scripts/license-inventory.mjs",
  ] },
  sbom: { file: "sbom.yml", job: "generate-sbom", paths: [...dependencyPaths, "scripts/generate-sbom.mjs"] },
  securityConfiguration: { file: "security-configuration.yml", job: "validate-security-configuration", paths: [
    ...authPaths, "wrangler.toml", "config/security-validation-policy.json", "scripts/validate-security-config.mjs",
    "docs/security/SECURITY_CONFIGURATION_VALIDATION.md",
  ] },
  scs: { file: "scs-mapping.yml", job: "validate-scs-mapping", paths: [
    ...authPaths, "config/scs-control-mapping.json", "scripts/validate-scs-mapping.mjs", "docs/security/SCS_MAPPING.md",
  ] },
  frontendCompare: { file: "frontend-performance-compare.yml", job: "compare", paths: [] },
  migrationPreflight: { file: "production-migration-preflight.yml", job: "validate-preflight-contract", paths: [
    "migrations/**", "config/migration-preflight-policy.json", "scripts/production-migration-preflight.mjs",
    "docs/operations/PRODUCTION_MIGRATION_PREFLIGHT.md",
  ] },
  schemaVerification: { file: "production-schema-verification.yml", job: "verify-schema-contract", paths: [
    "migrations/**", "config/production-schema-baseline.json", "scripts/verify-production-schema.mjs",
    "docs/operations/PRODUCTION_SCHEMA_VERIFICATION.md",
  ] },
});
const workflowPath = rule => ".github/workflows/" + rule.file;
const positive = n => Number.isSafeInteger(n) && n > 0;
const validPath = p => typeof p === "string" && p.length > 0 && !p.startsWith("/") &&
  p.split("/").every(part => part && part !== "." && part !== "..");
const matchesPath = (path, pattern) => pattern.endsWith("/**")
  ? path.startsWith(pattern.slice(0, -2))
  : pattern === "src/*.css" ? /^src\/[^/]+\.css$/u.test(path) : path === pattern;
const applies = (rule, paths) => !rule.paths || paths.some(path =>
  [workflowPath(rule), ...rule.paths].some(pattern => matchesPath(path, pattern)));
const knownInventory = files => Array.isArray(files) && files.length === Object.keys(WORKFLOW_BLOBS).length &&
  new Set(files.map(file => file?.name)).size === files.length &&
  files.every(file => file?.type === "file" && Object.hasOwn(WORKFLOW_BLOBS, file.name) &&
    WORKFLOW_BLOBS[file.name] === file.sha);
const MAX_BYTES = 1024 * 1024;

const requirePositive = (value, name) => {
  if (!/^[1-9][0-9]*$/u.test(value || "") || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Invalid ${name}`);
  }
  return Number(value);
};

const parseArgs = argv => {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--self-test") { args.selfTest = true; continue; }
    if (!["--repo", "--issue", "--pr", "--previous", "--output"].includes(arg)) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    if (args[arg] || !argv[i + 1] || argv[i + 1].startsWith("--")) {
      throw new Error(`Duplicate or missing argument: ${arg}`);
    }
    args[arg] = argv[++i];
  }
  if (!args.selfTest) {
    args.repo = args["--repo"] || process.env.GITHUB_REPOSITORY;
    if (!REPO.test(args.repo || "")) throw new Error("Expected --repo owner/name");
    args.issue = requirePositive(args["--issue"], "--issue");
    args.pr = args["--pr"] ? requirePositive(args["--pr"], "--pr") : null;
  }
  return args;
};

const boundedGet = async (repo, suffix) => {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${repo}/${suffix}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    method: "GET", redirect: "error", signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`github_http_${response.status}`);
  if (Number(response.headers.get("content-length") || 0) > MAX_BYTES) {
    throw new Error("github_response_too_large");
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("github_response_too_large");
  return JSON.parse(text);
};

// Complete bounded lists. Never treat a truncated or duplicate page as an empty list.
const MAX_PAGES = 10;
async function completeList(read, route, key = null, expected = null) {
  const all = [];
  let total = expected;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const raw = await read(route + (route.includes("?") ? "&" : "?") + "per_page=100&page=" + page);
    if (key) {
      if (!Number.isSafeInteger(raw?.total_count) || raw.total_count < 0 ||
          (total !== null && total !== raw.total_count)) throw Error("list_count_unverified");
      total = raw.total_count;
    }
    const items = key ? raw?.[key] : raw;
    if (!Array.isArray(items) || items.length > 100) throw Error("list_page_unverified");
    all.push(...items);
    if (total !== null && (total > MAX_PAGES * 100 || all.length > total)) throw Error("list_limit_unverified");
    if (items.length < 100 || (total !== null && all.length === total)) {
      if (total !== null && all.length !== total) throw Error("list_incomplete");
      return all;
    }
  }
  throw Error("list_limit_unverified");
}
const uniqueIds = items => items.every(x => positive(x?.id)) &&
  new Set(items.map(x => x.id)).size === items.length;
const prRunIdentity = (run, pr, repository) => {
  if (!positive(run?.id) || !positive(run.run_attempt) || run.head_branch !== pr?.head?.ref ||
      run.head_repository?.full_name !== repository || run.repository?.full_name !== repository ||
      !Array.isArray(run.pull_requests) || !Number.isFinite(Date.parse(run.created_at)) ||
      !Number.isFinite(Date.parse(pr.created_at)) || Date.parse(run.created_at) < Date.parse(pr.created_at)) return false;
  // GitHub can return [] even for a same-repository PR. In that case retain
  // exact repo/branch/head/event/PR creation-time correlation; never infer from name.
  return run.pull_requests.length === 0 || run.pull_requests.some(p => p.number === pr.number &&
    (!p.head?.sha || p.head.sha === pr.head.sha) && (!p.base?.ref || p.base.ref === "main"));
};
function latestRun(runs, rule, sha) {
  const matches = runs.filter(run => run?.path === workflowPath(rule) && run.event === "pull_request" &&
    run.head_sha === sha);
  if (matches.some(run => !Number.isFinite(Date.parse(run.created_at)))) return null;
  matches.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  if (matches.length > 1 && matches[0].created_at === matches[1].created_at) return null;
  return matches[0] || null;
}
const outcome = value => value === "success" ? "success" :
  value === "cancelled" ? "cancelled" : value === "skipped" ? "skipped" :
  ["failure", "timed_out", "startup_failure", "action_required"].includes(value) ? "failed" : "unverified";
const unknown = reason => ({ status: "unverified", reason });
function checkOne(rule, runs, sha, context) {
  const applicable = applies(rule, context.changedPaths);
  const run = latestRun(runs, rule, sha);
  if (!applicable) return runs.some(r => r.path === workflowPath(rule) && r.event === "pull_request" && r.head_sha === sha)
    ? { ...unknown("unexpected_applicable_run"), applicability: "unknown" }
    : { status: "not_applicable", applicability: "conditional_not_applicable", reason: "reviewed_pr_paths_not_matched" };
  const applicability = rule.paths ? "conditional_applicable" : "required";
  if (!run || !prRunIdentity(run, context.pr, context.repository))
    return { ...unknown("exact_pr_run_missing_or_ambiguous"), applicability };
  const evidence = { applicability, runId: run.id, attempt: run.run_attempt,
    correlation: run.pull_requests.length ? "explicit_pr" : "same_repo_branch_sha_event_created_at" };
  if (run.status !== "completed") {
    return { ...evidence, status: ["queued", "in_progress", "requested", "waiting", "pending"].includes(run.status)
      ? "pending" : "unverified" };
  }
  const status = outcome(run.conclusion);
  const jobs = context.jobsByRun?.[run.id];
  if (!Array.isArray(jobs) || !jobs.length || !uniqueIds(jobs) ||
      jobs.some(job => job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== sha ||
        typeof job.name !== "string") || new Set(jobs.map(job => job.name)).size !== jobs.length) {
    return { ...evidence, ...unknown("exact_attempt_jobs_missing_or_ambiguous") };
  }
  // The pinned workflow contract has one applicable job per workflow.
  // HTTP preview-load is a manual-only job, explicitly skipped on PRs.
  const expected = rule.skippedJob ? [rule.job, rule.skippedJob] : [rule.job];
  if (jobs.length !== expected.length || jobs.some(j => !expected.includes(j.name)) ||
      (rule.skippedJob && !jobs.some(j => j.name === rule.skippedJob && j.status === "completed" && j.conclusion === "skipped"))) {
    return { ...evidence, ...unknown("job_applicability_unverified") };
  }
  const job = jobs.find(j => j.name === rule.job);
  const jobStatus = job.status === "completed" ? outcome(job.conclusion) : "unverified";
  const receipt = { ...evidence, jobs: jobs.map(j => ({
    jobId: j.id, name: j.name, status: j.name === rule.skippedJob ? "not_applicable" :
      j.status === "completed" ? outcome(j.conclusion) : "unverified",
  })) };
  if (status === "success" && jobStatus !== "success")
    return { ...receipt, ...unknown("run_job_outcome_mismatch") };
  if (status !== "success") return { ...receipt, status, reason: status };
  return { ...receipt, status: "success" };
}
export const checkRequiredRuns = (runs, expectedSha, context = null) => {
  if (!context?.complete || !context.inventoryVerified || !Array.isArray(context.changedPaths) ||
      !context.changedPaths.length || !context.changedPaths.every(validPath) ||
      !Array.isArray(runs) || !uniqueIds(runs)) return Object.fromEntries(
    Object.keys(RULES).map(name => [name, { ...unknown("ci_applicability_or_listing_unverified"), applicability: "unknown" }]));
  const result = Object.fromEntries(Object.entries(RULES).map(([name, rule]) =>
    [name, checkOne(rule, runs, expectedSha, context)]));
  if (runs.some(run => run.event === "pull_request" && run.head_sha === expectedSha &&
      !Object.values(RULES).some(rule => workflowPath(rule) === run.path))) {
    result.unclassified = { ...unknown("unclassified_pr_workflow"), applicability: "unknown" };
  }
  return result;
};

const plan = (currentStep, nextAction, stopReason = null) => ({
  currentStep, nextAction, stopReason,
});

// This decision tree is a suggestion, NOT permission to bypass repository
// rulesets, PR review or the explicit Preview/Production Human Gate.
export const deriveResume = ({ repository, issueNumber, issue, prNumber = null, pr = null, runs = [], previous = null, ciEvidence = null, mainSha = null }) => {
  if (!REPO.test(repository) || !Number.isSafeInteger(issueNumber) || issueNumber < 1) {
    throw new Error("Invalid repository or issue identity");
  }
  if (issue?.number !== issueNumber || !["open", "closed"].includes(issue.state)
      || issue.pull_request) throw new Error("Issue response identity mismatch");
  if (prNumber !== null && (!pr || pr.number !== prNumber)) throw new Error("PR response identity mismatch");

  const prSha = pr?.head?.sha;
  const baseSha = pr?.base?.sha;
  const current = {
    schemaVersion: 1,
    advisoryOnly: true,
    repository,
    issueNumber,
    issueState: issue.state,
    prNumber,
    branch: pr?.head?.ref ?? null,
    baseSha: SHA.test(baseSha || "") ? baseSha : null,
    headSha: SHA.test(prSha || "") ? prSha : null,
    merged: pr?.merged_at != null,
    mainSha: SHA.test(mainSha || "") ? mainSha : null,
    checks: pr ? checkRequiredRuns(runs, prSha, ciEvidence) : null,
    ciEvidenceComplete: ciEvidence?.complete === true && ciEvidence.inventoryVerified === true,
    acceptance: "not_evaluated",
    approval: "not_evaluated",
    permittedToExecute: false,
    humanGate: "never_auto_authorize_remote_production_secrets_destructive_or_migrations",
  };
  current.runId = `${repository}#${issueNumber}:${prNumber ?? "unassigned"}`;
  current.previousHeadChanged = Boolean(previous && (
    previous.repository !== repository || previous.issueNumber !== issueNumber
    || previous.prNumber !== prNumber || previous.headSha !== current.headSha
  ));

  let decision;
  if (!pr) {
    decision = issue.state === "closed"
      ? plan("complete_unverified", "review_issue_closure", "no_pr_evidence")
      : plan("issue_ready_for_review", "inspect_issue_and_locate_existing_pr_before_branch");
  } else if (pr.base?.repo?.full_name !== repository
      || pr.head?.repo?.full_name !== repository
      || pr.base.ref !== "main" || !SHA.test(prSha || "")
      || !SHA.test(baseSha || "")) {
    decision = plan("blocked", "inspect_pr_identity_and_base", "pr_repository_or_sha_mismatch");
  } else if (pr.merged_at) {
    decision = issue.state === "closed"
      ? plan("completed", "none")
      : plan("merged_needs_sync", "update_linked_issue_roadmap_and_notion");
  } else if (pr.state !== "open" || issue.state !== "open") {
    decision = plan("blocked", "inspect_issue_pr_state", "issue_or_pr_closed_without_merge");
  } else if (pr.draft) {
    decision = plan("draft", "finish_bounded_implementation_and_open_review");
  } else if (!(new RegExp(`(?:^|[^0-9])#${issueNumber}(?![0-9])`, "u")
    .test(`${pr.title || ""}\n${pr.body || ""}`))) {
    decision = plan("blocked", "verify_issue_to_pr_link", "pr_does_not_reference_issue");
  } else if (current.mainSha !== current.baseSha) {
    decision = plan("blocked_unverified", "inspect_current_main_and_base", "main_base_unverified_or_stale");
  } else if (Object.values(current.checks).some(check => check.status === "failed")) {
    decision = plan("ci_failed", "inspect_failed_check_and_repair_within_budget", "ci_failed");
  } else if (Object.values(current.checks).some(check => ["unverified", "cancelled", "skipped"].includes(check.status))) {
    decision = plan("blocked_unverified", "verify_exact_head_sha_required_checks", "missing_or_ambiguous_ci");
  } else if (Object.values(current.checks).some(check => check.status === "pending")) {
    decision = plan("waiting_for_ci", "recheck_required_checks_on_same_head");
  } else if (pr.mergeable !== true) {
    decision = plan("blocked", "inspect_mergeability_and_branch_protection", "mergeability_not_confirmed");
  } else {
    decision = plan("ready_for_merge_review", "review_diff_policy_human_gates_then_merge");
  }
  return { ...current, ...decision, sourceOfTruth: "fresh_github_issue_pr_actions_get" };
};

const fakeSha = char => char.repeat(40);
const issue = { number: 547, state: "open" };
const pr = { number: 100, state: "open", draft: false, title: "fix: restart #547",
  body: "Resolves #547", mergeable: true, merged_at: null,
  base: { ref: "main", sha: fakeSha("a"), repo: { full_name: "example/project" } },
  head: { ref: "feat/resume", sha: fakeSha("b"), repo: { full_name: "example/project" } } };
pr.created_at = "2026-10-11T00:00:00Z";
const goodRuns = ["validate", "secrets"].map((name, idx) => ({
  id: idx + 1, path: workflowPath(RULES[name]), event: "pull_request", head_sha: pr.head.sha,
  head_branch: pr.head.ref, repository: pr.base.repo, head_repository: pr.head.repo, pull_requests: [],
  status: "completed", conclusion: "success", run_attempt: 1, created_at: "2026-10-11T00:01:00Z",
}));
const goodJobs = Object.fromEntries(goodRuns.map((run, idx) => [run.id, [{
  id: 20 + idx, name: RULES[idx === 0 ? "validate" : "secrets"].job,
  run_id: run.id, run_attempt: run.run_attempt, head_sha: run.head_sha,
  status: "completed", conclusion: "success",
}]]));
const fixtureEvidence = { complete: true, inventoryVerified: true, repository: "example/project",
  pr, changedPaths: ["scripts/dev-loop-resume.mjs"], jobsByRun: goodJobs };

const selfTest = async () => {
  const derive = (values = {}) => deriveResume({
    repository: "example/project", issueNumber: 547, issue, prNumber: pr.number,
    pr, runs: goodRuns, ciEvidence: fixtureEvidence, mainSha: pr.base.sha, ...values,
  });
  assert.equal(derive().currentStep, "ready_for_merge_review");
  assert.equal(derive({ runs: goodRuns.map(x => ({ ...x, head_sha: fakeSha("c") })) }).currentStep, "blocked_unverified");
  assert.equal(derive({ runs: [{ ...goodRuns[0], status: "in_progress" }, goodRuns[1]] }).currentStep, "waiting_for_ci");
  assert.equal(derive({ runs: [{ ...goodRuns[0], conclusion: "failure" }, goodRuns[1]],
    ciEvidence: { ...fixtureEvidence, jobsByRun: { ...goodJobs,
      1: [{ ...goodJobs[1][0], conclusion: "failure" }] } } }).currentStep, "ci_failed");
  assert.equal(derive({ pr: { ...pr, mergeable: null } }).currentStep, "blocked");
  assert.equal(derive({ pr: { ...pr, head: { ...pr.head, sha: fakeSha("c") } } }).currentStep, "blocked_unverified");
  assert.equal(derive({ pr: { ...pr, merged_at: "2026-10-11T00:00:00Z", state: "closed" } }).currentStep, "merged_needs_sync");
  assert.equal(derive({ issue: { ...issue, state: "closed" }, pr: { ...pr, merged_at: "2026-10-11T00:00:00Z", state: "closed" } }).currentStep, "completed");
  assert.equal(derive({ pr: { ...pr, base: { ...pr.base, ref: "production" } } }).currentStep, "blocked");
  assert.equal(derive({ pr: { ...pr, draft: true } }).currentStep, "draft");
  assert.equal(derive({ pr: { ...pr, title: "unrelated", body: "no issue reference" } }).currentStep, "blocked");
  assert.equal(derive({ previous: { repository: "example/project", issueNumber: 547,
    prNumber: 100, headSha: fakeSha("a") } }).previousHeadChanged, true);
  assert.equal(derive({ pr: null, prNumber: null }).nextAction, "inspect_issue_and_locate_existing_pr_before_branch");
  assert.throws(() => derive({ pr: { ...pr, number: 101 } }), /PR response identity mismatch/u);
  // A newer, unsuccessful run overrides a prior green one for the same SHA.
  assert.equal(derive({ runs: [...goodRuns, { ...goodRuns[0], id: 10, conclusion: "failure",
    created_at: "2026-10-11T01:00:00Z" }],
    ciEvidence: { ...fixtureEvidence, jobsByRun: { ...goodJobs,
      10: [{ ...goodJobs[1][0], run_id: 10, conclusion: "failure" }] } } }).currentStep, "ci_failed");
  assert.equal(derive().checks.browser.status, "not_applicable");
  assert.equal(derive().checks.http.status, "not_applicable");
  assert.equal(derive({ ciEvidence: null }).currentStep, "blocked_unverified");
  assert.equal(derive({ mainSha: fakeSha("c") }).currentStep, "blocked_unverified");
  assert.equal(derive({ ciEvidence: { ...fixtureEvidence, changedPaths: ["src/reference/Admin.tsx"] } }).checks.browser.status, "unverified");
  assert.equal(derive({ ciEvidence: { ...fixtureEvidence, inventoryVerified: false } }).currentStep, "blocked_unverified");
  assert.equal(derive({ ciEvidence: { ...fixtureEvidence, jobsByRun: {} } }).currentStep, "blocked_unverified");
  assert.equal(derive({ runs: [{ ...goodRuns[0], run_attempt: 2 }, goodRuns[1]] }).currentStep, "blocked_unverified");
  assert.equal(derive({ runs: [{ ...goodRuns[0], head_branch: "other" }, goodRuns[1]] }).currentStep, "blocked_unverified");
  assert.equal(derive({ runs: [{ ...goodRuns[0], conclusion: "cancelled" }, goodRuns[1]] }).checks.validate.status, "cancelled");
  assert.equal(derive({ runs: [{ ...goodRuns[0], conclusion: "skipped" }, goodRuns[1]] }).currentStep, "blocked_unverified");
  const httpRun = { ...goodRuns[0], id: 3, path: workflowPath(RULES.http) };
  const httpJobs = [{ ...goodJobs[1][0], id: 30, run_id: 3, name: "local-smoke" },
    { ...goodJobs[1][0], id: 31, run_id: 3, name: "preview-load", conclusion: "skipped" }];
  const httpContext = { ...fixtureEvidence, changedPaths: ["src/worker/index.ts"],
    jobsByRun: { ...goodJobs, 3: httpJobs } };
  assert.equal(derive({ runs: [...goodRuns, httpRun], ciEvidence: httpContext }).checks.http.status, "success");
  assert.equal(derive({ runs: [...goodRuns, httpRun], ciEvidence: { ...httpContext,
    jobsByRun: { ...goodJobs, 3: [httpJobs[0]] } } }).checks.http.status, "unverified");
  assert.equal(derive({ runs: [...goodRuns, { ...httpRun, path: ".github/workflows/unknown.yml" }] }).currentStep, "blocked_unverified");
  assert.equal(knownInventory(Object.entries(WORKFLOW_BLOBS).map(([name, sha]) => ({ name, sha, type: "file" }))), true);
  assert.equal(knownInventory([]), false);
  await assert.rejects(() => completeList(async () => ({ total_count: 2, jobs: [goodJobs[1][0]] }), "jobs", "jobs"), /list_incomplete/u);
  const pageOne = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
  const pages = await completeList(async route => ({ total_count: 101, jobs:
    route.endsWith("page=1") ? pageOne : [{ id: 101 }] }), "jobs", "jobs");
  assert.equal(pages.length, 101);
  assert.equal(uniqueIds([...pages, pages[0]]), false);
  const inventory = Object.entries(WORKFLOW_BLOBS).map(([name, sha]) => ({ name, sha, type: "file" }));
  const livePr = { ...pr, changed_files: 1 };
  const main = { ref: "refs/heads/main", object: { type: "commit", sha: pr.base.sha } };
  const liveRead = async (_, route) => {
    if (route === "issues/547") return issue;
    if (route === "pulls/100") return livePr;
    if (route === "git/ref/heads/main") return main;
    if (route.startsWith("pulls/100/files?")) return [{ filename: "scripts/dev-loop-resume.mjs" }];
    if (route.startsWith("actions/runs?")) return { total_count: 2, workflow_runs: goodRuns };
    if (route.startsWith("contents/.github/workflows?")) return inventory;
    for (const run of goodRuns) {
      if (route === "actions/runs/" + run.id) return run;
      if (route.startsWith("actions/runs/" + run.id + "/attempts/1/jobs?"))
        return { total_count: 1, jobs: goodJobs[run.id] };
    }
    throw Error("unexpected_route");
  };
  const liveArgs = { repository: "example/project", issueNumber: 547, prNumber: 100, read: liveRead };
  const live = await fetchLiveResume(liveArgs);
  assert.equal(live.currentStep, "ready_for_merge_review");
  assert.equal(live.permittedToExecute, false);
  assert.equal(live.acceptance, "not_evaluated");
  assert.equal(live.approval, "not_evaluated");
  let reads = 0;
  const raced = await fetchLiveResume({ ...liveArgs, read: async (repo, route) =>
    route === "pulls/100" && ++reads === 2
      ? { ...livePr, head: { ...pr.head, sha: fakeSha("c") } } : liveRead(repo, route) });
  assert.equal(raced.currentStep, "blocked_unverified");
  assert.equal(raced.ciEvidenceComplete, false);
  const missing = await fetchLiveResume({ ...liveArgs, read: async (repo, route) =>
    route.startsWith("actions/runs?") ? { total_count: 3, workflow_runs: goodRuns } : liveRead(repo, route) });
  assert.equal(missing.currentStep, "blocked_unverified");
  console.log("Dev-loop read-only resume self-test: fixed-head CI, applicability, bounded listing and race cases passed");
};

// Shared by the state checkpoint CLI: one current GitHub GET path, not a
// second implementation that might disagree about required checks.
export const fetchLiveResume = async ({ repository, issueNumber, prNumber = null, previous = null, read = boundedGet }) => {
  if (!REPO.test(repository || "") || repository.split("/").some(part => part === "." || part === "..") ||
      !positive(issueNumber) || (prNumber !== null && !positive(prNumber))) throw Error("invalid_scope");
  const api = suffix => read(repository, suffix);
  const [issueValue, prValue, mainValue] = await Promise.all([
    api("issues/" + issueNumber),
    prNumber ? api("pulls/" + prNumber) : Promise.resolve(null),
    api("git/ref/heads/main"),
  ]);
  let runs = [], ciEvidence = null;
  const mainSha = mainValue?.ref === "refs/heads/main" && mainValue.object?.type === "commit"
    ? mainValue.object.sha : null;
  const sha = prValue?.head?.sha, base = prValue?.base?.sha;
  if (prValue && SHA.test(sha || "") && SHA.test(base || "") &&
      prValue.number === prNumber && prValue.base?.ref === "main" &&
      prValue.base?.repo?.full_name === repository && prValue.head?.repo?.full_name === repository &&
      Number.isSafeInteger(prValue.changed_files) && prValue.changed_files > 0) {
    try {
      const [files, allRuns, headInventory, baseInventory] = await Promise.all([
        completeList(api, "pulls/" + prNumber + "/files", null, prValue.changed_files),
        completeList(api, "actions/runs?head_sha=" + sha + "&event=pull_request", "workflow_runs"),
        api("contents/.github/workflows?ref=" + sha),
        api("contents/.github/workflows?ref=" + base),
      ]);
      if (!uniqueIds(allRuns) || files.some(file => !validPath(file.filename) ||
          (file.previous_filename !== undefined && !validPath(file.previous_filename))) ||
          new Set(files.map(file => file.filename)).size !== files.length) throw Error("listing_unverified");
      // A rename can match either side of the path filter.
      const changedPaths = [...new Set(files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]))];
      const inventoryVerified = knownInventory(headInventory) && knownInventory(baseInventory);
      runs = allRuns;
      const jobsByRun = {};
      if (inventoryVerified) {
        await Promise.all(Object.values(RULES).filter(rule => applies(rule, changedPaths)).map(async rule => {
          const run = latestRun(runs, rule, sha);
          if (run?.status === "completed" && prRunIdentity(run, prValue, repository)) {
            jobsByRun[run.id] = await completeList(api, "actions/runs/" + run.id +
              "/attempts/" + run.run_attempt + "/jobs", "jobs");
            // Recheck that the selected attempt was not replaced during retrieval.
            const again = await api("actions/runs/" + run.id);
            if (again.id !== run.id || again.head_sha !== sha || again.run_attempt !== run.run_attempt ||
                again.status !== run.status || again.conclusion !== run.conclusion) throw Error("attempt_changed");
          }
        }));
      }
      // A new run can be created while reading jobs. Verify the list did not change.
      const [lastRuns, lastPr, lastMain] = await Promise.all([
        completeList(api, "actions/runs?head_sha=" + sha + "&event=pull_request", "workflow_runs"),
        api("pulls/" + prNumber), api("git/ref/heads/main"),
      ]);
      const runSummary = list => list.map(run => [run.id, run.run_attempt, run.head_sha, run.status, run.conclusion])
        .sort((a, b) => a[0] - b[0]);
      if (!uniqueIds(lastRuns) || JSON.stringify(runSummary(lastRuns)) !== JSON.stringify(runSummary(runs)) ||
          lastPr.number !== prNumber || lastPr.head?.sha !== sha || lastPr.base?.sha !== base ||
          lastPr.state !== prValue.state || lastPr.draft !== prValue.draft ||
          lastPr.changed_files !== prValue.changed_files || lastMain.ref !== mainValue.ref ||
          lastMain.object?.sha !== mainSha) throw Error("snapshot_changed");
      ciEvidence = { complete: true, inventoryVerified, repository, pr: prValue, changedPaths, jobsByRun };
    } catch {
      // Do not expose raw API responses/errors or mark incomplete evidence green.
      ciEvidence = null;
    }
  }
  return deriveResume({ repository, issueNumber, issue: issueValue,
    prNumber, pr: prValue, runs, previous, ciEvidence, mainSha });
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) { await selfTest(); return; }
  let previous = null;
  if (args["--previous"]) {
    previous = JSON.parse(await readFile(args["--previous"], "utf8"));
  }
  const result = await fetchLiveResume({ repository: args.repo,
    issueNumber: args.issue, prNumber: args.pr, previous });
  // No raw issue or PR content, credentials, PII or comments are persisted.
  const serialized = JSON.stringify(result, null, 2) + "\n";
  if (args["--output"]) await writeFile(args["--output"], serialized, { mode: 0o600, flag: "wx" });
  process.stdout.write(serialized);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(error => { console.error(`dev_loop_resume_error: ${error.message}`); process.exitCode = 1; });
}
