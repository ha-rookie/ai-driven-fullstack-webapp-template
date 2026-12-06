import assert from "node:assert/strict";
import test from "node:test";
import {createHash,randomBytes} from "node:crypto";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import type { OAuthClientProvider, OAuthDiscoveryState, OAuthTokens,
  OAuthClientInformationContext } from "@modelcontextprotocol/client";
import { AgentOAuthClient } from "../examples/reuse/agent-oauth-client";

import {D1AgentRegistry,OAuthAgentResource,createOAuthReadHttpHandler,
  type ActorGrant,type ActorActionDefinition} from "../src/worker/authorization";

const issuer="https://as.example.invalid";
const resourceUrl="https://resource.example.invalid/agent-read";
const redirectUri="https://host.example.invalid/callback";
const externalClient="local-public-client";
const scopeName="documents.read";
const grant:ActorGrant={scopeId:"scope-a",toolId:"document.get",action:"document:read",mode:"read"};
const definition:ActorActionDefinition={toolId:grant.toolId,action:grant.action,mode:"read",
  userPolicy:{"document:read":["reader"]}};
const context={requestId:"req-fixture",method:"POST",path:"/agent-read"};
const verifier=()=>randomBytes(32).toString("base64url");
const challenge=(value:string)=>createHash("sha256").update(value).digest("base64url");

/** Test-only in-process authorization server; no network, registration, real login or production AS. */
function fixtureAuthorizationServer(){
  const codes=new Map<string,string>();
  const tokens=new Set<string>();
  let available=true;
  const metadata={issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",
    code_challenge_methods_supported:["S256"],response_types_supported:["code"],
    grant_types_supported:["authorization_code"],token_endpoint_auth_methods_supported:["none"],
    authorization_response_iss_parameter_supported:true};
  const invalid=()=>Response.json({error:"invalid_grant"},{status:400});
  const dispatch=async(request:Request):Promise<Response>=>{
    const url=new URL(request.url);
    if(url.origin!==issuer)return new Response(null,{status:404});
    if(url.pathname==="/.well-known/oauth-authorization-server"&&request.method==="GET")
      return Response.json(metadata);
    if(url.pathname==="/authorize"&&request.method==="GET"){
      const p=url.searchParams;
      const c=p.get("code_challenge");
      if(p.get("response_type")!=="code"||p.get("client_id")!==externalClient||
        p.get("redirect_uri")!==redirectUri||p.get("resource")!==resourceUrl||
        p.get("scope")!==scopeName||p.get("code_challenge_method")!=="S256"||
        !c||!/^[A-Za-z0-9_-]{43}$/.test(c)||!p.get("state"))return invalid();
      const code=verifier();codes.set(code,c);
      const callback=new URL(redirectUri);callback.searchParams.set("code",code);
      callback.searchParams.set("state",p.get("state")!);callback.searchParams.set("iss",issuer);
      return new Response(null,{status:302,headers:{location:callback.href}});
    }
    if(url.pathname==="/token"&&request.method==="POST"){
      const p=new URLSearchParams(await request.text());const code=p.get("code")??"";
      const expected=codes.get(code);
      if(!expected||p.get("grant_type")!=="authorization_code"||p.get("client_id")!==externalClient||
        p.get("redirect_uri")!==redirectUri||p.get("resource")!==resourceUrl||
        challenge(p.get("code_verifier")??"")!==expected)return invalid();
      codes.delete(code);const token=verifier();tokens.add(token);
      return Response.json({access_token:token,token_type:"Bearer",expires_in:1000,scope:scopeName},
        {headers:{"cache-control":"no-store"}});
    }
    if(url.pathname==="/introspect"&&request.method==="POST"){
      if(!available)return new Response(null,{status:503});
      if(request.headers.get("authorization")!=="Basic fixture-only")return new Response(null,{status:401});
      const p=new URLSearchParams(await request.text());
      if(p.get("token_type_hint")!=="access_token"||!tokens.has(p.get("token")??""))
        return Response.json({active:false});
      return Response.json({active:true,iss:issuer,aud:resourceUrl,exp:2000,sub:"external-user",
        client_id:externalClient,token_type:"Bearer",scope:scopeName});
    }
    return new Response(null,{status:404});
  };
  return {dispatch, revoke:(token:string)=>tokens.delete(token), outage:()=>{available=false;}};
}
function setup(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,status TEXT);CREATE TABLE scope_memberships(scope_id TEXT,user_id TEXT,role TEXT);INSERT INTO users VALUES('user-a','active');INSERT INTO scope_memberships VALUES('scope-a','user-a','reader');");
  sqlite.exec(readFileSync("migrations/0042_agent_identity.sql","utf8"));
  const grants=JSON.stringify([grant]);
  sqlite.prepare("INSERT INTO agent_identities VALUES(?,?,?,?)").run("test","agent-a","active",grants);
  sqlite.prepare("INSERT INTO agent_clients VALUES(?,?,?,?)").run("test","client-a","active",grants);
  sqlite.prepare("INSERT INTO agent_connections VALUES(?,?,?,?,?,?,?,?)").run("test","conn-a","agent-a","instance-a","client-a","user-a","active",1);
  const db={prepare(sql:string){const stmt=sqlite.prepare(sql);return {bind(...args:SQLInputValue[]){
    return {first:async()=>stmt.get(...args)??null};}};}} as unknown as D1Database;
  const as=fixtureAuthorizationServer();
  const resource=new OAuthAgentResource({issuer,resource:resourceUrl,
    introspectionEndpoint:issuer+"/introspect",scopes:{[scopeName]:[grant]}},{
    registry:new D1AgentRegistry(db,"test"),now:()=>1000000,
    introspectionAuthorization:async()=>"Basic fixture-only",
    fetch:async(url,init)=>as.dispatch(new Request(url,init)),
    lookupBinding:async(k)=>k.issuer===issuer&&k.subject==="external-user"&&k.clientId===externalClient?
      {connectionId:"conn-a",userId:"user-a",clientId:"client-a"}:null,
  });
  let calls=0;const audit:unknown[]=[];
  const options:Parameters<typeof createOAuthReadHttpHandler>[0]={
    resource,db,definition,requestedScopes:[scopeName],
    policy:{now:()=>1000000,audit:{write:event=>{audit.push(event);}},
      loadEgressGrants:async()=>[grant],loadResourceAccess:async(_actor,input)=>
        ({scopeId:"scope-a",allowed:input.resourceId==="doc-a"})},
    execute:async(input,actor,role)=>{
      calls++;assert.deepEqual(input,{scopeId:"scope-a",resourceId:"doc-a"});
      assert.equal(actor.delegatedUserId,"user-a");assert.equal(role,"reader");
      return {title:"authorized fixture document"};
    },
  };
  const handle=createOAuthReadHttpHandler(options);
  const call=(token?:string,body:unknown={scopeId:"scope-a",resourceId:"doc-a"},url=resourceUrl)=>
    handle(new Request(url,{method:"POST",headers:{"content-type":"application/json",
      ...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body)}),context);
  return {sqlite,as,resource,handle,call,options,calls:()=>calls,audit};
}
type Fixture=ReturnType<typeof setup>;
async function begin(f:Fixture){
  const denied=await f.call();assert.equal(denied?.status,401);
  const metadataUrl=denied?.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.ok(metadataUrl);
  const metadata=await f.handle(new Request(metadataUrl),context);assert.ok(metadata);
  const m=await metadata.json() as {resource:string;authorization_servers:string[];scopes_supported:string[]};
  assert.equal(m.resource,resourceUrl);assert.deepEqual(m.scopes_supported,[scopeName]);
  const asMetadata=await f.as.dispatch(new Request(m.authorization_servers[0]+"/.well-known/oauth-authorization-server"));
  const a=await asMetadata.json() as {issuer:string;authorization_endpoint:string;token_endpoint:string;code_challenge_methods_supported:string[]};
  assert.equal(a.issuer,issuer);assert.ok(a.code_challenge_methods_supported.includes("S256"));
  const v=verifier(),state=verifier(),authorizationUrl=new URL(a.authorization_endpoint);
  authorizationUrl.search=new URLSearchParams({response_type:"code",client_id:externalClient,
    redirect_uri:redirectUri,resource:m.resource,scope:scopeName,state,code_challenge:challenge(v),
    code_challenge_method:"S256"}).toString();
  const redirect=await f.as.dispatch(new Request(authorizationUrl));assert.equal(redirect.status,302);
  const callback=new URL(redirect.headers.get("location")!);
  assert.equal(callback.origin+callback.pathname,redirectUri);
  assert.equal(callback.searchParams.get("state"),state);assert.equal(callback.searchParams.get("iss"),issuer);
  const code=callback.searchParams.get("code");assert.ok(code);
  const exchange=(patch:Record<string,string>={})=>f.as.dispatch(new Request(a.token_endpoint,{
    method:"POST",body:new URLSearchParams({grant_type:"authorization_code",client_id:externalClient,
      redirect_uri:redirectUri,resource:m.resource,code,code_verifier:v,...patch}),
  }));
  return exchange;
}
async function login(f:Fixture){
  const exchange=await begin(f);const response=await exchange();assert.equal(response.status,200);
  const token=(await response.json() as {access_token:string}).access_token;assert.ok(token);
  assert.equal((await exchange()).status,400);return token;
}
test("#278 local OAuth discovery, PKCE S256, one-time exchange and authenticated read invoke real guard",async()=>{
  const f=setup();try {
    const token=await login(f);const result=await f.call(token);
    assert.equal(result?.status,200);assert.deepEqual(await result?.json(),{title:"authorized fixture document"});
    assert.equal(f.calls(),1);assert.equal(result?.headers.get("cache-control"),"no-store");
    assert.ok(!JSON.stringify(f.audit).includes(token));
    f.as.revoke(token);assert.equal((await f.call(token))?.status,401);assert.equal(f.calls(),1);
  }finally{f.sqlite.close();}
});
test("#278 local OAuth fixture denies wrong verifier, resource and client; no credential reaches business callback",async()=>{
  const f=setup();try{
    const exchange=await begin(f);
    const invalidExchanges: Record<string,string>[] = [{code_verifier:verifier()},
      {resource:"https://other.invalid/agent-read"},{client_id:"wrong-client"},
      {redirect_uri:"https://wrong.invalid/callback"}];
    for(const patch of invalidExchanges)
      assert.equal((await exchange(patch))?.status,400);
    assert.equal((await f.call("unknown.fixture"))?.status,401);
    assert.equal(f.calls(),0);
  }finally{f.sqlite.close();}
});
test("#278 HTTP resource route rejects query credentials, forged actor, invalid resource, method and oversized body",async()=>{
  const f=setup();try{
    const token=await login(f);
    assert.equal((await f.call(token,{scopeId:"scope-a",resourceId:"doc-a",userId:"user-b"}))?.status,400);
    assert.equal((await f.call(token,{scopeId:"scope-a",resourceId:"doc-b"}))?.status,403);
    assert.equal((await f.call(token,{scopeId:"scope-a",resourceId:"x".repeat(9000)}))?.status,413);
    assert.equal((await f.call(token,undefined,resourceUrl+"?access_token="+token))?.status,400);
    assert.equal((await f.handle(new Request(resourceUrl),context))?.status,405);
    assert.equal(await f.handle(new Request("https://other.invalid/agent-read"),context),null);
    assert.equal(f.calls(),0);
    assert.throws(()=>createOAuthReadHttpHandler({...f.options,definition:{...definition,mode:"write"}}),/Read-only/);
  }finally{f.sqlite.close();}
});
test("#278 HTTP guard rechecks consent and current grants and returns generic unavailable on AS outage",async()=>{
  const f=setup();try{
    const token=await login(f);assert.equal((await f.call(token))?.status,200);
    f.sqlite.exec("UPDATE agent_connections SET consent_active=0");
    assert.equal((await f.call(token))?.status,401);
    f.sqlite.exec("UPDATE agent_connections SET consent_active=1");
    f.sqlite.exec("UPDATE agent_clients SET grants_json='[]'");
    assert.equal((await f.call(token))?.status,403);
    f.as.outage();const unavailable=await f.call(token);
    assert.equal(unavailable?.status,503);assert.deepEqual(await unavailable?.json(),{error:"service_unavailable"});
    assert.equal(f.calls(),1);
  }finally{f.sqlite.close();}
});

/** Actual official SDK OAuth flow; the AS and HTTP transport remain in-process fixtures. */
function sdkHost(f:Fixture){
  let state="",v="",redirect:URL|undefined,discovery:OAuthDiscoveryState|undefined,tokens:OAuthTokens|undefined;
  let clientInfo={client_id:externalClient,issuer,token_endpoint_auth_method:"none" as const};
  const provider:OAuthClientProvider={
    redirectUrl:redirectUri,
    clientMetadata:{client_name:"Local interoperability fixture",redirect_uris:[redirectUri],
      grant_types:["authorization_code"],response_types:["code"],token_endpoint_auth_method:"none"},
    clientInformation:(ctx?:OAuthClientInformationContext)=>ctx?.issuer===issuer?clientInfo:undefined,
    saveClientInformation:info=>{clientInfo={client_id:info.client_id,issuer,token_endpoint_auth_method:"none"};},
    tokens:()=>tokens,saveTokens:value=>{tokens=value;},
    state:()=>{state=verifier();return state;},
    redirectToAuthorization:url=>{redirect=url;},
    saveCodeVerifier:value=>{v=value;},codeVerifier:()=>v,
    saveDiscoveryState:value=>{discovery=value;},discoveryState:()=>discovery,
    sdkLogger:{},
  };
  const client=new AgentOAuthClient(resourceUrl,provider,async(input,init)=>{
    const request=new Request(input,init);
    const url=new URL(request.url);
    if(url.origin===issuer)return f.as.dispatch(request);
    if(url.origin===new URL(resourceUrl).origin)
      return (await f.handle(request,context))??new Response(null,{status:404});
    throw new Error("Fixture refuses non-local network");
  });
  return {client,state:()=>state,tokens:()=>tokens,redirect:()=>redirect};
}
async function sdkBegin(f:Fixture){
  const host=sdkHost(f);const denied=await f.call();assert.ok(denied);
  assert.equal(await host.client.begin(denied),"REDIRECT");
  const url=host.redirect();assert.ok(url);
  assert.equal(url.searchParams.get("resource"),resourceUrl);
  assert.equal(url.searchParams.get("code_challenge_method"),"S256");
  const response=await f.as.dispatch(new Request(url));assert.equal(response.status,302);
  const callback=new URL(response.headers.get("location")!);
  return {host,callback};
}
test("#278 official MCP SDK 2.4 OAuth discovery, PKCE, callback and guarded read interoperability",async()=>{
  const f=setup();try{
    const {host,callback}=await sdkBegin(f);
    assert.equal(await host.client.finish(callback,host.state()),"AUTHORIZED");
    const token=host.tokens()?.access_token;assert.ok(token);
    assert.equal((await f.call(token))?.status,200);assert.equal(f.calls(),1);
    f.as.revoke(token);assert.equal((await f.call(token))?.status,401);
    assert.equal(f.calls(),1);
  }finally{f.sqlite.close();}
});
test("#278 official MCP SDK callback issuer mismatch and host state mismatch fail before token exchange",async()=>{
  const f=setup();try{
    const {host,callback}=await sdkBegin(f);
    await assert.rejects(host.client.finish(callback,"wrong-state"),/Invalid OAuth callback/);
    const wrong=new URL(callback);wrong.searchParams.set("iss","https://wrong.invalid");
    await assert.rejects(host.client.finish(wrong,host.state()));
    assert.equal(host.tokens(),undefined);assert.equal(f.calls(),0);
    assert.equal(await host.client.finish(callback,host.state()),"AUTHORIZED");
    assert.ok(host.tokens()?.access_token);
  }finally{f.sqlite.close();}
});
