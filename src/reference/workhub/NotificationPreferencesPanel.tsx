import {useEffect,useMemo,useRef,useState,useSyncExternalStore} from "react";
import {useUserPreferences} from "../../frontend/preferences/context";
import {ApiClientError} from "../../frontend/api";
import {createMutationState,runSafeMutation,type MutationStateController} from "../../frontend/mutation";
import {createWorkhubReferenceLocalization} from "./LocalizationReferencePanel";
import {NOTIFICATION_CHANNELS,resolveNotificationDelivery,validateNotificationPreferencePolicy,validateNotificationPreferenceRecord,validateNotificationPreferencePatch,type NotificationPreferencePolicy,type NotificationPreferenceValues,type NotificationPreferencePatch,type NotificationChannel,type NotificationChannelChoices} from "../../shared/notification-preferences";
import "./notification-preferences.css";

const endpoint="/api/me/notification-preferences";
// Synthetic validation scope only; never persisted or sent to the server.
const validationScope={userId:"ui-validation",environment:"local" as const};
const stamp="2000-01-01T00:00:00.000Z";
type Saved={version:number;updatedAt:string|null;values:NotificationPreferenceValues;policy:NotificationPreferencePolicy};
const decisions=(s:Saved)=>resolveNotificationDelivery({scope:validationScope,policy:s.policy,record:validateNotificationPreferenceRecord({...validationScope,schemaVersion:1,version:Math.max(1,s.version),updatedAt:s.updatedAt??stamp,...s.values},validationScope,s.policy),categories:s.policy.categories.map(c=>c.key)});
function decode(value:unknown):Saved{
 if(!value||typeof value!=="object")throw Error("Invalid response");
 const v=value as {schemaVersion?:unknown;version?:unknown;updatedAt?:unknown;values?:NotificationPreferenceValues;policy?:unknown;decisions?:unknown};
 if(v.schemaVersion!==1||typeof v.version!=="number"||!Number.isSafeInteger(v.version)||v.version<0||!v.values||
   (v.version===0?v.updatedAt!==null:typeof v.updatedAt!=="string"))throw Error("Invalid response");
 const policy=validateNotificationPreferencePolicy(v.policy);
 const record=validateNotificationPreferenceRecord({...validationScope,schemaVersion:1,version:Math.max(1,v.version),updatedAt:v.updatedAt??stamp,channels:v.values.channels,categoryPreferences:v.values.categoryPreferences},validationScope,policy);
 const saved={version:v.version,updatedAt:v.updatedAt as string|null,policy,values:{channels:record.channels,categoryPreferences:record.categoryPreferences}};
 const expected=decisions(saved);
 if(!Array.isArray(v.decisions)||v.decisions.length!==expected.length||expected.some((d,i)=>{const x=v.decisions as typeof expected;return !x[i]||d.category!==x[i].category||d.channel!==x[i].channel||d.mode!==x[i].mode||d.source!==x[i].source;}))throw Error("Invalid decisions");
 return saved;
}
const choice=(v:boolean|null|undefined)=>v==null?"inherit":v?"on":"off";
const parseChoice=(v:string):boolean|null=>v==="on"?true:v==="off"?false:null;
function changedPatch(base:Saved,draft:Saved):NotificationPreferencePatch{
 const channels:Partial<Record<NotificationChannel,boolean|null>>={},categoryPreferences:Record<string,NotificationChannelChoices>=Object.create(null);
 for(const ch of NOTIFICATION_CHANNELS)if(choice(base.values.channels[ch])!==choice(draft.values.channels[ch]))channels[ch]=draft.values.channels[ch]??null;
 for(const c of base.policy.categories){
  const fields:Partial<Record<NotificationChannel,boolean|null>>={};
  for(const ch of c.allowedChannels)if(!c.mandatoryChannels.includes(ch)&&choice(base.values.categoryPreferences[c.key]?.[ch])!==choice(draft.values.categoryPreferences[c.key]?.[ch]))fields[ch]=draft.values.categoryPreferences[c.key]?.[ch]??null;
  if(Object.keys(fields).length)categoryPreferences[c.key]=fields;
 }
 return validateNotificationPreferencePatch({...Object.keys(channels).length?{channels}:{},...Object.keys(categoryPreferences).length?{categoryPreferences}:{}},base.policy);
}
const makeController=(saved:Saved)=>createMutationState(saved,{normalize:s=>JSON.stringify(s.policy.categories.flatMap(c=>c.allowedChannels.filter(ch=>!c.mandatoryChannels.includes(ch)).map(ch=>choice(s.values.categoryPreferences[c.key]?.[ch]))).concat(NOTIFICATION_CHANNELS.map(ch=>choice(s.values.channels[ch])))),expectedVersion:s=>s.version});
async function load(signal:AbortSignal):Promise<Saved>{
 const r=await fetch(endpoint,{credentials:"same-origin",cache:"no-store",signal});
 if(r.status===401)window.dispatchEvent(new Event("workhub:session-check"));
 if(!r.ok)throw Error("Preference unavailable");
 return decode(await r.json());
}
export default function NotificationPreferencesPanel({onClose}:{onClose:()=>void}){
 const prefs=useUserPreferences();
 const l10n=useMemo(()=>createWorkhubReferenceLocalization(prefs.resolved),[prefs.resolved.locale,prefs.resolved.timezone]);const t=l10n.t;
 const label=(key:string)=>t("notification.preference."+key);
 const heading=useRef<HTMLHeadingElement>(null),request=useRef<AbortController|null>(null);
 const [controller,setController]=useState<MutationStateController<Saved>|null>(null),[state,setState]=useState<"loading"|"ready"|"error">("loading"),[reloadKey,setReloadKey]=useState(0);
 const snapshot=useSyncExternalStore(controller?.subscribe??(()=>()=>{}),controller?.getSnapshot??(()=>null),controller?.getSnapshot??(()=>null));
 useEffect(()=>{heading.current?.focus();},[]);
 useEffect(()=>{
  const c=new AbortController();request.current=c;setState("loading");setController(null);
  void load(c.signal).then(saved=>{if(!c.signal.aborted){setController(makeController(saved));setState("ready");}}).catch(()=>{if(!c.signal.aborted)setState("error");});
  return()=>{c.abort();request.current?.abort();};
 },[reloadKey]);
 const phase=snapshot?.phase;
 const locked=state!=="ready"||phase==="submitting"||phase==="conflict"||phase==="failed";
 const edit=(ch:NotificationChannel,value:string,category?:string)=>{
  if(!controller||!snapshot||locked)return;
  const s=snapshot.draft,v=parseChoice(value);
  if(category){const c=s.policy.categories.find(c=>c.key===category);if(!c||!c.allowedChannels.includes(ch)||c.mandatoryChannels.includes(ch))return;}
  const values=category?{...s.values,categoryPreferences:{...s.values.categoryPreferences,[category]:{...s.values.categoryPreferences[category],[ch]:v}}}:{...s.values,channels:{...s.values.channels,[ch]:v}};
  controller.setDraft({...s,values});
 };
 const save=async()=>{
  if(!controller||!snapshot||phase!=="dirty")return;
  const base=snapshot.persisted,c=new AbortController();request.current=c;
  await runSafeMutation(controller,async({draft,expectedVersion})=>{
   const patch=changedPatch(base,draft);
   const csrf=await fetch("/api/auth/csrf",{credentials:"same-origin",cache:"no-store",signal:c.signal});
   if(!csrf.ok)throw Error("CSRF unavailable");
   const token=(await csrf.json() as {csrfToken?:unknown}).csrfToken;if(typeof token!=="string"||!token)throw Error("CSRF unavailable");
   const r=await fetch(endpoint,{method:"PATCH",credentials:"same-origin",cache:"no-store",signal:c.signal,headers:{"content-type":"application/json","x-csrf-token":token},body:JSON.stringify({expectedVersion,patch})});
   if(r.status===409||r.status===401)throw new ApiClientError("http","Preference unavailable",{status:r.status});
   if(!r.ok)throw Error("Preference unavailable");
   const saved=decode(await r.json());if(saved.version!==base.version+1)throw Error("Invalid committed version");return saved;
  },{loadLatest:()=>load(c.signal),onAuthenticationRequired:()=>{if(!c.signal.aborted)window.dispatchEvent(new Event("workhub:session-check"));}});
 };
 const select=(name:string,value:boolean|null|undefined,onChange:(v:string)=>void)=><label className="notification-pref-choice">{name}<select aria-label={name} value={choice(value)} disabled={locked} onChange={e=>onChange(e.target.value)}><option value="inherit">{label("inherit")}</option><option value="on">{label("on")}</option><option value="off">{label("off")}</option></select></label>;
 const display=snapshot?.phase==="conflict"?snapshot.persisted:snapshot?.draft;
 const resolved=display?decisions(display):[];
 return <section id="workhub-notification-preferences" className="workhub-card notification-preferences-panel" lang={prefs.resolved.locale} aria-labelledby="workhub-notification-preferences-title">
  <div className="notification-pref-heading"><h2 ref={heading} tabIndex={-1} id="workhub-notification-preferences-title">{label("title")}</h2><button type="button" className="workhub-secondary-button" disabled={phase==="submitting"} onClick={onClose}>{label("close")}</button></div>
  <p>{label("description")}</p>
  {state==="loading"?<p role="status">{label("loading")}</p>:state==="error"?<div role="alert"><p>{label("unavailable")}</p><button type="button" className="workhub-secondary-button" onClick={()=>setReloadKey(k=>k+1)}>{label("reload")}</button></div>:snapshot&&display&&<>
   <p data-notification-version={snapshot.persisted.version}>{t("notification.preference.version",{version:snapshot.persisted.version})}</p>
   <fieldset><legend>{label("global")}</legend><p>{label("global_help")}</p>
    <div className="notification-pref-row">{NOTIFICATION_CHANNELS.map(ch=><div key={ch}>{select(label("global")+" / "+label(ch),display.values.channels[ch],v=>edit(ch,v))}</div>)}</div>
   </fieldset>
   {display.policy.categories.map(c=><fieldset key={c.key}><legend>{t(c.labelKey)}</legend><div className="notification-pref-row">{NOTIFICATION_CHANNELS.map(ch=>{
    const d=resolved.find(d=>d.category===c.key&&d.channel===ch)!;
    const name=t(c.labelKey)+" / "+label(ch),mandatory=c.mandatoryChannels.includes(ch),forbidden=!c.allowedChannels.includes(ch);
    return <div key={ch} className="notification-pref-channel" data-category={c.key} data-channel={ch} data-effective={d.mode} data-source={d.source}>
     {mandatory||forbidden?<div><span>{name}</span><p><strong>{label(mandatory?"mandatory":"policy_forbidden")}</strong></p></div>:select(name,display.values.categoryPreferences[c.key]?.[ch],v=>edit(ch,v,c.key))}
     <p>{t("notification.preference.effective",{state:label(d.mode==="immediate"?"on":"off"),source:label(d.source==="global"?"global_source":d.source)})}</p>
    </div>;
   })}</div></fieldset>)}
   <p>{label("timing")}</p>
   {phase==="conflict"?<div role="alert"><p>{label("conflict")}</p><button type="button" className="workhub-secondary-button" onClick={()=>controller?.acceptLatest(snapshot.persisted)}>{label("accept")}</button></div>:phase==="failed"?<div role="alert"><p>{label("failed")}</p><button type="button" className="workhub-secondary-button" onClick={()=>setReloadKey(k=>k+1)}>{label("reload")}</button></div>:<>
    <button type="button" className="workhub-primary-button" disabled={phase!=="dirty"} onClick={()=>void save()}>{label("save")}</button>
    <p role="status" aria-live="polite">{phase==="dirty"?label("dirty"):phase==="submitting"?label("saving"):phase==="success"?label("saved"):""}</p>
   </>}
  </>}
 </section>;
}
