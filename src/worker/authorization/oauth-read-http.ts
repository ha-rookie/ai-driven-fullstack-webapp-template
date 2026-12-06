import { authorizeActorAction, type ActorActionDefinition, type ActorGuardDependencies,
  type ActorResourceInput } from "./actor-guard";
import { registeredAgentDependencies } from "./actor-registry";
import { OAuthAgentResource } from "./oauth-agent-resource";
import type { AuditActorIdentity, RequestContext } from "../audit/types";
import { writeAuditSafely } from "../audit/audit-logger";

const MAX_BODY_BYTES = 8192;
const error = (status: number, code: string): Response =>
  Response.json({error:code},{status,headers:{"cache-control":"no-store"}});
const methodNotAllowed = (method: string): Response =>
  new Response(null,{status:405,headers:{allow:method,"cache-control":"no-store"}});
class InvalidRequestBody extends Error {
  constructor(readonly tooLarge: boolean) { super("Invalid request body"); }
}

async function readBoundedJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new InvalidRequestBody(false);
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length)>MAX_BODY_BYTES))
    throw new InvalidRequestBody(true);
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidRequestBody(false);
  const decoder = new TextDecoder("utf-8",{fatal:true});
  let bytes=0, text="";
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      bytes+=value.byteLength;
      if (bytes>MAX_BODY_BYTES) {
        await reader.cancel();
        throw new InvalidRequestBody(true);
      }
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode()) as unknown;
  } catch(cause) {
    if(cause instanceof InvalidRequestBody) throw cause;
    throw new InvalidRequestBody(false);
  } finally { reader.releaseLock(); }
}

export interface OAuthReadHttpOptions {
  readonly resource: OAuthAgentResource;
  readonly db: D1Database;
  readonly definition: ActorActionDefinition;
  readonly policy: Omit<ActorGuardDependencies,"resolveActor"|"loadMembership">;
  readonly requestedScopes: readonly string[];
  /** Existing read-only service, with its normal projection and business constraints.
   * No request, bearer token or provider claims are passed to this callback. */
  readonly execute: (input: Readonly<ActorResourceInput>,
    principal: Extract<AuditActorIdentity,{actorType:"agent"}>,role: string) => Promise<unknown>;
}

/** Opt-in resource-server HTTP composition. Not a deployed endpoint, MCP transport,
 * authorization server, or write/approval boundary. Unmatched routes return null. */
export function createOAuthReadHttpHandler(options: OAuthReadHttpOptions) {
  if (options.definition.mode!=="read") throw new TypeError("Read-only action required");
  const {resource,db,policy,execute}=options;
  const definition={...options.definition};
  const scopes=[...options.requestedScopes];
  const route=resource.resourceUrl, metadata=resource.metadataUrl;
  if (route===metadata) throw new TypeError("Conflicting OAuth resource routes");
  return async (request: Request, context: RequestContext): Promise<Response | null> => {
    const url=new URL(request.url);
    const address=url.origin+url.pathname;
    if (address!==route && address!==metadata) return null;
    if (url.search || url.hash || url.username || url.password) return error(400,"invalid_request");
    if (address===metadata) return request.method==="GET"?resource.metadata():methodNotAllowed("GET");
    if (request.method!=="POST") return methodNotAllowed("POST");
    if (!request.headers.get("authorization")) {
      writeAuditSafely(policy.audit,{...context,category:"authorization",action:"actor.authorize",
        outcome:"failure",reason:"identity_unavailable"});
      return resource.challenge("missing",scopes);
    }
    let raw: unknown;
    try { raw=await readBoundedJson(request); }
    catch(cause) {
      return cause instanceof InvalidRequestBody && cause.tooLarge
        ? error(413,"request_too_large") : error(400,"invalid_request");
    }
    try {
      const decision=await authorizeActorAction(raw,definition,
        registeredAgentDependencies(request,resource,db,policy),context);
      if (!decision.allowed) {
        if(decision.reason==="invalid_input") return error(400,"invalid_request");
        if(decision.reason==="invalid_action") return error(503,"authorization_unavailable");
        if(decision.reason==="identity_unavailable"||decision.reason==="identity_inactive")
          return resource.challenge("invalid_token");
        return resource.challenge("insufficient_scope",scopes);
      }
      if(decision.actor.actorType!=="agent") return resource.challenge("invalid_token");
      // The guard has already validated the locally parsed plain object and exact keys.
      const input=raw as ActorResourceInput;
      const result=await execute(Object.freeze({scopeId:input.scopeId,resourceId:input.resourceId}),
        decision.actor,decision.role);
      return Response.json(result,{headers:{"cache-control":"no-store"}});
    } catch {
      // Do not serialize dependency/provider/SQL errors or credential data.
      return error(503,"service_unavailable");
    }
  };
}
