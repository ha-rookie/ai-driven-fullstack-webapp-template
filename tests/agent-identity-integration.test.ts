import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { generateSessionToken, hashSessionToken } from "../src/worker/auth";
import { authorizeActorAction, D1AgentRegistry, registeredAgentDependencies,
  searchWithRegisteredAgent, AgentSearchDenied, type ActorGrant,
  type ActorActionDefinition, type ActorGuardDependencies } from "../src/worker/authorization";
import { InMemorySearchCursorCodec, type SearchProvider, type SearchResultHydrator,
  type SearchAuthorizationService } from "../src/worker/search";
const definition: ActorActionDefinition = {
  toolId:"document.search", action:"document:read", mode:"read",
  userPolicy:{"document:read":["reader"]},
};
const grant: ActorGrant = { scopeId:"scope-a",toolId:definition.toolId,action:definition.action,mode:"read" };
const scope = { scopeId:"scope-a", resourceId:"doc-a" };
const context = { requestId:"req-a",method:"POST",path:"/synthetic-search" };
async function setup() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY,status TEXT);CREATE TABLE scope_memberships(scope_id TEXT,user_id TEXT,role TEXT);INSERT INTO users VALUES('user-a','active');INSERT INTO scope_memberships VALUES('scope-a','user-a','reader');");
  sqlite.exec(readFileSync("migrations/0042_agent_identity.sql","utf8"));
  const db = { prepare(sql:string) {
    const stmt=sqlite.prepare(sql);
    return {bind(...args:SQLInputValue[]) {return {first:async()=>stmt.get(...args)??null};}};
  }} as unknown as D1Database;
  const grants=JSON.stringify([grant]);
  sqlite.prepare("INSERT INTO agent_identities VALUES(?,?,?,?)").run("test","agent-a","active",grants);
  sqlite.prepare("INSERT INTO agent_clients VALUES(?,?,?,?)").run("test","client-a","active",grants);
  sqlite.prepare("INSERT INTO agent_connections VALUES(?,?,?,?,?,?,?,?)").run("test","conn-a","agent-a","instance-a","client-a","user-a","active",1);
  const token=generateSessionToken();
  const hash=await hashSessionToken(token);
  sqlite.prepare("INSERT INTO agent_credentials VALUES(?,?,?,?,?,?)").run("test",hash,"conn-a",2000,"active",grants);
  const request=new Request("https://example.invalid/search",{headers:{authorization:"Bearer "+token}});
  const registry=new D1AgentRegistry(db,"test");
  let allowed=true;
  const policy: Omit<ActorGuardDependencies,"resolveActor"|"loadMembership"> = {
    now:()=>1000, audit:{write:()=>undefined},loadEgressGrants:async()=>[grant],
    loadResourceAccess:async()=>({scopeId:scope.scopeId,allowed}),
  };
  const run=()=>authorizeActorAction(scope,definition,registeredAgentDependencies(request,registry,db,policy),context);
  return {sqlite,db,request,registry,run,policy,hash,token,setAllowed:(v:boolean)=>{allowed=v;}};
}

test("#278 current D1 identity resolves only a registered hashed bearer in the correct environment",async()=>{
  const f=await setup();try {
    assert.equal((await f.run()).allowed,true);
    assert.equal((await f.registry.resolve(f.request))?.actor.delegatedUserId,"user-a");
    assert.equal(await new D1AgentRegistry(f.db,"production").resolve(f.request),null);
    assert.equal(await f.registry.resolve(new Request("https://example.invalid",{headers:{"x-user-id":"user-a"}})),null);
    assert.equal(await f.registry.resolve(new Request("https://example.invalid",{headers:{authorization:"Bearer "+generateSessionToken()}})),null);
    assert.notEqual(f.hash,f.token);
    assert.equal(f.sqlite.prepare("SELECT token_hash FROM agent_credentials").get()?.token_hash,f.hash);
  }finally{f.sqlite.close();}
});
test("#278 D1 live agent, connection, client, consent, credential, expiry and user changes deny the next call",async()=>{
  const f=await setup();try {
    const cases=[
      ["UPDATE agent_identities SET status='revoked'","UPDATE agent_identities SET status='active'"],
      ["UPDATE agent_connections SET status='disabled'","UPDATE agent_connections SET status='active'"],
      ["UPDATE agent_clients SET status='revoked'","UPDATE agent_clients SET status='active'"],
      ["UPDATE agent_connections SET consent_active=0","UPDATE agent_connections SET consent_active=1"],
      ["UPDATE agent_credentials SET status='revoked'","UPDATE agent_credentials SET status='active'"],
      ["UPDATE agent_credentials SET expires_at=1000","UPDATE agent_credentials SET expires_at=2000"],
      ["UPDATE users SET status='disabled'","UPDATE users SET status='active'"],
    ];
    for(const [deny,restore] of cases){
      assert.equal((await f.run()).allowed,true);f.sqlite.exec(deny);
      assert.equal((await f.run()).allowed,false);f.sqlite.exec(restore);
    }
    f.sqlite.exec("DELETE FROM users");
    assert.equal(await f.registry.resolve(f.request),null);
    assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM agent_credentials").get()?.n,0);
  }finally{f.sqlite.close();}
});
test("#278 token, client, agent and current membership reductions are independent and malformed grants deny",async()=>{
  const f=await setup();try {
    const grants=JSON.stringify([grant]);
    for(const table of ["agent_credentials","agent_clients","agent_identities"]){
      f.sqlite.prepare("UPDATE "+table+" SET grants_json=?").run("[]");
      assert.equal((await f.run()).allowed,false);
      f.sqlite.prepare("UPDATE "+table+" SET grants_json=?").run(grants);
      assert.equal((await f.run()).allowed,true);
    }
    f.sqlite.prepare("UPDATE agent_clients SET grants_json=?").run('[{"scopeId":"scope-a","toolId":"document.search","action":"document:read","mode":"read","extra":true}]');
    assert.equal(await f.registry.resolve(f.request),null);
    f.sqlite.prepare("UPDATE agent_clients SET grants_json=?").run(grants);
    f.sqlite.exec("DELETE FROM scope_memberships");assert.equal((await f.run()).allowed,false);
  }finally{f.sqlite.close();}
});
test("#278 existing search service authorizes stale candidates before hydration and rechecks current ACL before return",async()=>{
  const f=await setup();try {
    let userAllowed=true,changeDuringHydration=false,hydrated:string[]=[];
    const provider:SearchProvider={async search({principal}){
      assert.equal(principal.principalId,"user-a");
      return {candidates:[{resourceType:"document",resourceId:"doc-a",category:"documents"},
        {resourceType:"document",resourceId:"doc-b",category:"documents"}],nextCursor:"next"};
    }};
    const userAuthorization:SearchAuthorizationService={async authorizeBatch({principal,candidates}){
      assert.equal(principal.principalId,"user-a");
      return candidates.map(c=>({...c,allowed:userAllowed&&c.resourceId==="doc-a"}));
    }};
    const hydrator:SearchResultHydrator={async hydrateBatch({candidates}){
      hydrated=candidates.map(c=>c.resourceId);
      if(changeDuringHydration)f.setAllowed(false);
      return candidates.map(c=>({...c,title:"current title"}));
    }};
    const codec=new InMemorySearchCursorCodec();
    const run=(query:{text:string;cursor?:string}={text:"a"})=>searchWithRegisteredAgent({
      request:f.request,db:f.db,registry:f.registry,scopeId:scope.scopeId,query,context,
      policy:{definitionFor:t=>t==="document"?definition:null,userAuthorization,
        actorPolicy:f.policy,loadResourceAccess:(_t,a,r)=>f.policy.loadResourceAccess(a,r)},
      provider,hydrator,cursorCodec:codec,
    });
    const first=await run();assert.deepEqual(first.results.map(r=>r.resourceId),["doc-a"]);
    assert.deepEqual(hydrated,["doc-a"]);assert.ok(first.nextCursor);
    userAllowed=false;hydrated=[];assert.deepEqual((await run()).results,[]);assert.deepEqual(hydrated,[]);
    userAllowed=true;changeDuringHydration=true;assert.deepEqual((await run()).results,[]);
    f.setAllowed(true);changeDuringHydration=false;
    f.sqlite.exec("UPDATE agent_connections SET consent_active=0");
    await assert.rejects(run({text:"a",cursor:first.nextCursor}),AgentSearchDenied);
  }finally{f.sqlite.close();}
});
test("#278 cross-environment registration and credential binding constraints reject mismatched references",async()=>{
  const f=await setup();try {
    assert.throws(()=>f.sqlite.prepare("INSERT INTO agent_credentials VALUES(?,?,?,?,?,?)").run("production",f.hash,"conn-a",2000,"active","[]"));
    assert.throws(()=>f.sqlite.prepare("INSERT INTO agent_connections VALUES(?,?,?,?,?,?,?,?)").run("production","conn-b","agent-a","instance-b","client-a","user-a","active",1));
  }finally{f.sqlite.close();}
});
