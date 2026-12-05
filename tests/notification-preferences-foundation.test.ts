import assert from "node:assert/strict";
import test from "node:test";
import {validateNotificationPreferencePolicy,validateNotificationPreferencePatch,validateNotificationPreferenceRecord,
 planNotificationPreferenceUpdate,resolveNotificationDelivery,NotificationPreferenceValidationError,NotificationPreferenceConflictError,
 type NotificationPreferencePolicy,type NotificationPreferenceRecord,type NotificationPreferenceScope} from "../src/shared/notification-preferences";

const scope:NotificationPreferenceScope={userId:"aoi",environment:"test"};
const now="2026-12-05T12:30:00.000Z";
const policy:NotificationPreferencePolicy={categories:[
 {key:"workflow",labelKey:"notice.workflow",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:true,quietHoursAllowed:true},
 {key:"security",labelKey:"notice.security",allowedChannels:["in_app","email"],mandatoryChannels:["in_app","email"],defaultChannels:[],digestAllowed:false,quietHoursAllowed:false},
 {key:"internal",labelKey:"notice.internal",allowedChannels:["in_app"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:false,quietHoursAllowed:false},
]};
const record=(patch:unknown,current:unknown=null,expectedVersion=0)=>planNotificationPreferenceUpdate({...scope,expectedVersion,patch},current,policy,now);
const resolve=(r:NotificationPreferenceRecord|null,keys=["workflow","security","internal"])=>resolveNotificationDelivery({scope,policy,record:r,categories:keys});
const invalid=(fn:()=>unknown)=>assert.throws(fn,NotificationPreferenceValidationError);
test("#293 provider-neutral registry validates mandatory/allowed/default subsets and uniqueness",()=>{
 const validated=validateNotificationPreferencePolicy(policy);assert.equal(validated.categories.length,3);
 for(const v of [
  {categories:[]},{categories:[policy.categories[0],policy.categories[0]]},
  {categories:[{...policy.categories[2],mandatoryChannels:["email"]}]},
  {categories:[{...policy.categories[2],defaultChannels:["email"]}]},
  {categories:[{...policy.categories[0],allowedChannels:["email","email"]}]},
  {categories:[{...policy.categories[0],key:"__proto__"}]},
  {categories:[{...policy.categories[0],digestAllowed:"yes"}]},
  {categories:[{...policy.categories[0],address:"private@example.invalid"}]},
 ])invalid(()=>validateNotificationPreferencePolicy(v));
});
test("#293 default decisions keep disallowed distinct from optional disabled and mandatory",()=>{
 const d=resolve(null);
 assert.deepEqual(d.map(x=>[x.category,x.channel,x.mode,x.source]),[
  ["workflow","in_app","immediate","project_default"],["workflow","email","disabled","project_default"],
  ["security","in_app","immediate","mandatory"],["security","email","immediate","mandatory"],
  ["internal","in_app","immediate","project_default"],["internal","email","disabled","policy_forbidden"],
 ]);
});
test("#293 category overrides global, null inherits, false differs from unset",()=>{
 const r=record({channels:{in_app:false,email:true},categoryPreferences:{workflow:{in_app:true,email:false}}});
 const d=resolve(r,["workflow"]);
 assert.deepEqual(d.map(x=>[x.mode,x.source]),[["immediate","category"],["disabled","category"]]);
 const next=record({categoryPreferences:{workflow:{email:null}}},r,1);
 assert.deepEqual(resolve(next,["workflow"]).map(x=>[x.mode,x.source]),[["immediate","category"],["immediate","global"]]);
 const reset=record({categoryPreferences:{workflow:null},channels:{in_app:null,email:null}},next,2);
 assert.deepEqual(resolve(reset,["workflow"]).map(x=>x.source),["project_default","project_default"]);
 assert.equal(reset.version,3);
});
test("#293 mandatory current policy wins despite global off and stale stored category off; forbidden channel stays off",()=>{
 const r=record({channels:{in_app:false,email:false}});
 const stale={...r,categoryPreferences:{security:{in_app:false,email:false},internal:{email:true}}};
 assert.deepEqual(resolve(stale,["security"]).map(x=>[x.mode,x.source]),[["immediate","mandatory"],["immediate","mandatory"]]);
 assert.equal(resolve(stale,["internal"])[1].source,"policy_forbidden");
 assert.equal(resolve(stale,["internal"])[1].mode,"disabled");
 invalid(()=>record({categoryPreferences:{security:{email:false}}}));
 invalid(()=>record({categoryPreferences:{internal:{email:true}}}));
});
test("#293 strict patch and record reject scope injection, unknown fields, nonboolean values and future timing",()=>{
 for(const p of [
  {},{channels:{}},{categoryPreferences:{}},{channels:{email:"false"}},{channels:{email:undefined}},
  {channels:{sms:true}},{categoryPreferences:{missing:{email:true}}},{categoryPreferences:{workflow:{}}},
  {userId:"ren",channels:{email:true}},{environment:"production"},{digestPreference:"daily"},
  {quietHours:{enabled:true}},JSON.parse('{"channels":{"__proto__":true}}'),
  {channels:Object.create({email:true})},
 ])invalid(()=>validateNotificationPreferencePatch(p,policy));
 const r=record({channels:{email:true}});
 for(const value of [{...r,version:0},{...r,schemaVersion:2},{...r,updatedAt:"2026-02-30T00:00:00.000Z"},{...r,extra:"x"},
  {...r,categoryPreferences:{retired:{email:true}}},{...r,channels:{email:2}}])invalid(()=>validateNotificationPreferenceRecord(value,scope,policy));
});
test("#293 trusted owner/environment and absent record are distinct from foreign/corrupt state",()=>{
 const r=record({channels:{email:true}});
 for(const foreign of [{...scope,userId:"ren"},{...scope,environment:"production" as const}]){
  invalid(()=>resolveNotificationDelivery({scope:foreign,policy,record:r,categories:["workflow"]}));
  invalid(()=>planNotificationPreferenceUpdate({...foreign,expectedVersion:1,patch:{channels:{email:false}}},r,policy,now));
 }
 invalid(()=>resolveNotificationDelivery({scope:{...scope,environment:"bad" as never},policy,record:null,categories:["workflow"]}));
 assert.equal(resolve(null,["workflow"])[1].mode,"disabled");
});
test("#293 pure optimistic plan rejects stale, missing, overflow, and backward time; no mutation",()=>{
 const r=record({channels:{email:true}});
 assert.throws(()=>record({channels:{email:false}},r,0),NotificationPreferenceConflictError);
 assert.throws(()=>record({channels:{email:false}},null,1),NotificationPreferenceConflictError);
 assert.throws(()=>record({channels:{email:false}},{...r,version:Number.MAX_SAFE_INTEGER},Number.MAX_SAFE_INTEGER),NotificationPreferenceConflictError);
 invalid(()=>planNotificationPreferenceUpdate({...scope,expectedVersion:1,patch:{channels:{email:false}}},r,policy,"2026-12-04T12:30:00.000Z"));
 assert.equal(r.channels.email,true);assert.equal(r.version,1);
});
test("#293 bounded batch resolution fails explicitly for unknown, duplicate or empty category requests",()=>{
 for(const list of [[],["workflow","workflow"],["retired"],Array.from({length:33},()=> "workflow")])invalid(()=>resolve(null,list));
 assert.equal(resolve(null).length,6);
 const malformed={...policy,categories:[{...policy.categories[0],defaultChannels:["sms"]}]} as unknown as NotificationPreferencePolicy;
 invalid(()=>resolveNotificationDelivery({scope,policy:malformed,record:null,categories:["workflow"]}));
});
test("#293 immutable snapshots do not retain caller references; timing flags never schedule delivery",()=>{
 const input={channels:{email:true},categoryPreferences:{workflow:{in_app:false}}};
 const r=record(input);input.channels.email=false;input.categoryPreferences.workflow.in_app=true;
 assert.equal(r.channels.email,true);assert.equal(r.categoryPreferences.workflow.in_app,false);
 const d=resolve(r);assert.ok(Object.isFrozen(r)&&Object.isFrozen(r.channels)&&Object.isFrozen(r.categoryPreferences.workflow)&&Object.isFrozen(d)&&Object.isFrozen(d[0]));
 assert.ok(d.every(x=>x.mode==="immediate"||x.mode==="disabled"));
});
