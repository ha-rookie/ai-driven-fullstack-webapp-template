import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync,type SQLInputValue} from "node:sqlite";
import test from "node:test";
import {D1NotificationPreferencesStore} from "../src/worker/d1-notification-preferences-store";
import {NotificationPreferenceConflictError,type NotificationPreferencePolicy,type NotificationPreferenceScope,type NotificationPreferencePatch} from "../src/shared/notification-preferences";
const policy:NotificationPreferencePolicy={categories:[
 {key:"workflow",labelKey:"notice.workflow",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:true,quietHoursAllowed:true},
 {key:"security",labelKey:"notice.security",allowedChannels:["in_app","email"],mandatoryChannels:["in_app","email"],defaultChannels:[],digestAllowed:false,quietHoursAllowed:false}
]};
const scope:NotificationPreferenceScope={userId:"a",environment:"test"};
const patch=(value:boolean):NotificationPreferencePatch=>({channels:{email:value}});
function setup(){
 const sqlite=new DatabaseSync(":memory:");
 sqlite.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY);INSERT INTO users VALUES('a'),('b');");
 sqlite.exec(readFileSync("migrations/0041_notification_preferences.sql","utf8"));
 let failResult=false,reads=0,writes=0;
 const db={prepare(sql:string){
   const stmt=sqlite.prepare(sql);
   return {bind(...args:SQLInputValue[]){
     return {first:async()=>{reads++;return stmt.get(...args)??null;},
       run:async()=>{writes++;if(failResult)return {success:false,meta:{changes:0}};return {success:true,meta:{changes:Number(stmt.run(...args).changes)}};}};
   }};
 }} as unknown as D1Database;
 let now="2026-12-05T12:30:00.000Z";
 const make=()=>new D1NotificationPreferencesStore(db,policy,()=>now);
 return {sqlite,make,setNow:(v:string)=>{now=v;},fail:()=>{failResult=true;},counts:()=>({reads,writes})};
}
const update=(store:D1NotificationPreferencesStore,expectedVersion:number,p:NotificationPreferencePatch,s=scope)=>store.update({...s,expectedVersion,patch:p},policy);
test("#293 D1 competing create and update have exactly one winner and return the committed version",async()=>{const f=setup();try{
 const a=f.make(),b=f.make();assert.equal(await a.get(scope),null);
 const create=await Promise.allSettled([update(a,0,patch(true)),update(b,0,patch(false))]);
 assert.equal(create.filter(r=>r.status==="fulfilled").length,1);assert.ok(create.some(r=>r.status==="rejected"&&r.reason instanceof NotificationPreferenceConflictError));
 const current=await a.get(scope);assert.equal(current?.version,1);
 const next=await Promise.allSettled([update(a,1,patch(true)),update(b,1,patch(false))]);
 assert.equal(next.filter(r=>r.status==="fulfilled").length,1);const winner=next.find(r=>r.status==="fulfilled");assert.ok(winner?.status==="fulfilled");assert.equal(winner.value.version,2);assert.deepEqual(await a.get(scope),winner.value);
 await assert.rejects(update(a,1,patch(true)),NotificationPreferenceConflictError);
}finally{f.sqlite.close();}});
test("#293 D1 owner/environment isolation, null inheritance, sibling preservation and cascade",async()=>{const f=setup();try{
 const a=f.make(),foreign={...scope,userId:"b"},prod={...scope,environment:"production" as const};
 await update(a,0,{channels:{email:true},categoryPreferences:{workflow:{email:false},security:{email:true}}});assert.equal(await a.get(foreign),null);assert.equal(await a.get(prod),null);
 await update(a,0,patch(false),foreign);await update(a,0,patch(false),prod);
 const saved=await update(a,1,{categoryPreferences:{workflow:{email:null}}});assert.equal(saved.categoryPreferences.workflow.email,null);assert.equal(saved.categoryPreferences.security.email,true);assert.equal(saved.channels.email,true);
 assert.equal((await a.get(foreign))?.channels.email,false);assert.equal((await a.get(prod))?.channels.email,false);
 f.sqlite.exec("DELETE FROM users WHERE id='a'");assert.equal(await a.get(scope),null);assert.equal(await a.get(prod),null);assert.equal((await a.get(foreign))?.version,1);
}finally{f.sqlite.close();}});
test("#293 D1 malformed input and corrupt persisted state fail closed without writes",async()=>{const f=setup();try{
 const a=f.make();const before=f.counts();await assert.rejects(update(a,0,{categoryPreferences:{security:{email:false}}}));assert.deepEqual(f.counts(),before);
 await assert.rejects(update(a,0,patch(true),{...scope,userId:"missing"}));await update(a,0,patch(true));
 f.sqlite.exec("UPDATE notification_preferences SET channels_json='{\"email\":\"false\"}'");await assert.rejects(a.get(scope));await assert.rejects(update(a,1,patch(false)));
 assert.equal(f.sqlite.prepare("SELECT version FROM notification_preferences").get()?.version,1);
}finally{f.sqlite.close();}});
test("#293 D1 abort, unsuccessful result and clock regression preserve whole previous row",async()=>{const f=setup();try{
 const a=f.make(),prior=await update(a,0,patch(true));f.sqlite.exec("CREATE TRIGGER fail_pref BEFORE UPDATE ON notification_preferences BEGIN SELECT RAISE(ABORT,'fixture'); END");
 await assert.rejects(update(a,1,patch(false)));assert.deepEqual(await a.get(scope),prior);f.sqlite.exec("DROP TRIGGER fail_pref");
 f.setNow("2026-12-04T12:30:00.000Z");await assert.rejects(update(a,1,patch(false)));assert.deepEqual(await a.get(scope),prior);
 f.setNow(prior.updatedAt);f.fail();await assert.rejects(update(a,1,patch(false)));assert.deepEqual(await a.get(scope),prior);
}finally{f.sqlite.close();}});
test("#293 D1 captures mutable caller patch before await; one read and one write; rejects overflow and policy mismatch",async()=>{const f=setup();try{
 const a=f.make(),p={channels:{email:true}},before=f.counts();
 const pending=update(a,0,p);p.channels.email=false;
 const r=await pending;assert.equal(r.channels.email,true);assert.deepEqual(f.counts(),{reads:before.reads+1,writes:before.writes+1});
 await assert.rejects(update(a,Number.MAX_SAFE_INTEGER,patch(false)),NotificationPreferenceConflictError);
 await assert.rejects(a.update({...scope,expectedVersion:1,patch:patch(false)},{categories:[policy.categories[0]]}),/policy mismatch/);
 assert.deepEqual(await a.get(scope),r);
}finally{f.sqlite.close();}});
