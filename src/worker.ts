import { StructuredApplicationLogger } from "./shared/logging";
import { ApplicationMetricsRecorder, toMetricsEnvironment } from "./shared/observability";
import {
  clearSessionCookie,
  createSessionPolicy,
  resolveApplicationSession,
  revokeApplicationSession,
} from "./worker/auth";
import {
  attachRequestId,
  consoleAuditLogger,
  createRequestContext,
  writeAuditSafely,
  type AuditEvent,
} from "./worker/audit";
import { handleExampleResourceApi } from "./worker/example-resource-api";
import { handleMyPreferencesApi } from "./worker/user-preferences-api";
import { handleMyNotificationPreferencesApi } from "./worker/notification-preferences-api";
import { handleLocalAgentApprovalApi } from "./worker/agent-approval-api";
import { handleLocalAgentTaskApi } from "./worker/agent-task-api";
import { handleLocalDecisionTriageApi } from "./worker/decision-triage-api";
import { handleLocalMcpHttp } from "./worker/mcp-http";
import { handleLocalAiControlApi } from "./worker/administration/ai-control-api";
import { handleLocalAgentClientManagementApi } from "./worker/agent-client-management-api";
import { D1UserPreferencesStore } from "./worker/d1-user-preferences-store";
import { workhubUserPreferencePolicy } from "./shared/user-preferences";
import { createWorkhubJobRecoveryRegistry } from "./reference/workhub/job-recovery";
import {
  handleAuditLogViewerApi, handleDataCorrectionApi, handleJobOperationsApi, handleIntegrationOperationsApi,
  handleMasterDataViewerApi, handleMasterRetireApi, handleMasterScheduleApi,
  MASTER_SCHEDULE_ACTION, MASTER_SCHEDULE_DEFAULT_POLICY,
  MASTER_RETIRE_ACTION, MASTER_RETIRE_DEFAULT_POLICY,
} from "./worker/administration";
import { WORKHUB_OFFICE_MASTER_DEFINITION, WORKHUB_RETIRE_DEMO_ITEM_ID, WORKHUB_SCHEDULE_DEMO_ITEM_ID, WORKHUB_AUDIT_RETIRE_ITEM_ID, WORKHUB_AUDIT_SCHEDULE_ITEM_ID, WORKHUB_AVAILABILITY_DISABLE_ITEM_ID, WORKHUB_AVAILABILITY_ENABLE_ITEM_ID, WORKHUB_ORDER_DEMO_ITEM_ID, WORKHUB_EXPENSE_CATEGORY_MASTER_KEY } from "./reference/workhub/travel-request";
import { handleLiveness, handleReadiness } from "./worker/health";
import {
  apiErrorResponse,
  applyCorsResponseHeaders,
  applySecurityHeaders,
  buildCorsPreflightResponse,
  createCorsPolicy,
  csrfGuardFailureResponse,
  evaluateCorsRequest,
  issueCsrfTokenForRequest,
  requireCsrfProtection,
} from "./worker/http";
import { handleWorkhubBusinessApi } from "./worker/workhub-business-api";
import { handleWorkhubUsersAccessApi } from "./worker/administration/workhub-users-access-api";
import { handleWorkhubInvitationApi } from "./worker/administration/workhub-invitation-api";
import { handleWorkhubOperationsOverviewApi } from "./worker/administration/workhub-operations-overview-api";
import { handleSecurityCenterApi } from "./worker/administration/security-center-api";
import { handleRecoveryReadinessApi } from "./worker/administration/recovery-readiness-api";
import {
  handleWorkhubDemoConfig,
  handleWorkhubLogin,
} from "./worker/workhub-login";
import { handleWorkhubFreeOidc } from "./worker/workhub-oidc-login";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  CORS_ALLOWED_ORIGINS?: string;
  SESSION_IDLE_TIMEOUT_SECONDS?: string;
  SESSION_TOUCH_INTERVAL_SECONDS?: string;
  WORKHUB_DEMO_MODE?: string;
  WORKHUB_MCP_ENABLED?: string;
  WORKHUB_FREE_AUTH_MODE?: string;
  GOOGLE_OIDC_CLIENT_ID?: string;
  GOOGLE_OIDC_CLIENT_SECRET?: string;
  WORKHUB_OIDC_TRANSACTION_KEY?: string;
  /** Set explicitly to local/test/preview/production for trustworthy metric environment labels. */
  RUNTIME_ENVIRONMENT?: string;
}

// Server-owned source of truth for mutation allowlists and disclosure.
// Presentation configuration in AdminPortal MUST NOT grant any operation.
const workhubMasterScheduleOptions = {
  scopeId: "workhub-company",
  definition: WORKHUB_OFFICE_MASTER_DEFINITION,
  allowedItemIds: [
    WORKHUB_SCHEDULE_DEMO_ITEM_ID, WORKHUB_AUDIT_SCHEDULE_ITEM_ID,
    WORKHUB_AVAILABILITY_DISABLE_ITEM_ID, WORKHUB_AVAILABILITY_ENABLE_ITEM_ID, WORKHUB_ORDER_DEMO_ITEM_ID,
  ],
  orderChangeItemIds: [WORKHUB_ORDER_DEMO_ITEM_ID],
  availabilityTransitions: {
    [WORKHUB_AVAILABILITY_DISABLE_ITEM_ID]: false,
    [WORKHUB_AVAILABILITY_ENABLE_ITEM_ID]: true,
  },
  authorizationPolicy: MASTER_SCHEDULE_DEFAULT_POLICY,
};
const workhubMasterRetireOptions = {
  scopeId: "workhub-company",
  definition: WORKHUB_OFFICE_MASTER_DEFINITION,
  allowedItemIds: [WORKHUB_RETIRE_DEMO_ITEM_ID, WORKHUB_AUDIT_RETIRE_ITEM_ID],
  authorizationPolicy: MASTER_RETIRE_DEFAULT_POLICY,
};
const workhubMasterViewerOptions = {
  scopeId: "workhub-company",
  // The second key is independently approved for read-only access. No
  // schedule/retire operation grants target this definition.
  masterKeys: [WORKHUB_OFFICE_MASTER_DEFINITION.key, WORKHUB_EXPENSE_CATEGORY_MASTER_KEY],
  operations: [
    {
      kind: "schedule" as const, masterKey: workhubMasterScheduleOptions.definition.key,
      allowedItemIds: workhubMasterScheduleOptions.allowedItemIds,
      action: MASTER_SCHEDULE_ACTION, authorizationPolicy: workhubMasterScheduleOptions.authorizationPolicy,
    },
    {
      kind: "retire" as const, masterKey: workhubMasterRetireOptions.definition.key,
      allowedItemIds: workhubMasterRetireOptions.allowedItemIds,
      action: MASTER_RETIRE_ACTION, authorizationPolicy: workhubMasterRetireOptions.authorizationPolicy,
    },
  ],
};

type RequestAuditFields = Omit<AuditEvent, "requestId" | "method" | "path">;

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...init.headers,
    },
  });

const metricRouteFor = (method: string, pathname: string): string => {
  if (method === "GET" && (pathname === "/api/health" || pathname === "/api/health/live")) {
    return "health_live";
  }
  if (method === "GET" && (pathname === "/api/health/database" || pathname === "/api/health/ready")) {
    return "health_ready";
  }
  if (method === "POST" && pathname === "/api/auth/login") return "auth_login";
  if (method === "GET" && pathname.startsWith("/api/auth/oidc/")) return "auth_external";
  if (method === "GET" && pathname === "/api/auth/me") return "auth_me";
  if (method === "GET" && pathname === "/api/auth/csrf") return "auth_csrf";
  if (method === "POST" && pathname === "/api/auth/logout") return "auth_logout";
  if (method === "GET" && pathname === "/api/workhub/demo-config") return "workhub_demo_config";
  if (pathname.startsWith("/api/workhub/")) return "workhub_business";
  if (pathname.startsWith("/api/scopes/")) return "scoped_resource";
  return "api_other";
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const requestContext = createRequestContext(request);
    const appLogger = new StructuredApplicationLogger("worker.http").withContext({
      requestId: requestContext.requestId,
    });
    const metrics = new ApplicationMetricsRecorder({
      environment: toMetricsEnvironment(env.RUNTIME_ENVIRONMENT),
      component: "worker.http",
    });
    const requestMetric = metrics.startRequest({
      route: metricRouteFor(request.method, url.pathname),
      method: request.method,
      requestId: requestContext.requestId,
    });
    const dependencyFailure = (operation: string) =>
      metrics.recordDependencyFailure({
        dependency: "d1",
        operation,
        requestId: requestContext.requestId,
      });
    const secure = (response: Response) => {
      requestMetric.complete(response.status);
      return applySecurityHeaders(
        attachRequestId(response, requestContext.requestId),
        request,
      );
    };

    let corsPolicy;
    let sessionPolicy;
    try {
      corsPolicy = createCorsPolicy({
        allowedOrigins: env.CORS_ALLOWED_ORIGINS,
      });
      sessionPolicy = createSessionPolicy({
        idleTimeoutSeconds: env.SESSION_IDLE_TIMEOUT_SECONDS,
        touchIntervalSeconds: env.SESSION_TOUCH_INTERVAL_SECONDS,
      });
    } catch {
      return secure(
        apiErrorResponse(
          {
            status: 500,
            code: "security_configuration_invalid",
            message: "Internal server error",
          },
          requestContext.requestId,
        ),
      );
    }

    const corsDecision = evaluateCorsRequest(request, corsPolicy);
    if (corsDecision.kind === "reject") {
      return secure(
        apiErrorResponse(
          {
            status: 403,
            code: "origin_forbidden",
            message: "Access denied",
          },
          requestContext.requestId,
        ),
      );
    }

    if (corsDecision.kind === "preflight") {
      return secure(buildCorsPreflightResponse(corsDecision, corsPolicy));
    }

    const api = (response: Response) =>
      secure(applyCorsResponseHeaders(response, corsDecision));
    const audit = (event: RequestAuditFields) =>
      writeAuditSafely(consoleAuditLogger, { ...requestContext, ...event });

    if (
      request.method === "GET" &&
      (url.pathname === "/api/health" || url.pathname === "/api/health/live")
    ) {
      return api(handleLiveness());
    }

    if (
      request.method === "GET" &&
      (url.pathname === "/api/health/database" || url.pathname === "/api/health/ready")
    ) {
      return api(
        await handleReadiness(env.DB, () => {
          appLogger.warn("database_readiness_unavailable");
          dependencyFailure("health_readiness");
        }),
      );
    }

    const demoConfigResponse = handleWorkhubDemoConfig(
      request,
      env,
      requestContext.requestId,
    );
    if (demoConfigResponse) return api(demoConfigResponse);

    const freeOidcResponse = await handleWorkhubFreeOidc(
      request, env, requestContext.requestId,
    );
    if (freeOidcResponse) return api(freeOidcResponse);

    const loginResponse = await handleWorkhubLogin(
      request,
      env,
      requestContext.requestId,
      audit,
    );
    if (loginResponse) return api(loginResponse);

    const preferencesResponse = await handleMyPreferencesApi(
      request, env, requestContext.requestId, {
        policy: workhubUserPreferencePolicy, store: new D1UserPreferencesStore(env.DB),
      },
    );
    if (preferencesResponse) return api(preferencesResponse);

    const notificationPreferencesResponse = await handleMyNotificationPreferencesApi(request, env, requestContext.requestId);
    if (notificationPreferencesResponse) return api(notificationPreferencesResponse);

    const aiControlResponse = await handleLocalAiControlApi(request, env, requestContext, sessionPolicy);
    if (aiControlResponse) return api(aiControlResponse);
    const mcpResponse = await handleLocalMcpHttp(request, env, requestContext, consoleAuditLogger);
    if (mcpResponse) return api(mcpResponse);
    const decisionTriageResponse = await handleLocalDecisionTriageApi(request, env, requestContext, consoleAuditLogger);
    if (decisionTriageResponse) return api(decisionTriageResponse);
    const agentTaskResponse = await handleLocalAgentTaskApi(request, env, requestContext, consoleAuditLogger);
    if (agentTaskResponse) return api(agentTaskResponse);
    const agentApprovalResponse = await handleLocalAgentApprovalApi(request, env, requestContext, sessionPolicy, consoleAuditLogger);
    if (agentApprovalResponse) return api(agentApprovalResponse);
    const clientManagementResponse = await handleLocalAgentClientManagementApi(request, env, requestContext, sessionPolicy);
    if (clientManagementResponse) return api(clientManagementResponse);

    const operationsOverviewResponse = await handleWorkhubOperationsOverviewApi(
      request, env, requestContext.requestId, { masterViewer: workhubMasterViewerOptions },
    );
    if (operationsOverviewResponse) return api(operationsOverviewResponse);

    const securityCenterResponse = await handleSecurityCenterApi(request, env, requestContext.requestId);
    if (securityCenterResponse) return api(securityCenterResponse);

    const recoveryReadinessResponse = await handleRecoveryReadinessApi(request, env, requestContext.requestId);
    if (recoveryReadinessResponse) return api(recoveryReadinessResponse);

    const auditViewerResponse = await handleAuditLogViewerApi(
      request,
      env,
      requestContext.requestId,
      { allowImplicitLocalEnvironment: env.WORKHUB_DEMO_MODE !== "false" },
    );
    if (auditViewerResponse) return api(auditViewerResponse);

    const jobOperationsResponse = await handleJobOperationsApi(
      request,
      env,
      requestContext.requestId,
      { recoveryRegistry: createWorkhubJobRecoveryRegistry(env.DB),
        // async_job_runs is environment-scoped, not tenant-scoped.
        // WORKHUB is the single approved scope for these aggregate counts.
        singleScopeSummaryId: "workhub-company" },
    );
    if (jobOperationsResponse) return api(jobOperationsResponse);
    const integrationOperationsResponse = await handleIntegrationOperationsApi(
      request, env, requestContext.requestId,
      // integration_outbox is environment-scoped (no scope_id).
      // Never enable this endpoint for multi-scope Projects without redesign.
      { singleScopeSummaryId: "workhub-company" },
    );
    if (integrationOperationsResponse) return api(integrationOperationsResponse);


    const dataCorrectionResponse = await handleDataCorrectionApi(
      request,
      env,
      requestContext.requestId,
    );
    if (dataCorrectionResponse) return api(dataCorrectionResponse);

    const masterScheduleResponse = await handleMasterScheduleApi(
      request,
      env,
      requestContext.requestId,
      workhubMasterScheduleOptions,
    );
    if (masterScheduleResponse) return api(masterScheduleResponse);

    const masterRetireResponse = await handleMasterRetireApi(
      request,
      env,
      requestContext.requestId,
      workhubMasterRetireOptions,
    );
    if (masterRetireResponse) return api(masterRetireResponse);

    const masterDataResponse = await handleMasterDataViewerApi(
      request,
      env,
      requestContext.requestId,
      workhubMasterViewerOptions,
    );
    if (masterDataResponse) return api(masterDataResponse);

    const invitationResponse = await handleWorkhubInvitationApi(request, env, requestContext.requestId, audit);
    if (invitationResponse) return api(invitationResponse);

    const usersAccessResponse = await handleWorkhubUsersAccessApi(request, env, requestContext.requestId, audit);
    if (usersAccessResponse) return api(usersAccessResponse);

    const workhubBusinessResponse = await handleWorkhubBusinessApi(request, env);
    if (workhubBusinessResponse) return api(workhubBusinessResponse);

    if (request.method === "GET" && url.pathname === "/api/auth/me") {
      try {
        const session = await resolveApplicationSession(
          request,
          env.DB,
          undefined,
          sessionPolicy,
        );
        if (!session) {
          audit({
            category: "authentication",
            action: "session_resolve",
            outcome: "failure",
            reason: "session_missing_or_invalid",
          });
          return api(json({ authenticated: false }, { status: 401 }));
        }

        return api(json({ authenticated: true, user: session.user }));
      } catch {
        dependencyFailure("auth_session_resolve");
        audit({
          category: "authentication",
          action: "session_resolve",
          outcome: "failure",
          reason: "dependency_error",
        });
        return api(
          apiErrorResponse(
            {
              status: 503,
              code: "authentication_unavailable",
              message: "Authentication is unavailable",
            },
            requestContext.requestId,
          ),
        );
      }
    }

    if (request.method === "GET" && url.pathname === "/api/auth/csrf") {
      try {
        const session = await resolveApplicationSession(
          request,
          env.DB,
          undefined,
          sessionPolicy,
        );
        if (!session) {
          audit({
            category: "authentication",
            action: "csrf_token_issue",
            outcome: "failure",
            reason: "session_missing_or_invalid",
          });
          return api(
            apiErrorResponse(
              {
                status: 401,
                code: "authentication_required",
                message: "Authentication required",
              },
              requestContext.requestId,
            ),
          );
        }

        const csrfToken = await issueCsrfTokenForRequest(request);
        if (!csrfToken) {
          throw new Error("CSRF token invariant violated");
        }

        return api(json({ csrfToken }));
      } catch {
        dependencyFailure("auth_csrf_issue");
        audit({
          category: "authentication",
          action: "csrf_token_issue",
          outcome: "failure",
          reason: "dependency_error",
        });
        return api(
          apiErrorResponse(
            {
              status: 503,
              code: "authentication_unavailable",
              message: "Authentication is unavailable",
            },
            requestContext.requestId,
          ),
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/api/auth/logout") {
      const csrf = await requireCsrfProtection(request);
      if (!csrf.allowed) {
        audit({
          category: "authentication",
          action: "csrf_guard",
          outcome: "failure",
          resourceType: "application_session",
          reason: csrf.reason,
        });
        return api(csrfGuardFailureResponse(csrf, requestContext.requestId));
      }

      try {
        await revokeApplicationSession(request, env.DB);
        audit({
          category: "authentication",
          action: "logout",
          outcome: "success",
          resourceType: "application_session",
        });
        return api(
          new Response(null, {
            status: 204,
            headers: { "set-cookie": clearSessionCookie() },
          }),
        );
      } catch {
        dependencyFailure("auth_logout");
        audit({
          category: "authentication",
          action: "logout",
          outcome: "failure",
          resourceType: "application_session",
          reason: "dependency_error",
        });
        return api(
          apiErrorResponse(
            {
              status: 503,
              code: "authentication_unavailable",
              message: "Authentication is unavailable",
            },
            requestContext.requestId,
          ),
        );
      }
    }

    const exampleResourceResponse = await handleExampleResourceApi(
      request,
      env.DB,
      audit,
      requestContext.requestId,
      sessionPolicy,
    );
    if (exampleResourceResponse) {
      return api(exampleResourceResponse);
    }

    return api(
      apiErrorResponse(
        {
          status: 404,
          code: "not_found",
          message: "API route not found",
        },
        requestContext.requestId,
      ),
    );
  },
} satisfies ExportedHandler<Env>;
