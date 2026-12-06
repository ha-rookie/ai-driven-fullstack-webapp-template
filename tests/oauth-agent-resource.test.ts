import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import {D1AgentRegistry,OAuthAgentResource,authorizeActorAction,registeredAgentDependencies,
  type ActorGrant,type OAuthAgentConfig} from "../src/worker/authorization";
const grant:ActorGrant={scopeId:"scope-a",toolId:"document.get",action:"document:read",mode:"read"};
const config:OAuthAgentConfig={issuer:"https://as.example.invalid",resource:"https://app.example.invalid/mcp",
  introspectionEndpoint:"https://as.example.invalid/introspect",scopes:{"documents.read":[grant]}};
const context={requestId:"r",method:"POST",path:"/mcp"};
const request=new Request(config.resource,{headers:{authorization:"Bearer synthetic.fixture"}});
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
  const baseline={active:true,iss:config.issuer,aud:config.resource,exp:2000,
    sub:"external-user",client_id:"external-host",token_type:"Bearer",scope:"documents.read"};
  let claims:Record<string,unknown>={...baseline},calls=0,maps=0,available=true;
  const registry=new OAuthAgentResource(config,{
    registry:new D1AgentRegistry(db,"test"),now:()=>1000000,
    introspectionAuthorization:async()=>"Basic fixture-only",
    fetch:async(url,init)=>{
      calls++;assert.equal(url,config.introspectionEndpoint);assert.equal(init.method,"POST");
      assert.equal(init.redirect,"error");assert.equal(new Headers(init.headers).get("authorization"),"Basic fixture-only");
      assert.equal((init.body as URLSearchParams).get("token"),"synthetic.fixture");
      return available?Response.json(claims):new Response(null,{status:503});
    },
    lookupBinding:async(k)=>{
      maps++;return k.issuer===config.issuer&&k.subject==="external-user"&&k.clientId==="external-host"?
        {connectionId:"conn-a",userId:"user-a",clientId:"client-a"}:null;
    },
  });
  const run=()=>authorizeActorAction({scopeId:"scope-a",resourceId:"doc-a"},
    {toolId:grant.toolId,action:grant.action,mode:"read",userPolicy:{"document:read":["reader"]}},
    registeredAgentDependencies(request,registry,db,{now:()=>1000000,audit:{write:()=>undefined},
      loadEgressGrants:async()=>[grant],loadResourceAccess:async()=>({scopeId:"scope-a",allowed:true})}),context);
  return {sqlite,registry,run,setClaims:(patch:Record<string,unknown>)=>{claims={...baseline,...patch};},
    calls:()=>calls,maps:()=>maps,unavailable:()=>{available=false;}};
}
test("#278 RFC9728 metadata and RFC6750 challenge support configured resource discovery",async()=>{
  const f=setup();try{
    assert.equal(f.registry.metadataUrl,"https://app.example.invalid/.well-known/oauth-protected-resource/mcp");
    const challenge=f.registry.challenge("missing",["documents.read"]);
    assert.equal(challenge.status,401);
    const discovery=challenge.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
    assert.equal(discovery,f.registry.metadataUrl);
    assert.deepEqual(await f.registry.metadata().json(),{resource:config.resource,
      authorization_servers:[config.issuer],scopes_supported:["documents.read"],bearer_methods_supported:["header"]});
    assert.equal(f.registry.challenge("insufficient_scope",["documents.read","unregistered"]).status,403);
    assert.equal(f.registry.challenge("invalid_token").headers.get("cache-control"),"no-store");
  }finally{f.sqlite.close();}
});
test("#278 OAuth introspection maps external subject/client to current internal identity and policy",async()=>{
  const f=setup();try{
    assert.equal((await f.run()).allowed,true);
    assert.equal((await f.registry.resolve(request))?.actor.delegatedUserId,"user-a");
    assert.equal(f.calls(),2);assert.equal(f.maps(),2);
    f.sqlite.exec("UPDATE agent_connections SET consent_active=0");
    assert.equal((await f.run()).allowed,false);
    f.sqlite.exec("UPDATE agent_connections SET consent_active=1");
    f.sqlite.exec("UPDATE users SET status='disabled'");
    assert.equal((await f.run()).allowed,false);
  }finally{f.sqlite.close();}
});
test("#278 inactive, wrong issuer/audience, expiry, future nbf, wrong subject/client and absent delegation deny",async()=>{
  const f=setup();try{
    const cases=[{active:false},{iss:"https://other.invalid"},{aud:"https://other.invalid"},
      {aud:[config.resource,"https://other.invalid"]},{exp:1000},{nbf:1001},
      {sub:"other-user"},{client_id:"other-host"},{sub:"external-host"},
      {scope:"documents.write"},{scope:""},{token_type:"DPoP"},{sub:null}];
    for(const claims of cases){f.setClaims(claims);assert.equal((await f.run()).allowed,false);}
    assert.equal(await f.registry.resolve(new Request(config.resource,{headers:{"x-user-id":"user-a"}})),null);
    assert.equal(await f.registry.resolve(new Request(config.resource,{headers:{authorization:"Bearer a, Bearer b"}})),null);
  }finally{f.sqlite.close();}
});
test("#278 OAuth grant remains intersected with current registered client, membership and egress",async()=>{
  const f=setup();try{
    assert.equal((await f.run()).allowed,true);
    f.sqlite.exec("UPDATE agent_clients SET grants_json='[]'");assert.equal((await f.run()).allowed,false);
    f.sqlite.prepare("UPDATE agent_clients SET grants_json=?").run(JSON.stringify([grant]));
    f.sqlite.exec("DELETE FROM scope_memberships");assert.equal((await f.run()).allowed,false);
  }finally{f.sqlite.close();}
});
test("#278 introspection outage is an operational failure rather than cached allow",async()=>{
  const f=setup();try{
    assert.equal((await f.run()).allowed,true);f.unavailable();
    await assert.rejects(f.run(),/Introspection unavailable/);
  }finally{f.sqlite.close();}
});
