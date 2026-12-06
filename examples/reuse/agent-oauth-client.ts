import { auth, extractWWWAuthenticateParams, type AuthOptions, type AuthResult,
  type OAuthClientProvider } from "@modelcontextprotocol/client";

type ClientFetch = NonNullable<AuthOptions["fetchFn"]>;

/** Opt-in host-side reference composition. SDK owns discovery, PKCE, resource
 * indicator and code exchange. The host owns provider storage, browser redirect,
 * callback CSRF state and trust of configured endpoints. Not a worker dependency. */
export class AgentOAuthClient {
  private readonly serverUrl: URL;
  constructor(serverUrl: string, private readonly provider: OAuthClientProvider,
    private readonly fetchFn: ClientFetch) {
    this.serverUrl = new URL(serverUrl);
    if (this.serverUrl.protocol !== "https:" || this.serverUrl.username ||
        this.serverUrl.password || this.serverUrl.hash || this.serverUrl.search)
      throw new TypeError("Invalid agent resource URL");
  }

  async begin(challenge: Response): Promise<AuthResult> {
    if (challenge.status !== 401) throw new Error("Expected OAuth challenge");
    const {resourceMetadataUrl,scope}=extractWWWAuthenticateParams(challenge);
    const expected=new URL("/.well-known/oauth-protected-resource"+
      (this.serverUrl.pathname==="/"?"":this.serverUrl.pathname),this.serverUrl.origin);
    if (!resourceMetadataUrl || resourceMetadataUrl.href!==expected.href)
      throw new Error("Unexpected protected resource metadata");
    return auth(this.provider,{serverUrl:this.serverUrl,resourceMetadataUrl,scope,fetchFn:this.fetchFn});
  }

  /** expectedState is the host's trusted, single-use state from the pending
   * login session, not an input copied from the callback. */
  async finish(callback: URL, expectedState: string): Promise<AuthResult> {
    const redirect=this.provider.redirectUrl;
    if (!redirect || !expectedState) throw new Error("Missing OAuth session");
    const expected=new URL(redirect);
    if (callback.origin!==expected.origin || callback.pathname!==expected.pathname ||
        callback.hash || callback.username || callback.password ||
        callback.searchParams.getAll("state").length!==1 ||
        callback.searchParams.get("state")!==expectedState ||
        callback.searchParams.has("error") ||
        callback.searchParams.getAll("code").length!==1 ||
        callback.searchParams.getAll("iss").length>1)
      throw new Error("Invalid OAuth callback");
    const code=callback.searchParams.get("code");
    if (!code) throw new Error("Missing authorization code");
    return auth(this.provider,{serverUrl:this.serverUrl,authorizationCode:code,
      iss:callback.searchParams.get("iss")??undefined,fetchFn:this.fetchFn});
  }
}
