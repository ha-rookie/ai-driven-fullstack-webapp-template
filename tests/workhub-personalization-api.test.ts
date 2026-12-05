import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import test from "node:test";
import {issueApplicationSession} from "../src/worker/auth/application-session";
import {deriveCsrfToken} from "../src/worker/http/csrf";
import {handleWorkhubBusinessApi} from "../src/worker/workhub-business-api";
import {D1PersonalizationStore} from "../src/worker/d1-personalization-store";
import {WORKHUB_PERSONALIZATION_POLICY as policy} from "../src/worker/workhub-personalization-api";
import {D1WorkhubTableViewsStore} from "../src/worker/d1-workhub-table-views-store";
import {defaultTablePreference,travelTableDefinition as table} from "../src/shared/data-table";

const aoi="workhub-demo-aoi",ren="workhub-demo-ren",admin="workhub-demo-kai";
const t=(key:string,type="app")=>({type,key});
const fixture=async()=>{
 const sqlite=new DatabaseSync(":memory:");
 for(const name of ["0002_auth_foundation","0003_authorization_foundation","0007_session_idle_timeout","0008_user_lifecycle","0015_operation_modes","0039_workhub_table_views","0040_personalization"])sqlite.exec(readFileSync("migrations/"+name+".sql","utf8"));
 const stamp=new Date().toISOString();
 for(const id of [aoi,ren,admin])sqlite.prepare("INSERT INTO users(id,created_at,updated_at) VALUES(?,?,?)").run(id,stamp,stamp);
 sqlite.prepare("INSERT INTO resource_scopes(id,name,created_at,updated_at) VALUES(?,?,?,?)").run("workhub-company","fixture",stamp,stamp);
 for(const [id,role] of [[aoi,"employee"],[ren,"manager"],[admin,"system_admin"]])sqlite.prepare("INSERT INTO scope_memberships(scope_id,user_id,role,created_at,updated_at) VALUES(?,?,?,?,?)").run("workhub-company",id,role,stamp,stamp);
 for(const e of ["local","test"])sqlite.prepare("INSERT INTO operation_modes VALUES(?,?,?,?,?,?)").run(e,"normal",1,stamp,"fixture","fixture");
 type Bound={execute:()=>{success:boolean;results:unknown[];meta:{changes:number}}};
 let batches=0,viewReads=0;
 let afterBatch: (()=>void)|undefined;
 const DB={prepare(sql:string){
  if(sql.includes("FROM workhub_saved_views"))viewReads++;
  const stmt=sqlite.prepare(sql);return {bind(...args:SQLInputValue[]){
   const execute=()=>/^SELECT\b/i.test(sql)?{success:true,results:stmt.all(...args),meta:{changes:0}}:{success:true,results:[],meta:{changes:Number(stmt.run(...args).changes)}};
   return {execute,first:async()=>stmt.get(...args)??null,all:async()=>execute(),run:async()=>execute()};
  }};},async batch(stmts:Bound[]){batches++;sqlite.exec("BEGIN");try{const r=stmts.map(s=>s.execute());sqlite.exec("COMMIT");const hook=afterBatch;afterBatch=undefined;hook?.();return r;}catch(e){sqlite.exec("ROLLBACK");throw e;}}} as unknown as D1Database;
 const tokens=new Map<string,string>();for(const id of [aoi,ren,admin])tokens.set(id,(await issueApplicationSession(DB,id)).token);
 const call=async(user:string|null=aoi,body?:unknown,opts:{environment?:string;csrf?:boolean;method?:string;query?:string;token?:string}={})=>{
   const headers:Record<string,string>={};const token=opts.token??(user?tokens.get(user):undefined);
   if(token){headers.cookie="app_session="+token;if(opts.csrf!==false)headers["x-csrf-token"]=await deriveCsrfToken(token);}
   if(body!==undefined)headers["content-type"]="application/json";
   const response=await handleWorkhubBusinessApi(new Request("https://example.test/api/workhub/personalization"+(opts.query??""),{method:opts.method??(body===undefined?"GET":"POST"),headers,...(body===undefined?{}:{body:JSON.stringify(body)})}),{DB,RUNTIME_ENVIRONMENT:opts.environment??"local"});
   assert.ok(response);assert.equal(response.headers.get("cache-control"),"no-store");return response;
 };
 const role=(id:string,r:string)=>sqlite.prepare("UPDATE scope_memberships SET role=? WHERE user_id=?").run(r,id);
 return {sqlite,DB,call,role,tokens,counts:()=>({batches,viewReads}),afterNextBatch:(hook:()=>void)=>{afterBatch=hook;}};
};
const favorite=(target:ReturnType<typeof t>)=>({action:"favorite_add",target});
const pin=(target:ReturnType<typeof t>,expectedVersion:number)=>({action:"pin",placement:"home",target,expectedVersion});
const reorder=(targets:ReturnType<typeof t>[],expectedVersion:number)=>({action:"reorder",placement:"home",targets,expectedVersion});

test("#292 API session, CSRF, operation mode and missing membership fail closed",async()=>{
 const f=await fixture();try{
  assert.equal((await f.call(null)).status,401);
  assert.equal((await f.call(aoi,undefined,{token:"expired-fixture"})).status,401);
  assert.equal((await f.call(aoi,favorite(t("travel-request")),{csrf:false})).status,403);
  f.sqlite.exec("UPDATE operation_modes SET mode='read-only' WHERE environment='local'");
  assert.equal((await f.call()).status,200);
  assert.equal((await f.call(aoi,favorite(t("travel-request")))).status,503);
  f.sqlite.exec("UPDATE operation_modes SET mode='maintenance' WHERE environment='local'");
  assert.equal((await f.call()).status,503);
  f.sqlite.exec("DELETE FROM operation_modes WHERE environment='local'");
  assert.equal((await f.call()).status,503);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM personalization_favorites").get()?.n,0);
  f.sqlite.exec("DELETE FROM scope_memberships WHERE user_id='workhub-demo-aoi'");
  assert.equal((await f.call(aoi,undefined,{environment:"test"})).status,403);
  assert.equal((await f.call(aoi,undefined,{environment:"bad"})).status,503);
 }finally{f.sqlite.close();}
});
test("#292 API owned favorites/pins/recent, no cross-user or cross-environment state",async()=>{
 const f=await fixture();try{
  assert.equal((await f.call(aoi,favorite(t("travel-request")))).status,200);
  assert.equal((await f.call(aoi,pin(t("expense-settlement"),0))).status,200);
  assert.equal((await f.call(aoi,{action:"recent_record",target:t("travel-expense-current","document")})).status,200);
  const before=f.counts();const r=await f.call();const body=await r.json() as {items:{kind:string;target:{key:string}}[];placementVersions:Record<string,number>};
  assert.equal(f.counts().batches-before.batches,1);
  assert.deepEqual(body.items.map(i=>i.kind),["favorite","pinned","recent"]);assert.deepEqual(body.placementVersions,{home:1,launcher:0});
  assert.doesNotMatch(JSON.stringify(body),/userId|environment|items_json|workhub-demo-aoi/);
  assert.deepEqual((await (await f.call(ren)).json() as {items:unknown[]}).items,[]);
  assert.deepEqual((await (await f.call(aoi,undefined,{environment:"test"})).json() as {items:unknown[]}).items,[]);
  assert.equal((await f.call(aoi,{action:"favorite_remove",target:t("travel-request")})).status,200);
  assert.equal((await f.call(aoi,{action:"unpin",target:t("expense-settlement"),placement:"home",expectedVersion:1})).status,200);
  assert.equal((await (await f.call()).json() as {placementVersions:{home:number}}).placementVersions.home,2);
 }finally{f.sqlite.close();}
});
test("#292 API revocation and hidden pins never expose stale refs; stale snapshots cannot reorder",async()=>{
 const f=await fixture();try{
  await f.call(aoi,pin(t("travel-request"),0));await f.call(aoi,pin(t("announcements"),1));
  await f.call(aoi,favorite(t("travel-request")));
  const initial=await (await f.call()).json() as {placementVersions:{home:number}};
  assert.equal(initial.placementVersions.home,2);
  f.role(aoi,"newcomer");
  const body=await (await f.call()).json() as {items:{displayOrder:number}[];placementVersions:{home:number}};
  assert.doesNotMatch(JSON.stringify(body),/travel-request|出張申請/);assert.equal(body.items.length,1);assert.equal(body.items[0].displayOrder,0);assert.equal(body.placementVersions.home,2);
  assert.equal((await f.call(aoi,reorder([t("announcements")],2))).status,409);
  assert.equal((await f.call(aoi,favorite(t("travel-request")))).status,403);
  f.role(aoi,"employee");
  assert.equal((await f.call(aoi,reorder([t("announcements"),t("travel-request")],2))).status,200);
  assert.equal((await f.call(aoi,reorder([t("travel-request"),t("announcements")],initial.placementVersions.home))).status,409);
 }finally{f.sqlite.close();}
});
test("#292 API saved views require current owner/env/role and valid schema; batch lookup bounded",async()=>{
 const f=await fixture();try{
  const pref=defaultTablePreference(table);const input={tableId:table.id,name:"Owned view",schemaVersion:1,filters:{},sort:table.defaultSort,visibleColumns:pref.visibleColumns,columnOrder:pref.columnOrder,pageSize:10,density:"comfortable",isDefault:false};
  const own=await new D1WorkhubTableViewsStore(f.DB,"local",aoi).createView(input);
  const foreign=await new D1WorkhubTableViewsStore(f.DB,"local",ren).createView({...input,name:"Foreign private"});
  const otherEnv=await new D1WorkhubTableViewsStore(f.DB,"test",aoi).createView({...input,name:"Other environment"});
  assert.equal((await f.call(aoi,favorite(t(own.id,"saved_view")))).status,200);
  assert.equal((await f.call(aoi,favorite(t(foreign.id,"saved_view")))).status,403);
  assert.equal((await f.call(aoi,favorite(t(otherEnv.id,"saved_view")))).status,403);
  assert.equal((await f.call(admin,favorite(t(own.id,"saved_view")))).status,403);
  const before=f.counts();assert.match(await (await f.call()).text(),/Owned view/);assert.equal(f.counts().viewReads-before.viewReads,1);
  f.sqlite.prepare("UPDATE workhub_saved_views SET value_json='{}' WHERE id=?").run(own.id);
  const body=await (await f.call()).text();assert.doesNotMatch(body,/Owned view|Foreign private|Other environment/);assert.ok(!body.includes(own.id));
 }finally{f.sqlite.close();}
});
test("#292 API strict commands, sensitive Recent and dependency errors never leak private data",async()=>{
 const f=await fixture();try{
  for(const body of [{...favorite(t("travel-request")),userId:ren},{...favorite(t("travel-request")),role:"system_admin"},{...favorite(t("travel-request")),environment:"test"},favorite(t("https://example.test")),pin(t("travel-request"),-1),reorder([t("announcements"),t("announcements")],0),{action:"recent_record",target:t("admin-portal")},{action:"recent_record",target:t("a","saved_view")}])assert.equal((await f.call(aoi,body)).status,422);
  assert.equal((await f.call(aoi,undefined,{query:"?userId="+ren})).status,400);
  assert.equal((await f.call(aoi,undefined,{method:"PUT"})).status,405);
  assert.equal((await f.call(aoi,favorite(t("unknown")))).status,403);
  const store=new D1PersonalizationStore(f.DB,{userId:aoi,environment:"local"},policy);
  await store.recordRecent(t("admin-portal"));
  assert.doesNotMatch(await (await f.call()).text(),/admin-portal/);
  f.sqlite.exec("DROP TABLE personalization_favorites");
  const response=await f.call();assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/no such table|personalization_favorites|items/);
 }finally{f.sqlite.close();}
});

test("#292 API snapshot remains coherent when a concurrent placement update commits after the read batch",async()=>{
 const f=await fixture();try{
  assert.equal((await f.call(aoi,pin(t("travel-request"),0))).status,200);
  f.afterNextBatch(()=>{
    const row=f.sqlite.prepare("SELECT items_json FROM personalization_pinned_placements WHERE user_id=? AND environment=? AND placement=?").get(aoi,"local","home");
    assert.ok(row);
    const items=JSON.parse(String(row.items_json));
    items.push({target:t("announcements"),createdAt:Date.now(),displayOrder:1,version:1});
    f.sqlite.prepare("UPDATE personalization_pinned_placements SET items_json=?,version=2 WHERE user_id=? AND environment=? AND placement=? AND version=1").run(JSON.stringify(items),aoi,"local","home");
  });
  const old=await (await f.call()).json() as {items:{target:{key:string}}[];placementVersions:{home:number}};
  assert.deepEqual(old.items.map(i=>i.target.key),["travel-request"]);
  assert.equal(old.placementVersions.home,1);
  assert.equal((await f.call(aoi,reorder([t("travel-request")],old.placementVersions.home))).status,409);
  const latest=await (await f.call()).json() as typeof old;
  assert.deepEqual(latest.items.map(i=>i.target.key),["travel-request","announcements"]);
  assert.equal(latest.placementVersions.home,2);
 }finally{f.sqlite.close();}
});
