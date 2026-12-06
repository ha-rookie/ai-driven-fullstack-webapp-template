import { authorizeActorAction, type ActorActionDefinition, type ActorGuardDependencies } from "./actor-guard";
import { type AgentRequestRegistry, isCurrentAgent, registeredAgentDependencies, type RegisteredAgent } from "./actor-registry";
import { SearchApplicationService } from "../search/service";
import type { SearchCursorCodec } from "../search/cursor";
import type { SearchAuthorizationService, SearchCandidate, SearchProvider, SearchQuery,
  SearchResponse, SearchResultHydrator, SearchResultProjector, SearchPrincipal } from "../search/types";
import type { RequestContext } from "../audit/types";

export class AgentSearchDenied extends Error {
  constructor() { super("Agent search denied"); this.name = "AgentSearchDenied"; }
}

export interface AgentSearchPolicy {
  /** Registered server-side definition per resource type; never from search input. */
  readonly definitionFor: (resourceType: string) => ActorActionDefinition | null;
  /** Same current-user authorization used by the normal search service. */
  readonly userAuthorization: SearchAuthorizationService;
  readonly actorPolicy: Omit<ActorGuardDependencies, "resolveActor" | "loadMembership" | "loadResourceAccess">;
  /** Authoritative resource scope and current ACL; resource type is part of lookup. */
  readonly loadResourceAccess: (resourceType: string, actor: Parameters<ActorGuardDependencies["loadResourceAccess"]>[0],
    input: Parameters<ActorGuardDependencies["loadResourceAccess"]>[1]) =>
      ReturnType<ActorGuardDependencies["loadResourceAccess"]>;
}
const key = (entry: RegisteredAgent): string => JSON.stringify([
  entry.connectionId, entry.actor.agentId, entry.actor.instanceId, entry.actor.clientId,
  entry.actor.delegatedUserId,
]);

/** Opt-in registered adapter for #305. No new endpoint or search engine.
 * Project composition provides the normal provider/hydrator/ACL and server-selected scope.
 * Current registry state is checked before provider access, before each hydration and
 * once more before returning the final projected result. Cursor binding uses actor
 * connection identity while the existing user-facing search ports receive the user.
 */
export async function searchWithRegisteredAgent(input: {
  readonly request: Request;
  readonly db: D1Database;
  readonly registry: AgentRequestRegistry;
  readonly scopeId: string;
  readonly query: SearchQuery;
  readonly context: RequestContext;
  readonly policy: AgentSearchPolicy;
  readonly provider: SearchProvider;
  readonly hydrator: SearchResultHydrator;
  readonly cursorCodec: SearchCursorCodec;
  readonly projector?: SearchResultProjector;
}): Promise<SearchResponse> {
  const { request, db, registry, scopeId, context, policy } = input;
  const initial = await registry.resolve(request);
  if (!isCurrentAgent(initial, policy.actorPolicy.now())) throw new AgentSearchDenied();
  const binding = key(initial);
  const user: SearchPrincipal = { principalId: initial.actor.delegatedUserId, environment: registry.environment };
  const principal: SearchPrincipal = { principalId: binding, environment: registry.environment };
  const hasSearchScope = (entry: RegisteredAgent) => entry.actor.clientGrants.some((grant) =>
    grant.scopeId === scopeId && grant.mode === "read" &&
    entry.actor.agentGrants.some((other) => other.scopeId === grant.scopeId &&
      other.toolId === grant.toolId && other.action === grant.action && other.mode === grant.mode));
  if (!hasSearchScope(initial)) throw new AgentSearchDenied();

  const fresh = async () => {
    const current = await registry.resolve(request);
    if (!isCurrentAgent(current, policy.actorPolicy.now()) || key(current) !== binding ||
        !hasSearchScope(current)) throw new AgentSearchDenied();
    return current;
  };
  const authorization: SearchAuthorizationService = {
    async authorizeBatch({ candidates }) {
      if (candidates.length > 100) throw new AgentSearchDenied();
      await fresh();
      const decisions = await policy.userAuthorization.authorizeBatch({ principal: user, candidates });
      const results = [];
      for (const candidate of candidates) {
        const definition = policy.definitionFor(candidate.resourceType);
        const userAllowed = decisions.some((d) => d.resourceType === candidate.resourceType &&
          d.resourceId === candidate.resourceId && d.allowed === true);
        let allowed = false;
        if (userAllowed && definition?.mode === "read") {
          const deps = registeredAgentDependencies(request, registry, db, {
            ...policy.actorPolicy,
            loadResourceAccess: (actor, resource) => policy.loadResourceAccess(candidate.resourceType, actor, resource),
          });
          const decision = await authorizeActorAction({scopeId,resourceId:candidate.resourceId}, definition,
            { ...deps, resolveActor: async () => (await fresh()).actor }, context);
          allowed = decision.allowed;
        }
        results.push({ resourceType: candidate.resourceType, resourceId: candidate.resourceId, allowed });
      }
      return results;
    },
  };
  const service = new SearchApplicationService({
    search: async ({query}) => {
      await fresh();
      const page = await input.provider.search({query,principal:user});
      if (page.candidates.length > 100) throw new AgentSearchDenied();
      return page;
    },
  }, authorization, {
    hydrateBatch: async ({candidates}) => {
      const checked = await authorization.authorizeBatch({principal,candidates});
      const permitted = candidates.filter(c => checked.some(d => d.allowed &&
        d.resourceType === c.resourceType && d.resourceId === c.resourceId));
      return input.hydrator.hydrateBatch({principal:user,candidates:permitted});
    },
  }, input.cursorCodec, input.projector ? {
    project: ({result}) => input.projector?.project({principal:user,result}) ?? null,
  } : undefined);
  const result = await service.search(principal,input.query);
  const candidates: SearchCandidate[] = result.results.map(r => ({
    resourceType:r.resourceType,resourceId:r.resourceId,category:r.category,
  }));
  const checked = await authorization.authorizeBatch({principal,candidates});
  const results = result.results.filter(r => checked.some(d => d.allowed &&
    d.resourceType === r.resourceType && d.resourceId === r.resourceId));
  return { results, nextCursor: results.length ? result.nextCursor : null };
}
