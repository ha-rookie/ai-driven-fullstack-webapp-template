/** Actual isolated local workerd D1; no persistence, remote bindings, or dispatch. */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {getPlatformProxy} from "wrangler";
const scratch=mkdtempSync(join(tmpdir(),"notification-preferences-d1-"));let proxy;
try{
 execFileSync(process.execPath,[resolve("node_modules/typescript/bin/tsc"),"src/worker/d1-notification-preferences-store.ts","--outDir",scratch,"--rootDir","src","--target","ES2023","--module","CommonJS","--moduleResolution","Node","--types","node,@cloudflare/workers-types","--strict","--skipLibCheck"],{stdio:"inherit"});
 writeFileSync(join(scratch,"package.json"),'{"type":"commonjs"}');
 const {D1NotificationPreferencesStore}=createRequire(import.meta.url)(join(scratch,"worker/d1-notification-preferences-store.js"));
 proxy=await getPlatformProxy({configPath:resolve("wrangler.jsonc"),persist:false,remoteBindings:false});const db=proxy.env.DB;assert.ok(db&&typeof db.batch==="function");
 for(const name of ["0002_auth_foundation","0041_notification_preferences"]){for(const stmt of readFileSync(resolve("migrations",name+".sql"),"utf8").split(";").map(s=>s.trim()).filter(Boolean))await db.prepare(stmt).run();}
 for(const id of ["a","b"])await db.prepare("INSERT INTO users(id,created_at,updated_at) VALUES(?,?,?)").bind(id,"fixture","fixture").run();
 const scope={userId:"a",environment:"test"},foreign={userId:"b",environment:"test"},prod={userId:"a",environment:"production"};
 const policy={categories:[{key:"workflow",labelKey:"notice.workflow",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:true,quietHoursAllowed:true},{key:"security",labelKey:"notice.security",allowedChannels:["in_app","email"],mandatoryChannels:["in_app","email"],defaultChannels:[],digestAllowed:false,quietHoursAllowed:false}]};
 const make=()=>new D1NotificationPreferencesStore(db,policy,()=>"2026-12-05T12:30:00.000Z");const a=make(),b=make();
 const save=(store,v,email,s=scope)=>store.update({...s,expectedVersion:v,patch:{channels:{email}}},policy);
 const assertRace=async(v)=>{const result=await Promise.allSettled([save(a,v,true),save(b,v,false)]);assert.equal(result.filter(r=>r.status==="fulfilled").length,1);const winner=result.find(r=>r.status==="fulfilled");assert.equal(winner.value.version,v+1);assert.equal(result.find(r=>r.status==="rejected").reason.name,"NotificationPreferenceConflictError");assert.deepEqual(await a.get(scope),winner.value);return winner.value;};
 await assertRace(0);const prior=await assertRace(1);assert.equal(await a.get(foreign),null);assert.equal(await a.get(prod),null);await save(a,0,false,foreign);await save(a,0,true,prod);
 await assert.rejects(a.update({...scope,expectedVersion:2,patch:{categoryPreferences:{security:{email:false}}}},policy));
 await db.prepare("CREATE TRIGGER fail_notification_pref BEFORE UPDATE ON notification_preferences BEGIN SELECT RAISE(ABORT,'fixture rollback'); END").run();await assert.rejects(save(a,2,!prior.channels.email));assert.deepEqual(await a.get(scope),prior);await db.prepare("DROP TRIGGER fail_notification_pref").run();
 await db.prepare("UPDATE notification_preferences SET categories_json=? WHERE environment=? AND user_id=?").bind('{"workflow":{"email":"false"}}',scope.environment,scope.userId).run();await assert.rejects(a.get(scope));await assert.rejects(save(a,2,false));
 assert.equal((await db.prepare("SELECT version FROM notification_preferences WHERE environment=? AND user_id=?").bind(scope.environment,scope.userId).first()).version,2);
 await assert.rejects(save(a,0,true,{...scope,userId:"missing"}));await db.prepare("DELETE FROM users WHERE id=?").bind("a").run();assert.equal(await a.get(scope),null);assert.equal(await a.get(prod),null);assert.equal((await a.get(foreign)).version,1);
 console.log("[notification-preferences-local-d1] competing insert/update CAS, owner/env isolation, invalid row, FK and atomic rollback PASS (actual isolated local binding)");
}finally{if(proxy)await proxy.dispose();rmSync(scratch,{recursive:true,force:true});}
