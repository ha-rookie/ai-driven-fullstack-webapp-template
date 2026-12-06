import type { ActorGrant } from "./actor-guard";
import { D1AgentRegistry, isCurrentAgent, type AgentRequestRegistry, type RegisteredAgent } from "./actor-registry";

export interface OAuthConnectionBinding {
  readonly connectionId: string;
  readonly userId: string;
  readonly clientId: string;
}
export interface OAuthAgentConfig {
  readonly issuer: string;
  readonly resource: string;
  readonly introspectionEndpoint: string;
  readonly scopes: Readonly<Record<string, readonly ActorGrant[]>>;
}
export interface OAuthAgentDependencies {
  readonly registry: D1AgentRegistry;
  readonly now: () => number;
  /** Trusted server-side AS client authentication; not the incoming bearer. */
  readonly introspectionAuthorization: () => Promise<string>;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Protected explicit user-delegated mapping, not automatic account linking.
   * The registered AS/client must prohibit client-credentials grants on this path. */
  readonly lookupBinding: (key: {issuer:string; subject:string; clientId:string}) =>
    Promise<OAuthConnectionBinding | null>;
}
const httpsUrl = (value: string): URL => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search ||
      url.href !== value && url.href !== value+"/") throw new TypeError("Invalid OAuth URL");
  return url;
};
const scopePattern = /^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/;
const opaqueId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 &&
    ![...value].some(character => { const code = character.charCodeAt(0); return code < 32 || code === 127; });
const grantId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

export class OAuthAgentResource implements AgentRequestRegistry {
  readonly environment: D1AgentRegistry["environment"];
  readonly metadataUrl: string;
  private readonly issuer: string;
  private readonly resource: string;
  private readonly endpoint: string;
  private readonly scopes: ReadonlyMap<string,readonly ActorGrant[]>;

  constructor(config: OAuthAgentConfig, private readonly dependencies: OAuthAgentDependencies) {
    const resource = httpsUrl(config.resource);
    httpsUrl(config.issuer);
    httpsUrl(config.introspectionEndpoint);
    this.environment = dependencies.registry.environment;
    this.issuer = config.issuer;
    this.resource = config.resource;
    this.endpoint = config.introspectionEndpoint;
    this.metadataUrl = resource.origin+"/.well-known/oauth-protected-resource"+
      (resource.pathname === "/" ? "" : resource.pathname);
    const entries = Object.entries(config.scopes);
    if (!entries.length || entries.length > 100) throw new TypeError("Invalid OAuth scope policy");
    this.scopes = new Map(entries.map(([scope,grants]) => {
      if (!scopePattern.test(scope) || !Array.isArray(grants) || grants.length > 100 ||
          grants.some(g=>!g || !grantId(g.scopeId) || !grantId(g.toolId) || !grantId(g.action) ||
            !["read","write","admin"].includes(g.mode))) throw new TypeError("Invalid OAuth grant policy");
      return [scope,grants.map(g=>({scopeId:g.scopeId,toolId:g.toolId,action:g.action,mode:g.mode}))] as const;
    }));
  }
  get resourceUrl(): string { return new URL(this.resource).href; }

  /** RFC 9728 protected resource metadata; publish only via explicitly configured route. */
  metadata(): Response {
    return Response.json({resource:this.resource,authorization_servers:[this.issuer],
      scopes_supported:[...this.scopes.keys()],bearer_methods_supported:["header"]},
      {headers:{"cache-control":"no-store"}});
  }
  /** Generic HTTP challenge; never leak the token, subject or internal deny reason. */
  challenge(kind: "missing"|"invalid_token"|"insufficient_scope", requestedScopes: readonly string[]=[]): Response {
    const scopes = requestedScopes.filter(s=>this.scopes.has(s));
    const parts = ['resource_metadata="'+this.metadataUrl+'"'];
    if(kind!=="missing") parts.push('error="'+kind+'"');
    if(scopes.length) parts.push('scope="'+scopes.join(" ")+'"');
    return new Response(null,{status:kind==="insufficient_scope"?403:401,
      headers:{"www-authenticate":"Bearer "+parts.join(", "),"cache-control":"no-store"}});
  }

  /** RFC 7662 introspection on each call; intentionally stricter profile requires
   * issuer, single resource audience, expiry, client_id, sub, scope and Bearer.
   * No token forwarding to tools and no fallback to browser/local credentials. */
  async resolve(request: Request): Promise<RegisteredAgent | null> {
    const header = request.headers.get("authorization");
    const match = header?.match(/^Bearer ([A-Za-z0-9._~+/-]+={0,2})$/i);
    if (!match || match[1].length > 8192) return null;
    const authorization = await this.dependencies.introspectionAuthorization();
    if (!authorization || authorization===header || /[\r\n]/.test(authorization))
      throw new Error("Introspection client authentication unavailable");
    const response = await this.dependencies.fetch(this.endpoint,{
      method:"POST",redirect:"error",cache:"no-store",
      headers:{"content-type":"application/x-www-form-urlencoded",accept:"application/json",authorization},
      body:new URLSearchParams({token:match[1],token_type_hint:"access_token"}),
    });
    if (!response.ok) throw new Error("Introspection unavailable");
    const body = await response.text();
    if (body.length > 32768) return null;
    let parsed: unknown;
    try { parsed=JSON.parse(body); } catch { return null; }
    if (!parsed || typeof parsed!=="object" || Array.isArray(parsed)) return null;
    const claims=parsed as Record<string,unknown>;
    const now=this.dependencies.now();
    const exp=claims.exp;
    const audience=claims.aud;
    if (claims.active!==true || claims.iss!==this.issuer ||
        !(audience===this.resource || (Array.isArray(audience) && audience.length===1 && audience[0]===this.resource)) ||
        typeof exp!=="number" || !Number.isSafeInteger(exp) ||
        !Number.isSafeInteger(exp*1000) || !Number.isSafeInteger(now) || exp*1000<=now ||
        (claims.nbf!==undefined && (typeof claims.nbf!=="number" || !Number.isSafeInteger(claims.nbf) ||
          claims.nbf*1000>now)) ||
        !opaqueId(claims.sub) || !opaqueId(claims.client_id) || claims.sub===claims.client_id ||
        typeof claims.token_type!=="string" || claims.token_type.toLowerCase()!=="bearer" ||
        typeof claims.scope!=="string" || claims.scope.length>16384) return null;
    const tokens=claims.scope.split(" ");
    if(tokens.length>100 || tokens.some(s=>!scopePattern.test(s))) return null;
    const grants=[...new Set(tokens)].flatMap(scope=>this.scopes.get(scope)??[]);
    if(!grants.length) return null;
    const binding=await this.dependencies.lookupBinding({issuer:this.issuer,subject:claims.sub,clientId:claims.client_id});
    if(!binding) return null;
    const entry=await this.dependencies.registry.resolveOAuthConnection(binding,exp*1000,grants);
    return isCurrentAgent(entry,this.dependencies.now()) ? entry : null;
  }
}
