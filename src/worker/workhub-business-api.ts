import { D1GeneratedArtifactStore } from "../shared/report/d1-generated-artifact-store";
import { WORKHUB_TRAVEL_APPROVAL_REPORT_KEY } from "../reference/workhub/travel-report";
import { projectWorkhubTravelReportStatus, type WorkhubTravelReportStatus } from "../reference/workhub/report-status";
import { D1OperationModeStore } from "../infrastructure/d1-operation-mode-store";
import {
  D1TravelRequestStore,
  TravelRequestError,
  TravelRequestService,
  WORKHUB_OFFICE_MASTER_DEFINITION,
  WORKHUB_TRAVEL_ASSIGNEE_RESOLVER,
  WORKHUB_TRAVEL_RESOURCE_TYPE,
  WORKHUB_TRAVEL_WORKFLOW_DEFINITION,
} from "../reference/workhub/travel-request";
import {
  WORKHUB_TRAVEL_NOTIFICATION_POLICY,
  WORKHUB_TRAVEL_NOTIFICATION_RECIPIENTS,
  WorkhubWorkflowProjectionFanOut,
} from "../reference/workhub/travel-request/integration";
import { D1WorkhubAnnouncementStore, WorkhubAnnouncementError, canPublishWorkhubReferenceAnnouncement } from "../reference/workhub/announcements";
import { D1WorkhubExpenseStore, WorkhubExpenseError } from "../reference/workhub/expenses";
import { WORKHUB_EXPENSE_EMPLOYEE_ID } from "../reference/workhub/expenses";
import { handleWorkhubTableApi } from "./workhub-table-api";
import { handleWorkhubPersonalizationApi } from "./workhub-personalization-api";
import { D1NotificationPreferencesStore } from "./d1-notification-preferences-store";
import { WORKHUB_NOTIFICATION_PREFERENCE_POLICY } from "../reference/workhub/notification-preferences";
import { projectNotificationDeliveryDecisions, type NotificationDeliveryProjection } from "./notification-delivery-decision";
import { projectWorkhubMyRequests } from "../reference/workhub/my-requests";
import { WorkhubSecondaryJourneyService } from "../reference/workhub/secondary-journeys";
import { WorkhubTravelDelegation } from "../reference/workhub/approval-delegation";
import { resolveApplicationSession } from "./auth";
import { findScopeMembership } from "./authorization";
import { listWorkhubApps, WORKHUB_APP_SCOPE_ID } from "../reference/workhub/app-catalog";
import { isWorkhubUnifiedCategory, rankWorkhubUnifiedResults, searchWorkhubReferenceCatalog } from "../reference/workhub/unified-search";
import { listWorkhubReferencePeople } from "../reference/workhub/people";
import { listWorkhubReferenceDocuments } from "../reference/workhub/documents";
import { listWorkhubSocialReference } from "../reference/workhub/social";
import {
  BusinessActivityProjector,
  BusinessActivityTimelineService,
  D1BusinessActivityStore,
  WorkflowBusinessActivityProjector,
} from "./business-activity";
import {
  D1MasterDataStore,
  MasterDataService,
  StaticMasterDefinitionRegistry,
} from "./master-data";
import {
  D1TransactionalNotificationStore,
  TransactionalNotificationError,
  TransactionalNotificationService,
  WorkflowNotificationProjector,
} from "./transactional-notification";
import {
  D1WorkflowStore,
  StaticWorkflowDefinitionRegistry,
  WorkflowError,
  WorkflowService,
} from "./workflow";
import { resolveWorkhubRuntimeEnvironment } from "./workhub-login";
import {
  OperationModeGuard,
  operationModeRejectionResponse,
} from "./http/operation-mode";
import {
  csrfGuardFailureResponse,
  requireCsrfProtection,
} from "./http/csrf";
import { readJsonBody } from "./http/request-body";
import {
  D1SearchIndexStore,
  D1SearchProvider,
  InMemorySearchCursorCodec,
  SearchApplicationService,
  SearchRequestError,
  type SearchAuthorizationService,
  type SearchResultHydrator,
  applySearchIndexProjection,
} from "./search";
import {
  WorkhubTravelSearchProjector,
} from "../reference/workhub/travel-search";

export interface WorkhubBusinessApiEnvironment {
  readonly DB: D1Database;
  readonly RUNTIME_ENVIRONMENT?: string;
}

const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

const error = (status: number, code: string, message: string): Response =>
  json({ error: { code, message } }, status);

const requestId = (request: Request): string =>
  request.headers.get("x-request-id")?.trim() || crypto.randomUUID();

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const stringField = (body: Record<string, unknown>, key: string): string =>
  typeof body[key] === "string" ? body[key] as string : "";

const intField = (body: Record<string, unknown>, key: string): number =>
  typeof body[key] === "number" && Number.isSafeInteger(body[key]) ? body[key] as number : -1;

const bodyRecord = async (request: Request): Promise<Record<string, unknown> | Response> => {
  const result = await readJsonBody(request);
  if (!result.ok) return error(result.status, result.code, result.message);
  return asRecord(result.value) ?? error(400, "invalid_body", "Request body must be a JSON object");
};

const statusForTravelError = (code: TravelRequestError["code"]): number => {
  if (code === "not_found") return 404;
  if (code === "forbidden") return 403;
  if (code === "conflict") return 409;
  if (code === "invalid_state" || code === "office_unavailable") return 409;
  if (code === "workflow_failed" || code === "recovery_required") return 503;
  return 400;
};

const statusForWorkflowError = (code: WorkflowError["code"]): number => {
  if (code === "not_found") return 404;
  if (code === "forbidden") return 403;
  if (code === "conflict" || code === "invalid_state") return 409;
  return 400;
};

const searchCursorCodec = new InMemorySearchCursorCodec();

const createServices = (db: D1Database, environment: string, draft?: {id:string;agentId:string}) => {
  const workflowStore = new D1WorkflowStore(db);
  const delegation = new WorkhubTravelDelegation(db, environment);
  const travelStore = new D1TravelRequestStore(db,draft?.agentId);
  const masterData = new MasterDataService({
    environment,
    store: new D1MasterDataStore(db),
    definitions: new StaticMasterDefinitionRegistry([WORKHUB_OFFICE_MASTER_DEFINITION]),
  });

  const activityStore = new D1BusinessActivityStore(db);
  const activityProjector = new BusinessActivityProjector({ environment, store: activityStore });
  const workflowActivity = new WorkflowBusinessActivityProjector({ workflowStore, projector: activityProjector });

  const notificationStore = new D1TransactionalNotificationStore(db);
  const notifications = new TransactionalNotificationService({
    environment,
    store: notificationStore,
    policy: WORKHUB_TRAVEL_NOTIFICATION_POLICY,
    recipients: WORKHUB_TRAVEL_NOTIFICATION_RECIPIENTS,
  });
  const workflowNotification = new WorkflowNotificationProjector({ workflowStore, notifications });

  const workflow = new WorkflowService({
    environment,
    store: workflowStore,
    definitions: new StaticWorkflowDefinitionRegistry([WORKHUB_TRAVEL_WORKFLOW_DEFINITION]),
    assignees: WORKHUB_TRAVEL_ASSIGNEE_RESOLVER,
    delegatedActor: delegation,
    eventSink: new WorkhubWorkflowProjectionFanOut([workflowActivity, workflowNotification]),
  });

  const travel = new TravelRequestService({
    environment,
    store: travelStore,
    masterData,
    workflow,
    workflowState: workflowStore,
    ...(draft ? {generateId:()=>draft.id} : {}),
  });

  const searchIndex = new D1SearchIndexStore(db);
  const travelSearchProjector = new WorkhubTravelSearchProjector(travelStore);

  return { db, workflowStore, delegation, travelStore, masterData, activityStore, notifications, workflow, travel, searchIndex, travelSearchProjector };
};

const canReadTravelResource = async (
  principalId: string,
  requestIdValue: string,
  services: ReturnType<typeof createServices>,
  environment: string,
): Promise<boolean> => {
  const travel = await services.travelStore.get(requestIdValue, environment);
  if (!travel) return false;
  if (travel.requesterId === principalId) return true;
  if (!travel.workflowInstanceId) return false;
  const item = await services.workflowStore.getOpenWorkItem(travel.workflowInstanceId, environment);
  if (!item) return false;
  if (item.assigneePrincipal === principalId) return true;
  const instance = await services.workflowStore.getInstance(travel.workflowInstanceId, environment);
  return !!instance && services.delegation.mayAct({
    actorId: principalId, action: "approve", instance, workItem: item, at: new Date(),
  });
};

const refreshTravelSearchIndex = async (
  resourceId: string,
  services: ReturnType<typeof createServices>,
  environment: string,
): Promise<void> => {
  try {
    const projection = await services.travelSearchProjector.project({
      environment,
      resourceType: WORKHUB_TRAVEL_RESOURCE_TYPE,
      resourceId,
    });
    if (projection) {
      await applySearchIndexProjection({
        projection,
        writer: services.searchIndex,
        indexedAt: new Date().toISOString(),
      });
    }
  } catch {
    // Search index is derived data. Business mutations must remain authoritative.
  }
};

/** Shared current resource authorization and hydration. Both human and agent
 * search use these exact ports; the index never grants access. */
const travelSearchPorts = (services: ReturnType<typeof createServices>, environment: string) => {
  const canRead=(principalId:string,resourceId:string)=>canReadTravelResource(principalId,resourceId,services,environment);
  const authorization:SearchAuthorizationService={
    async authorizeBatch(input) {
      const decisions = [];
      for (const candidate of input.candidates) {
        const allowed = candidate.resourceType === WORKHUB_TRAVEL_RESOURCE_TYPE
          && await canRead(input.principal.principalId, candidate.resourceId);
        decisions.push({ resourceType: candidate.resourceType, resourceId: candidate.resourceId, allowed });
      }
      return decisions;
    },
  };
  const hydrator:SearchResultHydrator={
    async hydrateBatch(input) {
      const results = [];
      for (const candidate of input.candidates) {
        if (candidate.resourceType !== WORKHUB_TRAVEL_RESOURCE_TYPE) continue;
        const travel = await services.travelStore.get(candidate.resourceId, environment);
        if (!travel) continue;
        results.push({
          resourceType: WORKHUB_TRAVEL_RESOURCE_TYPE,
          resourceId: travel.id,
          category: candidate.category,
          title: travel.purpose,
          snippet: `${travel.startDate} → ${travel.endDate}`,
          actionTarget: `resource:travel_request:${travel.id}`,
          sourceUpdatedAt: travel.updatedAt,
        });
      }
      return results;
    },
  };
  return {provider:new D1SearchProvider(services.db),authorization,hydrator,canRead};
};
export const createWorkhubTravelSearchPorts=(db:D1Database,environment:string)=>
  travelSearchPorts(createServices(db,environment),environment);

/** Fixed Local draft creation shares the human business service and derived search projection.
 * The caller owns the authenticated agent admission and must never expose submit here. */
export const createWorkhubTravelDraftPorts=(db:D1Database,id:string,agentId:string)=>{
  const services=createServices(db,"local",{id,agentId});
  return {
    create:(command:Parameters<typeof services.travel.createDraft>[0])=>services.travel.createDraft(command),
    get:(principalId:string)=>services.travel.get(id,principalId),
    offices:()=>services.travel.listDestinationOffices(),
    refresh:()=>refreshTravelSearchIndex(id,services,"local"),
  };
};

const createWorkhubSearch = (
  principalId: string,
  services: ReturnType<typeof createServices>,
  environment: string,
) => {
  const ports=travelSearchPorts(services,environment);
  // Human API resolves principal from its authenticated session; preserve the
  // original binding even if a future caller supplies a different principal.
  return new SearchApplicationService(ports.provider,{
    authorizeBatch:input=>ports.authorization.authorizeBatch({...input,principal:{...input.principal,principalId}}),
  },ports.hydrator,searchCursorCodec);
};

const timelineFor = (
  principalId: string,
  services: ReturnType<typeof createServices>,
  environment: string,
) => new BusinessActivityTimelineService({
  environment,
  store: services.activityStore,
  authorizer: {
    async assertCanRead(context) {
      if (context.resourceType !== WORKHUB_TRAVEL_RESOURCE_TYPE) throw new Error("forbidden");
      if (!await canReadTravelResource(principalId, context.resourceId, services, environment)) {
        throw new Error("forbidden");
      }
    },
  },
});

const requireApprovalAccess = async (
  principalId: string,
  instanceId: string,
  services: ReturnType<typeof createServices>,
  environment: string,
) => {
  const instance = await services.workflowStore.getInstance(instanceId, environment);
  if (!instance || instance.resourceType !== WORKHUB_TRAVEL_RESOURCE_TYPE) return null;
  const workItem = await services.workflowStore.getOpenWorkItem(instance.id, environment);
  if (!workItem || (workItem.assigneePrincipal !== principalId
    && !await services.delegation.mayAct({
      actorId: principalId, action: "approve", instance, workItem, at: new Date(),
    }))) return null;
  const travel = await services.travelStore.get(instance.resourceId, environment);
  if (!travel) return null;
  return { instance, workItem, travel };
};

export const handleWorkhubBusinessApi = async (
  request: Request,
  env: WorkhubBusinessApiEnvironment,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/workhub/")) return null;
  if (url.pathname.startsWith("/api/workhub/login") || url.pathname === "/api/workhub/csrf") return null;
  if (url.pathname === "/api/workhub/personalization") return handleWorkhubPersonalizationApi(request, env);

  const rid = requestId(request);
  let environment: "local" | "test" | "preview" | "production";
  try {
    environment = resolveWorkhubRuntimeEnvironment(request, env.RUNTIME_ENVIRONMENT);
  } catch {
    return error(503, "runtime_environment_required", "Runtime environment is unavailable");
  }

  const session = await resolveApplicationSession(request, env.DB);
  if (!session) return error(401, "authentication_required", "Authentication is required");
  const principalId = session.user.id;

  const operation = await new OperationModeGuard(
    new D1OperationModeStore(env.DB, environment),
    { environment, retryAfterSeconds: 30 },
  ).check(request);
  if (!operation.allowed) return operationModeRejectionResponse(operation, rid);

  const csrf = await requireCsrfProtection(request);
  if (!csrf.allowed) return csrfGuardFailureResponse(csrf, rid);

  const services = createServices(env.DB, environment);
  const pathname = url.pathname;

  try {
    if (pathname === "/api/workhub/approval-delegation") {
      if (request.method === "GET") {
        const grant = await services.delegation.status(principalId);
        if (principalId !== "workhub-demo-ren" && principalId !== "workhub-demo-mei") {
          return error(403, "delegation_forbidden", "Delegation not available");
        }
        return json({ grant });
      }
      if (request.method === "POST") {
        const body = await bodyRecord(request);
        if (body instanceof Response) return body;
        if (typeof body.enabled !== "boolean") {
          return error(400, "delegation_invalid", "Expected enabled boolean");
        }
        try {
          return json({ grant: await services.delegation.setEnabled(principalId, body.enabled) });
        } catch (caught) {
          if (caught instanceof Error && caught.message === "delegation_forbidden") {
            return error(403, "delegation_forbidden", "Delegation not permitted");
          }
          throw caught;
        }
      }
      return error(405, "method_not_allowed", "Only GET/POST supported");
    }
    if (pathname === "/api/workhub/documents") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Only GET is available");
      // Resolve the current server-side membership before projecting the list.
      // Authorization is done before counts, titles or replacement labels exist.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership || !listWorkhubApps(membership.role).some(app =>
        app.key === "knowledge" && app.availability === "available")) {
        return error(403, "documents_forbidden", "Documents are unavailable");
      }
      return json({ items: listWorkhubReferenceDocuments(membership.role) });
    }
    if (pathname === "/api/workhub/people") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Only GET is available");
      // Membership and discoverability are checked at request time. Do not
      // accept a client-provided principal, role, or scope for this directory.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership || !listWorkhubApps(membership.role).some(app =>
        app.key === "directory" && app.availability === "available")) {
        return error(403, "people_forbidden", "Directory is unavailable");
      }
      return json({ items: listWorkhubReferencePeople() });
    }
    if (pathname === "/api/workhub/social") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Only GET is available");
      // Never trust requested role/scope. Social is a demo-only authorized
      // projection, not a public feed or an authoritative company notice.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership) return error(403, "social_forbidden", "Social feed is unavailable");
      return json({ items: listWorkhubSocialReference(membership.role) });
    }
    if (pathname === "/api/workhub/apps") {
      if (request.method !== "GET") return error(405, "method_not_allowed", "Only GET is available");
      // The caller's current DB membership, never a client-provided role/scope,
      // decides which Reference applications may even be discovered.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership) return error(403, "apps_forbidden", "Access denied");
      return json({ items: listWorkhubApps(membership.role), secondaryJourneyRole: ["employee", "corporate"].includes(membership.role) ? membership.role : null });
    }

    // Stage 2 Reference-only mock lifecycle: existing WorkflowStore owns
    // persistence, concurrency and assignee checks. No HR/asset data changes.
    if (pathname === "/api/workhub/secondary-journeys"
      || /^\/api\/workhub\/secondary-journeys\/[0-9a-f-]{36}\/(?:advance|decision)$/u.test(pathname)) {
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership || !["employee", "corporate"].includes(membership.role)) {
        return error(403, "secondary_journey_forbidden", "This reference journey is unavailable");
      }
      const journey = new WorkhubSecondaryJourneyService(env.DB, environment);
      if (pathname === "/api/workhub/secondary-journeys" && request.method === "GET") {
        return json({ items: await journey.list(principalId, membership.role) });
      }
      if (pathname === "/api/workhub/secondary-journeys" && request.method === "POST") {
        const body = await bodyRecord(request);
        if (body instanceof Response) return body;
        const result = await journey.start(
          principalId, membership.role, stringField(body, "intent"), stringField(body, "key"),
        );
        return json({ item: result }, 201);
      }
      const actionMatch = pathname.match(/^\/api\/workhub\/secondary-journeys\/([0-9a-f-]{36})\/advance$/u);
      if (actionMatch && request.method === "POST") {
        const body = await bodyRecord(request);
        if (body instanceof Response) return body;
        const result = await journey.advance(
          principalId, membership.role, decodeURIComponent(actionMatch[1]),
          intField(body, "expectedVersion"), intField(body, "expectedWorkItemVersion"),
          stringField(body, "stepKey") || undefined,
        );
        return json({ item: result });
      }
      const decisionMatch = pathname.match(/^\/api\/workhub\/secondary-journeys\/([0-9a-f-]{36})\/decision$/u);
      if (decisionMatch && request.method === "POST") {
        const body = await bodyRecord(request);
        if (body instanceof Response) return body;
        const action = stringField(body, "action");
        if (action === "wait_for_stock" || action === "stock_arrived") {
          const item = await journey.updatePcStockWait(
            principalId, membership.role, decodeURIComponent(decisionMatch[1]),
            action === "wait_for_stock" ? "wait" : "arrived",
            intField(body, "expectedVersion"), intField(body, "expectedWorkItemVersion"),
            action === "stock_arrived" ? intField(body, "expectedStockVersion") : undefined,
          );
          return json({ item });
        }
        if (action !== "return" && action !== "reject" && action !== "resubmit") {
          return error(400, "invalid_pc_decision", "Unsupported PC demo action");
        }
        const result = await journey.decidePcReplacement(
          principalId, membership.role, decodeURIComponent(decisionMatch[1]),
          action, intField(body, "expectedVersion"),
          action === "resubmit" ? undefined : intField(body, "expectedWorkItemVersion"),
        );
        return json({ item: result });
      }
      return error(405, "method_not_allowed", "Method is not supported");
    }

    const tableResponse = await handleWorkhubTableApi(request, env.DB, environment, principalId, rid);
    if (tableResponse) return tableResponse;

    if (pathname === "/api/workhub/my-requests" && request.method === "GET") {
      // Reference MVP: Aoi owns both request types. Check this before accessing
      // sources; Accounting can review expenses but must not see others' MY REQUESTS.
      if (principalId !== WORKHUB_EXPENSE_EMPLOYEE_ID) {
        return error(403, "my_requests_forbidden", "Personal requests are unavailable");
      }
      // Each authoritative source filters by session principal AND environment
      // in D1; never materialize cross-employee lists before projecting.
      // Fail the entire view if one source fails: a partial list looks like 0 items.
      const expenseStore = new D1WorkhubExpenseStore(env.DB, environment);
      const [travels, expenses] = await Promise.all([
        services.travel.listMine(principalId),
        expenseStore.list(principalId),
      ]);
      // Aggregate ALL linked settlements for up to 20 owner-scoped trips in
      // one D1 query. The latest-20 expense feed alone is not exhaustive.
      const linkedSummaries = await expenseStore.listLinkedSummaries(
        principalId, travels.map(travel => travel.id),
      );
      return json({ items: projectWorkhubMyRequests(travels, expenses, 20, linkedSummaries) });
    }

    if (pathname === "/api/workhub/expenses" && request.method === "GET") {
      const expenses = new D1WorkhubExpenseStore(env.DB, environment);
      return json({ items: await expenses.list(principalId) });
    }

    if (pathname === "/api/workhub/expenses" && request.method === "POST") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const expenses = new D1WorkhubExpenseStore(env.DB, environment);
      return json({ item: await expenses.submit(principalId, body) }, 201);
    }

    const expenseMatch = pathname.match(/^\/api\/workhub\/expenses\/([^/]+)$/u);
    if (expenseMatch && request.method === "GET") {
      const expenses = new D1WorkhubExpenseStore(env.DB, environment);
      return json({ item: await expenses.get(principalId, decodeURIComponent(expenseMatch[1])) });
    }

    if (expenseMatch && request.method === "PUT") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const expenses = new D1WorkhubExpenseStore(env.DB, environment);
      return json({ item: await expenses.resubmit(
        principalId, decodeURIComponent(expenseMatch[1]), body, intField(body, "expectedVersion"),
      ) });
    }

    const expenseDecisionMatch = pathname.match(/^\/api\/workhub\/expenses\/([^/]+)\/decision$/u);
    if (expenseDecisionMatch && request.method === "POST") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const expenses = new D1WorkhubExpenseStore(env.DB, environment);
      return json({ item: await expenses.decide(
        principalId, decodeURIComponent(expenseDecisionMatch[1]),
        intField(body, "expectedVersion"), body.action, body.reason,
      ) });
    }

    if (pathname === "/api/workhub/announcements"
      && (request.method === "GET" || request.method === "POST")) {
      // Whole-company Audience means CURRENT members of the WORKHUB scope,
      // not every authenticated user. Resolve the DB membership on each read
      // and write, before returning even the count or title of an announcement.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      if (!membership || !listWorkhubApps(membership.role).some(app =>
        app.key === "announcements" && app.availability === "available")) {
        return error(403, "announcements_forbidden", "Announcements are unavailable");
      }
      if (request.method === "GET") {
        const announcements = new D1WorkhubAnnouncementStore(env.DB, environment);
        return json({ items: await announcements.list(membership.role, WORKHUB_APP_SCOPE_ID, principalId) });
      }
      // A stale Sora session without its corporate membership must not write.
      // The Store retains its independent publisher principal allowlist.
      if (!canPublishWorkhubReferenceAnnouncement(principalId, membership.role)) {
        return error(403, "announcement_publish_forbidden", "Only General Affairs can publish announcements");
      }
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const announcements = new D1WorkhubAnnouncementStore(env.DB, environment);
      const item = await announcements.publish(principalId, body.title, body.body, {
        importance: body.importance,
        audienceRole: body.audienceRole,
        audienceDepartment: body.audienceDepartment,
        visibleFrom: body.visibleFrom,
        visibleUntil: body.visibleUntil,
      });
      return json({ item }, 201);
    }

    if (request.method === "GET" && pathname === "/api/workhub/search") {
      const text = url.searchParams.get("q") ?? "";
      const category = url.searchParams.get("category") ?? "all";
      if (!isWorkhubUnifiedCategory(category)) {
        return error(400, "search_invalid_category", "Search category is invalid");
      }
      const cursor = url.searchParams.get("cursor") ?? undefined;
      if (cursor && category !== "all" && category !== "requests") {
        return error(400, "search_invalid_cursor", "Search cursor is invalid");
      }
      // #305 handles query bounds, current resource authorization and hydrated
      // travel results. An index hit never grants access to a request.
      const requestResults = category === "all" || category === "requests"
        ? await createWorkhubSearch(principalId, services, environment).search(
          { principalId, environment },
          { text, categories: ["requests"], limit: 20, ...(cursor ? { cursor } : {}) },
        )
        : { results: [], nextCursor: null };
      // The other categories are immutable Reference projections. Rehydrate
      // only after resolving current server-side D1 scope/role. A missing
      // membership must not reveal counts, titles, hints, or other facets.
      const membership = await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID);
      const references = membership && !cursor && category !== "requests"
        ? await searchWorkhubReferenceCatalog(membership.role, principalId, environment, text, category)
        : [];
      return json({
        ...requestResults,
        results: rankWorkhubUnifiedResults(
          [...references, ...requestResults.results], text,
        ).slice(0, 20),
      });
    }

    if (request.method === "GET" && pathname === "/api/workhub/offices") {
      const offices = await services.travel.listDestinationOffices();
      return json({ items: offices.map((office) => ({
        itemId: office.item.id,
        revisionId: office.revision.id,
        code: office.item.code,
        label: office.revision.label,
      })) });
    }

    if (request.method === "GET" && pathname === "/api/workhub/travel-requests") {
      // The requesterId is derived exclusively from the authenticated session.
      // Caller-supplied identity or query filters must never widen visibility.
      const items = await services.travel.listMine(principalId);
      return json({ items });
    }

    if (request.method === "POST" && pathname === "/api/workhub/travel-requests") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const created = await services.travel.createDraft({
        principalId,
        destinationOfficeItemId: stringField(body, "destinationOfficeItemId"),
        startDate: stringField(body, "startDate"),
        endDate: stringField(body, "endDate"),
        purpose: stringField(body, "purpose"),
      });
      await refreshTravelSearchIndex(created.id, services, environment);
      return json({ request: created }, 201);
    }

    const travelMatch = pathname.match(/^\/api\/workhub\/travel-requests\/([^/]+)$/u);
    if (travelMatch && request.method === "GET") {
      const record = await services.travel.get(decodeURIComponent(travelMatch[1]), principalId);
      const workflowInstance = record.workflowInstanceId
        ? await services.workflowStore.getInstance(record.workflowInstanceId, environment)
        : null;
      // The requester was authorized by travel.get above. Never surface
      // another workflow's comments or a historical reason after resubmission.
      const returnComment = workflowInstance?.state === "awaiting_resubmission"
        && workflowInstance.resourceType === WORKHUB_TRAVEL_RESOURCE_TYPE
        && workflowInstance.resourceId === record.id
        && workflowInstance.requesterId === principalId
        ? await services.travelStore.getReturnComment(environment, workflowInstance.id)
        : null;
      // Read-only projection AFTER the owner's request authorization. Never
      // infer approval from the artifact. A projection outage must not hide
      // an already-committed workflow decision, or imply zero reports.
      let reportStatus: WorkhubTravelReportStatus | null = null;
      if (workflowInstance?.state === "completed"
        && workflowInstance.resourceType === WORKHUB_TRAVEL_RESOURCE_TYPE
        && workflowInstance.resourceId === record.id
        && workflowInstance.requesterId === principalId) {
        try {
          const latest = await new D1GeneratedArtifactStore(env.DB).findLatestOriginalStatus({
            environment, resourceType: WORKHUB_TRAVEL_RESOURCE_TYPE,
            resourceId: record.id, reportKey: WORKHUB_TRAVEL_APPROVAL_REPORT_KEY,
          });
          reportStatus = projectWorkhubTravelReportStatus(latest);
        } catch {
          reportStatus = { state: "unavailable" };
        }
      }
      return json({ request: record, workflow: workflowInstance, returnComment, reportStatus });
    }
    if (travelMatch && request.method === "PUT") {
      const id = decodeURIComponent(travelMatch[1]);
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const current = await services.travel.get(id, principalId);
      const command = {
        id,
        principalId,
        expectedVersion: intField(body, "expectedVersion"),
        destinationOfficeItemId: stringField(body, "destinationOfficeItemId"),
        startDate: stringField(body, "startDate"),
        endDate: stringField(body, "endDate"),
        purpose: stringField(body, "purpose"),
      };
      const updated = current.status === "draft"
        ? await services.travel.updateDraft(command)
        : await services.travel.updateReturned(command);
      await refreshTravelSearchIndex(updated.id, services, environment);
      return json({ request: updated });
    }

    const submitMatch = pathname.match(/^\/api\/workhub\/travel-requests\/([^/]+)\/submit$/u);
    if (submitMatch && request.method === "POST") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const submitted = await services.travel.submit({
        id: decodeURIComponent(submitMatch[1]),
        principalId,
        expectedVersion: intField(body, "expectedVersion"),
        requestId: rid,
      });
      await refreshTravelSearchIndex(submitted.id, services, environment);
      return json({ request: submitted });
    }

    const resubmitMatch = pathname.match(/^\/api\/workhub\/travel-requests\/([^/]+)\/resubmit$/u);
    if (resubmitMatch && request.method === "POST") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const result = await services.travel.resubmit({
        id: decodeURIComponent(resubmitMatch[1]),
        principalId,
        expectedRequestVersion: intField(body, "expectedRequestVersion"),
        expectedWorkflowVersion: intField(body, "expectedWorkflowVersion"),
        requestId: rid,
      });
      await refreshTravelSearchIndex(result.request.id, services, environment);
      return json(result);
    }

    if (request.method === "GET" && pathname === "/api/workhub/my-work") {
      const assigned = await services.workflow.listMyOpenWorkItems(principalId, 50);
      // A delegate sees only the original manager's currently authorized
      // travel work items, never the manager's entire business queue.
      const managerItems = principalId === "workhub-demo-mei"
        ? await services.workflow.listMyOpenWorkItems("workhub-demo-ren", 50) : [];
      const enriched = [];
      for (const item of [...assigned, ...managerItems]) {
        const instance = await services.workflowStore.getInstance(item.workflowInstanceId, environment);
        if (!instance || instance.resourceType !== WORKHUB_TRAVEL_RESOURCE_TYPE) continue;
        if (item.assigneePrincipal !== principalId && !await services.delegation.mayAct({
          actorId: principalId, action: "approve", instance, workItem: item, at: new Date(),
        })) continue;
        const travel = await services.travelStore.get(instance.resourceId, environment);
        if (!travel) continue;
        enriched.push({ workItem: item, workflow: instance, request: travel });
      }
      return json({ items: enriched });
    }

    const approvalMatch = pathname.match(/^\/api\/workhub\/my-work\/([^/]+)$/u);
    if (approvalMatch && request.method === "GET") {
      const detail = await requireApprovalAccess(
        principalId,
        decodeURIComponent(approvalMatch[1]),
        services,
        environment,
      );
      return detail ? json(detail) : error(404, "work_item_not_found", "Work item is unavailable");
    }

    const actionMatch = pathname.match(/^\/api\/workhub\/workflows\/([^/]+)\/(approve|return)$/u);
    if (actionMatch && request.method === "POST") {
      const instanceId = decodeURIComponent(actionMatch[1]);
      const detail = await requireApprovalAccess(principalId, instanceId, services, environment);
      if (!detail) return error(404, "work_item_not_found", "Work item is unavailable");
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const command = {
        instanceId,
        actorId: principalId,
        expectedInstanceVersion: intField(body, "expectedInstanceVersion"),
        expectedWorkItemVersion: intField(body, "expectedWorkItemVersion"),
        reasonCode: stringField(body, "reasonCode") || undefined,
        comment: stringField(body, "comment") || undefined,
        requestId: rid,
      };
      const result = actionMatch[2] === "approve"
        ? await services.workflow.approve(command)
        : await services.workflow.returnForCorrection(command);
      return json(result);
    }

    const timelineMatch = pathname.match(/^\/api\/workhub\/travel-requests\/([^/]+)\/timeline$/u);
    if (timelineMatch && request.method === "GET") {
      const id = decodeURIComponent(timelineMatch[1]);
      const page = await timelineFor(principalId, services, environment).list({
        principalId,
        resourceType: WORKHUB_TRAVEL_RESOURCE_TYPE,
        resourceId: id,
        limit: 50,
      });
      return json(page);
    }

    if (request.method === "GET" && pathname === "/api/workhub/notifications") {
      const items = await services.notifications.list(principalId, { limit: 50 });
      // Keep domain records authoritative even if the secondary preference source fails.
      let deliveryPreference: NotificationDeliveryProjection = { status: "unavailable" };
      try {
        if (await findScopeMembership(env.DB, principalId, WORKHUB_APP_SCOPE_ID)) {
          deliveryPreference = await projectNotificationDeliveryDecisions({
            scope: { userId: principalId, environment },
            policy: WORKHUB_NOTIFICATION_PREFERENCE_POLICY,
            store: new D1NotificationPreferencesStore(env.DB, WORKHUB_NOTIFICATION_PREFERENCE_POLICY),
            records: items,
          });
        }
      } catch {
        // Do not confuse an unavailable decision with a user opting out.
      }
      return json({ items, deliveryPreference });
    }
    if (request.method === "GET" && pathname === "/api/workhub/notifications/unread-count") {
      return json({ unreadCount: await services.notifications.countUnread(principalId) });
    }

    const notificationMatch = pathname.match(/^\/api\/workhub\/notifications\/([^/]+)\/(read|archive)$/u);
    if (notificationMatch && request.method === "POST") {
      const body = await bodyRecord(request);
      if (body instanceof Response) return body;
      const id = decodeURIComponent(notificationMatch[1]);
      const expectedVersion = intField(body, "expectedVersion");
      if (notificationMatch[2] === "read") {
        await services.notifications.markRead(principalId, id, expectedVersion);
      } else {
        await services.notifications.archive(principalId, id, expectedVersion);
      }
      return json({ ok: true });
    }

    return error(404, "not_found", "WORKHUB API route was not found");
  } catch (caught) {
    if (caught instanceof WorkhubExpenseError) {
      const status = caught.code === "forbidden" ? 403
        : caught.code === "not_found" ? 404
          : caught.code === "conflict" ? 409
            : caught.code === "invalid_input" ? 400 : 503;
      return error(status, `expense_${caught.code}`, caught.message);
    }
    if (caught instanceof WorkhubAnnouncementError) {
      const status = caught.code === "forbidden" ? 403 : caught.code === "invalid_input" ? 400 : 503;
      return error(status, `announcement_${caught.code}`, caught.message);
    }
    if (caught instanceof SearchRequestError) {
      return error(400, `search_${caught.code}`, "Search request is invalid");
    }
    if (caught instanceof TravelRequestError) {
      return error(statusForTravelError(caught.code), `travel_request_${caught.code}`, caught.message);
    }
    if (caught instanceof WorkflowError) {
      return error(statusForWorkflowError(caught.code), `workflow_${caught.code}`, caught.message);
    }
    if (caught instanceof TransactionalNotificationError) {
      const status = caught.code === "not_found" ? 404 : caught.code === "conflict" ? 409 : 400;
      return error(status, `notification_${caught.code}`, caught.message);
    }
    return error(500, "workhub_business_error", "WORKHUB business operation failed");
  }
};
