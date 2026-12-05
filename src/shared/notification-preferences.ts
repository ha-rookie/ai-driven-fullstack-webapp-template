import {isRuntimeEnvironment,type RuntimeEnvironment} from "./runtime/environment";

export const NOTIFICATION_CHANNELS=["in_app","email"] as const;
export type NotificationChannel=(typeof NOTIFICATION_CHANNELS)[number];
export type NotificationChannelChoices=Readonly<Partial<Record<NotificationChannel,boolean|null>>>;
export interface NotificationCategoryPolicy {
 readonly key:string;
 readonly labelKey:string;
 readonly allowedChannels:readonly NotificationChannel[];
 readonly mandatoryChannels:readonly NotificationChannel[];
 readonly defaultChannels:readonly NotificationChannel[];
 readonly digestAllowed:boolean;
 readonly quietHoursAllowed:boolean;
}
export interface NotificationPreferencePolicy {readonly categories:readonly NotificationCategoryPolicy[]}
export interface NotificationPreferenceScope {readonly userId:string;readonly environment:RuntimeEnvironment}
export interface NotificationPreferenceValues {
 readonly channels:NotificationChannelChoices;
 readonly categoryPreferences:Readonly<Record<string,NotificationChannelChoices>>;
}
export interface NotificationPreferenceRecord extends NotificationPreferenceScope,NotificationPreferenceValues {
 readonly schemaVersion:1;readonly version:number;readonly updatedAt:string;
}
export interface NotificationPreferenceUpdate extends NotificationPreferenceScope {
 readonly expectedVersion:number;readonly patch:NotificationPreferencePatch;
}
export interface NotificationPreferencePatch {
 readonly channels?:NotificationChannelChoices;
 readonly categoryPreferences?:Readonly<Record<string,NotificationChannelChoices|null>>;
}
export interface NotificationPreferencesStore {
 get(scope:NotificationPreferenceScope):Promise<NotificationPreferenceRecord|null>;
 update(input:NotificationPreferenceUpdate,policy:NotificationPreferencePolicy):Promise<NotificationPreferenceRecord>;
}
export type NotificationDecisionSource="policy_forbidden"|"mandatory"|"category"|"global"|"project_default";
export interface NotificationDeliveryDecision {
 readonly category:string;readonly channel:NotificationChannel;readonly mode:"immediate"|"disabled";readonly source:NotificationDecisionSource;
}
export class NotificationPreferenceValidationError extends Error {
 constructor(readonly field:string){super("Invalid notification preference: "+field);this.name="NotificationPreferenceValidationError";}
}
export class NotificationPreferenceConflictError extends Error {
 constructor(){super("Notification preference version conflict");this.name="NotificationPreferenceConflictError";}
}
const fail=(field:string):never=>{throw new NotificationPreferenceValidationError(field);};
const reserved=new Set(["__proto__","prototype","constructor"]);
const identifier=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(v)&&!reserved.has(v);
const obj=(value:unknown,field:string):Record<string,unknown>=>{
 if(!value||typeof value!=="object"||Array.isArray(value))return fail(field);
 const proto=Object.getPrototypeOf(value);
 if(proto!==Object.prototype&&proto!==null)return fail(field);
 // JSON-like own enumerable data properties only; reject symbols/accessors.
 for(const k of Reflect.ownKeys(value)){
  const descriptor=Object.getOwnPropertyDescriptor(value,k);
  if(typeof k!=="string"||reserved.has(k)||!descriptor?.enumerable||!("value" in descriptor))return fail(field);
 }
 return value as Record<string,unknown>;
};
const shape=(value:unknown,required:readonly string[],optional:readonly string[],field:string)=>{
 const o=obj(value,field);
 if(required.some(k=>!Object.hasOwn(o,k))||Object.keys(o).some(k=>!required.includes(k)&&!optional.includes(k)))return fail(field);
 return o;
};
const channels=(value:unknown,field:string):readonly NotificationChannel[]=>{
 if(!Array.isArray(value)||value.length>NOTIFICATION_CHANNELS.length)return fail(field);
 const copy=Array.from(value);
 if(copy.some(v=>!NOTIFICATION_CHANNELS.includes(v))||new Set(copy).size!==copy.length)return fail(field);
 return Object.freeze(copy as NotificationChannel[]);
};
export function validateNotificationPreferencePolicy(value:unknown):NotificationPreferencePolicy {
 const o=shape(value,["categories"],[],"policy");
 if(!Array.isArray(o.categories)||o.categories.length===0||o.categories.length>32)return fail("categories");
 const seen=new Set<string>();
 const categories=Array.from(o.categories,c=>{
  const v=shape(c,["key","labelKey","allowedChannels","mandatoryChannels","defaultChannels","digestAllowed","quietHoursAllowed"],[],"category");
  if(!identifier(v.key)||!identifier(v.labelKey)||seen.has(v.key)||typeof v.digestAllowed!=="boolean"||typeof v.quietHoursAllowed!=="boolean")return fail("category");
  seen.add(v.key);
  const allowedChannels=channels(v.allowedChannels,"allowedChannels"),mandatoryChannels=channels(v.mandatoryChannels,"mandatoryChannels"),defaultChannels=channels(v.defaultChannels,"defaultChannels");
  if(!allowedChannels.length||[...mandatoryChannels,...defaultChannels].some(ch=>!allowedChannels.includes(ch)))return fail("categoryChannels");
  return Object.freeze({key:v.key,labelKey:v.labelKey,allowedChannels,mandatoryChannels,defaultChannels,digestAllowed:v.digestAllowed,quietHoursAllowed:v.quietHoursAllowed});
 });
 return Object.freeze({categories:Object.freeze(categories)});
}
export function validateNotificationPreferenceScope(value:unknown):NotificationPreferenceScope {
 const v=shape(value,["userId","environment"],[],"scope");
 if(!identifier(v.userId)||!isRuntimeEnvironment(v.environment))return fail("scope");
 return Object.freeze({userId:v.userId,environment:v.environment});
}
const version=(v:unknown,allowZero:boolean):number=>{
 if(typeof v!=="number"||!Number.isSafeInteger(v)||v<(allowZero?0:1)||v>Number.MAX_SAFE_INTEGER)return fail("version");
 return v;
};
const choices=(value:unknown,field:string):NotificationChannelChoices=>{
 const o=shape(value,[],NOTIFICATION_CHANNELS,field);
 const result:Partial<Record<NotificationChannel,boolean|null>>={};
 for(const ch of NOTIFICATION_CHANNELS)if(Object.hasOwn(o,ch)){
  const v=o[ch];if(v!==null&&typeof v!=="boolean")return fail(field);
  result[ch]=v;
 }
 return Object.freeze(result);
};
const categoryMap=(value:unknown,policy:NotificationPreferencePolicy,patch:boolean)=>{
 const o=obj(value,"categoryPreferences"), keys=Object.keys(o);
 if(keys.length>policy.categories.length)return fail("categoryPreferences");
 const out:Record<string,NotificationChannelChoices|null>=Object.create(null);
 for(const k of keys){
  const category=policy.categories.find(c=>c.key===k);if(!category)return fail("categoryPreferences");
  if(o[k]===null&&patch){out[k]=null;continue;}
  const v=choices(o[k],"categoryChoices");
  if(patch){
   for(const ch of NOTIFICATION_CHANNELS){
    if(v[ch]===false&&category.mandatoryChannels.includes(ch))return fail("mandatoryChannel");
    if(v[ch]===true&&!category.allowedChannels.includes(ch))return fail("forbiddenChannel");
   }
   if(Object.keys(v).length===0)return fail("emptyCategoryPatch");
  }
  out[k]=v;
 }
 return Object.freeze(out);
};
function values(value:unknown,policy:NotificationPreferencePolicy):NotificationPreferenceValues {
 const v=shape(value,["channels","categoryPreferences"],[],"values");
 const categoryPreferences=categoryMap(v.categoryPreferences,policy,false) as Readonly<Record<string,NotificationChannelChoices>>;
 return Object.freeze({channels:choices(v.channels,"channels"),categoryPreferences});
}
export function validateNotificationPreferencePatch(value:unknown,inputPolicy:NotificationPreferencePolicy):NotificationPreferencePatch {
 const policy=validateNotificationPreferencePolicy(inputPolicy);
 const v=shape(value,[],["channels","categoryPreferences"],"patch");
 if(!Object.keys(v).length)return fail("emptyPatch");
 const result:{channels?:NotificationChannelChoices;categoryPreferences?:Readonly<Record<string,NotificationChannelChoices|null>>}={};
 if(Object.hasOwn(v,"channels")){
  result.channels=choices(v.channels,"channels");
  if(!Object.keys(result.channels).length)return fail("emptyChannelPatch");
 }
 if(Object.hasOwn(v,"categoryPreferences")){
  result.categoryPreferences=categoryMap(v.categoryPreferences,policy,true);
  if(!Object.keys(result.categoryPreferences).length)return fail("emptyCategoryPatch");
 }
 return Object.freeze(result);
}
const timestamp=(value:unknown):string=>{
 if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value))return fail("updatedAt");
 const n=Date.parse(value);if(!Number.isFinite(n)||new Date(n).toISOString()!==value)return fail("updatedAt");
 return value;
};
export function validateNotificationPreferenceRecord(value:unknown,inputScope:NotificationPreferenceScope,inputPolicy:NotificationPreferencePolicy):NotificationPreferenceRecord {
 const scope=validateNotificationPreferenceScope(inputScope),policy=validateNotificationPreferencePolicy(inputPolicy);
 const v=shape(value,["userId","environment","schemaVersion","version","updatedAt","channels","categoryPreferences"],[],"record");
 if(v.userId!==scope.userId||v.environment!==scope.environment||v.schemaVersion!==1)return fail("recordScope");
 return Object.freeze({...scope,schemaVersion:1,version:version(v.version,false),updatedAt:timestamp(v.updatedAt),
   ...values({channels:v.channels,categoryPreferences:v.categoryPreferences},policy)});
}
/** Pure plan; actual storage must atomically compare expectedVersion at write time. */
export function planNotificationPreferenceUpdate(input:unknown,current:unknown,inputPolicy:NotificationPreferencePolicy,now:string):NotificationPreferenceRecord {
 const policy=validateNotificationPreferencePolicy(inputPolicy);
 const v=shape(input,["userId","environment","expectedVersion","patch"],[],"update");
 const scope=validateNotificationPreferenceScope({userId:v.userId,environment:v.environment});
 const expected=version(v.expectedVersion,true);
 const patch=validateNotificationPreferencePatch(v.patch,policy);
 const prior=current===null?null:validateNotificationPreferenceRecord(current,scope,policy);
 if(expected!==(prior?.version??0)||expected===Number.MAX_SAFE_INTEGER)throw new NotificationPreferenceConflictError();
 const global={...prior?.channels,...patch.channels};
 const categoryPreferences:Record<string,NotificationChannelChoices>=Object.assign(Object.create(null),prior?.categoryPreferences);
 for(const [k,p] of Object.entries(patch.categoryPreferences??{})){
  if(p===null)delete categoryPreferences[k];
  else categoryPreferences[k]=Object.freeze({...categoryPreferences[k],...p});
 }
 const updatedAt=timestamp(now);
 if(prior&&updatedAt<prior.updatedAt)return fail("updatedAt");
 return validateNotificationPreferenceRecord({...scope,schemaVersion:1,version:expected+1,updatedAt,channels:global,categoryPreferences},scope,policy);
}
/** Resolve once from a trusted current policy and an owner-scoped snapshot. No IO or delivery. */
export function resolveNotificationDelivery(input:{
 readonly scope:NotificationPreferenceScope;readonly policy:NotificationPreferencePolicy;
 readonly record:NotificationPreferenceRecord|null;readonly categories:readonly string[];
}):readonly NotificationDeliveryDecision[] {
 const scope=validateNotificationPreferenceScope(input.scope),policy=validateNotificationPreferencePolicy(input.policy);
 const record=input.record===null?null:validateNotificationPreferenceRecord(input.record,scope,policy);
 if(!Array.isArray(input.categories)||input.categories.length===0||input.categories.length>policy.categories.length)return fail("requestedCategories");
 const requested=Array.from(input.categories);
 if(new Set(requested).size!==requested.length)return fail("requestedCategories");
 const result:NotificationDeliveryDecision[]=[];
 for(const key of requested){
  const c=policy.categories.find(x=>x.key===key);if(!c)return fail("requestedCategory");
  for(const channel of NOTIFICATION_CHANNELS){
   let enabled:boolean,source:NotificationDecisionSource;
   if(!c.allowedChannels.includes(channel)){enabled=false;source="policy_forbidden";}
   else if(c.mandatoryChannels.includes(channel)){enabled=true;source="mandatory";}
   else{
    const category=record?.categoryPreferences[key]?.[channel],global=record?.channels[channel];
    if(typeof category==="boolean"){enabled=category;source="category";}
    else if(typeof global==="boolean"){enabled=global;source="global";}
    else{enabled=c.defaultChannels.includes(channel);source="project_default";}
   }
   result.push(Object.freeze({category:key,channel,mode:enabled?"immediate":"disabled",source}));
  }
 }
 return Object.freeze(result);
}
