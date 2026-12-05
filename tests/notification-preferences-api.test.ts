import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import test from "node:test";
import {issueApplicationSession} from "../src/worker/auth/application-session";
import {deriveCsrfToken} from "../src/worker/http/csrf";
import {handleWorkhubBusinessApi} from "../src/worker/workhub-business-api";
import {handleMyNotificationPreferencesApi} from "../src/worker/notification-preferences-api";
import {D1NotificationPreferencesStore} from "../src/worker/d1-notification-preferences-store";
import {WORKHUB_NOTIFICATION_PREFERENCE_POLICY as policy} from "../src/reference/workhub/notification-preferences";
import {WORKHUB_TRAVEL_NOTIFICATION_POLICY,WORKHUB_TRAVEL_NOTIFICATION_RECIPIENTS} from "../src/reference/workhub/travel-request/integration";
import {D1TransactionalNotificationStore,TransactionalNotificationService,type TransactionalNotificationRecord} from "../src/worker/transactional-notification";
import {projectNotificationDeliveryDecisions,notificationChannelEligibility,type NotificationDeliveryProjection} from "../src/worker/notification-delivery-decision";
import type {NotificationDeliveryDecision} from "../src/shared/notification-preferences";

const aoi="workhub-demo-aoi",ren="workhub-demo-ren",admin="workhub-demo-kai";
const fixture=async()=>{
 const sqlite=new DatabaseSync(":memory:");
 for(const name of ["0002_auth_foundation","0003_authorization_foundation","0007_session_idle_timeout","0008_user_lifecycle","0015_operation_modes","0025_transactional_notifications","0041_notification_preferences"])sqlite.exec(readFileSync("migrations/"+name+".sql","utf8"));
 const stamp=new Date().toISOString();
 for(const id of [aoi,ren,admin])sqlite.prepare("INSERT INTO users(id,created_at,updated_at) VALUES(?,?,?)").run(id,stamp,stamp);
 sqlite.prepare("INSERT INTO resource_scopes(id,name,created_at,updated_at) VALUES(?,?,?,?)").run("workhub-company","fixture",stamp,stamp);
 for(const [id,role] of [[aoi,"employee"],[ren,"manager"],[admin,"system_admin"]])sqlite.prepare("INSERT INTO scope_memberships(scope_id,user_id,role,created_at,updated_at) VALUES(?,?,?,?,?)").run("workhub-company",id,role,stamp,stamp);
 for(const e of ["local","test"])sqlite.prepare("INSERT INTO operation_modes VALUES(?,?,?,?,?,?)").run(e,"normal",1,stamp,"fixture","fixture");
 type Bound={execute:()=>{success:boolean;results:unknown[];meta:{changes:number}}};
 let preferenceReads=0;
 const DB={prepare(sql:string){
  if(sql.includes("FROM notification_preferences"))preferenceReads++;
  const stmt=sqlite.prepare(sql);return {bind(...args:SQLInputValue[]){
   const execute=()=>/^SELECT\b/i.test(sql)?{success:true,results:stmt.all(...args),meta:{changes:0}}:{success:true,results:[],meta:{changes:Number(stmt.run(...args).changes)}};
   return {execute,first:async()=>stmt.get(...args)??null,all:async()=>execute(),run:async()=>execute()};
  }};},async batch(stmts:Bound[]){sqlite.exec("BEGIN");try{const r=stmts.map(s=>s.execute());sqlite.exec("COMMIT");return r;}catch(e){sqlite.exec("ROLLBACK");throw e;}}} as unknown as D1Database;
 const tokens=new Map<string,string>();for(const id of [aoi,ren,admin])tokens.set(id,(await issueApplicationSession(DB,id)).token);
 const call=async(user:string|null=aoi,body?:unknown,opts:{environment?:string;csrf?:boolean;method?:string;query?:string;token?:string;path?:string}={})=>{
   const headers:Record<string,string>={};const token=opts.token??(user?tokens.get(user):undefined);
   if(token){headers.cookie="app_session="+token;if(opts.csrf!==false)headers["x-csrf-token"]=await deriveCsrfToken(token);}
   if(body!==undefined)headers["content-type"]="application/json";
   const request=new Request("https://example.test"+(opts.path??"/api/me/notification-preferences")+(opts.query??""),{method:opts.method??(body===undefined?"GET":"PATCH"),headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
   const env={DB,RUNTIME_ENVIRONMENT:opts.environment??"local"};
   const response=opts.path?.startsWith("/api/workhub/")?await handleWorkhubBusinessApi(request,env):await handleMyNotificationPreferencesApi(request,env,"fixture-request");
   assert.ok(response);assert.equal(response.headers.get("cache-control"),"no-store");return response;
 };
 const role=(id:string,r:string)=>sqlite.prepare("UPDATE scope_memberships SET role=? WHERE user_id=?").run(r,id);
 return {sqlite,DB,call,role,tokens,reads:()=>preferenceReads};
};

const patch=(expectedVersion:number,email:boolean)=>({expectedVersion,patch:{channels:{email}}});
type PublicPrefs={version:number;values:{channels:Record<string,boolean|null>;categoryPreferences:Record<string,Record<string,boolean|null>>};decisions:NotificationDeliveryDecision[]};
const read=async(response:Response)=>await response.json() as PublicPrefs;
test("#293 API active session, current membership, CSRF and operation mode",async()=>{const f=await fixture();try{
 assert.equal((await f.call(null)).status,401);
 assert.equal((await f.call(aoi,undefined,{token:"invalid-token"})).status,401);
 assert.equal((await f.call(aoi,patch(0,false),{csrf:false})).status,403);
 f.sqlite.exec("UPDATE operation_modes SET mode='read-only' WHERE environment='local'");
 assert.equal((await f.call()).status,200);assert.equal((await f.call(aoi,patch(0,false))).status,503);
 f.sqlite.exec("UPDATE operation_modes SET mode='maintenance' WHERE environment='local'");assert.equal((await f.call()).status,503);
 f.sqlite.exec("DELETE FROM operation_modes WHERE environment='local'");assert.equal((await f.call()).status,503);
 f.sqlite.exec("DELETE FROM scope_memberships WHERE user_id='workhub-demo-aoi'");
 assert.equal((await f.call(aoi,undefined,{environment:"test"})).status,403);
 assert.equal((await f.call(aoi,undefined,{environment:"bad"})).status,503);
 assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_preferences").get()?.n,0);
}finally{f.sqlite.close();}});
test("#293 API own defaults, save, stale CAS, independent owner/environment, mandatory projection",async()=>{const f=await fixture();try{
 const initial=await read(await f.call());assert.equal(initial.version,0);assert.deepEqual(initial.values.channels,{});
 const r=await f.call(aoi,patch(0,false));assert.equal(r.status,200);const v=await read(r);assert.equal(v.version,1);assert.equal(v.values.channels.email,false);
 assert.equal(v.decisions.find(x=>x.category==="security"&&x.channel==="email")?.mode,"immediate");
 assert.equal(v.decisions.find(x=>x.category==="workflow"&&x.channel==="email")?.mode,"disabled");
 assert.equal((await f.call(aoi,patch(0,true))).status,409);
 assert.equal((await read(await f.call(ren))).version,0);assert.equal((await read(await f.call(admin))).version,0);
 assert.equal((await read(await f.call(aoi,undefined,{environment:"test"}))).version,0);
 assert.equal((await f.call(aoi,patch(0,true),{environment:"test"})).status,200);
 assert.equal((await read(await f.call())).values.channels.email,false);
 assert.doesNotMatch(JSON.stringify(await read(await f.call())),/userId|workhub-demo-aoi|environment|channels_json/);
}finally{f.sqlite.close();}});
test("#293 API rejects injected scope, unknown fields, mandatory off, unsupported timing and malformed persistence",async()=>{const f=await fixture();try{
 for(const p of [{...patch(0,true),userId:ren},{...patch(0,true),environment:"test"},{...patch(0,true),policy:{}},patch(-1,true)])assert.equal((await f.call(aoi,p)).status,400);
 for(const p of [{categoryPreferences:{security:{email:false}}},{channels:{sms:true}},{categoryPreferences:{unknown:{email:true}}},{quietHours:{}},{channels:{email:"false"}}])assert.equal((await f.call(aoi,{expectedVersion:0,patch:p})).status,422);
 assert.equal((await f.call(aoi,undefined,{query:"?userId="+ren})).status,400);
 assert.equal((await f.call(aoi,undefined,{method:"DELETE"})).status,405);
 assert.equal((await f.call(aoi,patch(0,true))).status,200);
 f.sqlite.exec("UPDATE notification_preferences SET channels_json='{\"email\":\"false\"}'");
 for(const r of [await f.call(),await f.call(aoi,patch(1,false))]){assert.equal(r.status,503);assert.doesNotMatch(await r.text(),/channels_json|email.*false|SQLITE/);}
 assert.equal(f.sqlite.prepare("SELECT version FROM notification_preferences").get()?.version,1);
}finally{f.sqlite.close();}});
const generate=async(f:Awaited<ReturnType<typeof fixture>>)=>{
 const store=new D1TransactionalNotificationStore(f.DB);
 const service=new TransactionalNotificationService({environment:"local",store,policy:WORKHUB_TRAVEL_NOTIFICATION_POLICY,recipients:WORKHUB_TRAVEL_NOTIFICATION_RECIPIENTS});
 const records=await service.project({sourceType:"workflow",sourceId:"return-1",eventType:"workflow.return",actorPrincipal:ren,resourceType:"travel_request",resourceId:"fixture-travel",occurredAt:new Date().toISOString(),attributes:{requesterId:aoi}});
 assert.equal(records.length,1);assert.equal(records[0].category,"workflow");assert.equal(records[0].recipientPrincipal,aoi);
 const security:TransactionalNotificationRecord={...records[0],id:"fixture-security",category:"security",notificationType:"security.critical",sourceId:"security-1",dedupeKey:"security-1:"+aoi,severity:"critical"};
 assert.equal(await store.create(security),"created");
 return {store,records:[records[0],security]};
};
test("#293 real notification domain list stays authoritative; current decisions read once; email eligibility is not delivery",async()=>{const f=await fixture();try{
 const {store,records}=await generate(f);
 const saved=await f.call(aoi,{expectedVersion:0,patch:{channels:{email:false,in_app:false},categoryPreferences:{workflow:{in_app:true}}}});assert.equal(saved.status,200);
 const before=f.reads(),response=await f.call(aoi,undefined,{path:"/api/workhub/notifications"});assert.equal(response.status,200);
 const result=await response.json() as {items:TransactionalNotificationRecord[];deliveryPreference:NotificationDeliveryProjection};
 assert.equal(f.reads()-before,1);assert.equal(result.items.length,2);
 assert.equal(notificationChannelEligibility(result.deliveryPreference,"workflow","email"),"disabled");
 assert.equal(notificationChannelEligibility(result.deliveryPreference,"workflow","in_app"),"eligible");
 assert.equal(notificationChannelEligibility(result.deliveryPreference,"security","email"),"eligible");
 assert.equal(notificationChannelEligibility(result.deliveryPreference,"security","in_app"),"eligible");
 assert.equal(await store.countUnread("local",aoi),2);assert.equal((await store.get(records[0].id,"local"))?.version,1);
 assert.deepEqual((await (await f.call(ren,undefined,{path:"/api/workhub/notifications"})).json() as {items:unknown[]}).items,[]);
 // A transport consumer sees eligibility only, not a delivery result or recipient address.
 const eligible=records.filter(r=>notificationChannelEligibility(result.deliveryPreference,r.category,"email")==="eligible").map(r=>r.id);
 assert.deepEqual(eligible,["fixture-security"]);assert.equal((await read(await f.call())).version,1);
}finally{f.sqlite.close();}});
test("#293 unknown/foreign notification source and dependency failure remain unresolved; domain items retained",async()=>{const f=await fixture();try{
 const {records}=await generate(f),scope={userId:aoi,environment:"local" as const};
 const store=new D1NotificationPreferencesStore(f.DB,policy);
 const before=f.reads();
 for(const r of [{...records[0],recipientPrincipal:ren},{...records[0],environment:"test"},{...records[0],category:"unknown"}]){
  const p=await projectNotificationDeliveryDecisions({scope,policy,store,records:[r]});assert.equal(p.status,"unavailable");assert.equal(notificationChannelEligibility(p,"workflow","email"),"unresolved");
 }
 assert.equal(f.reads(),before);
 assert.equal((await projectNotificationDeliveryDecisions({scope,policy,store,records:Array(51).fill(records[0])})).status,"unavailable");
 f.sqlite.exec("DROP TABLE notification_preferences");
 const response=await f.call(aoi,undefined,{path:"/api/workhub/notifications"});assert.equal(response.status,200);
 const result=await response.json() as {items:unknown[];deliveryPreference:NotificationDeliveryProjection};
 assert.equal(result.items.length,2);assert.deepEqual(result.deliveryPreference,{status:"unavailable"});
 assert.equal(notificationChannelEligibility(result.deliveryPreference,"security","email"),"unresolved");
 assert.equal((await f.call()).status,503);
}finally{f.sqlite.close();}});
test("#293 current policy change overrides stale mandatory-off record; no provider or history mutation",async()=>{const f=await fixture();try{
 const {records,store:domain}=await generate(f);
 assert.equal((await f.call(aoi,patch(0,false))).status,200);
 f.sqlite.exec("UPDATE notification_preferences SET categories_json='{\"security\":{\"email\":false,\"in_app\":false}}'");
 const store=new D1NotificationPreferencesStore(f.DB,policy),scope={userId:aoi,environment:"local" as const};
 const p=await projectNotificationDeliveryDecisions({scope,policy,store,records});
 assert.equal(notificationChannelEligibility(p,"security","email"),"eligible");
 assert.equal(notificationChannelEligibility(p,"security","in_app"),"eligible");
 assert.equal((await store.get(scope))?.version,1);assert.equal(await domain.countUnread("local",aoi),2);
 f.sqlite.exec("DELETE FROM scope_memberships WHERE user_id='workhub-demo-aoi'");
 const before=f.reads();const response=await f.call(aoi,undefined,{path:"/api/workhub/notifications"});
 assert.equal(response.status,200);assert.deepEqual((await response.json() as {deliveryPreference:unknown}).deliveryPreference,{status:"unavailable"});assert.equal(f.reads(),before);
}finally{f.sqlite.close();}});
