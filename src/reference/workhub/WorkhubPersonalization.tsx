import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from "react";
import type {PersonalizationTarget,ResolvedPersonalizationItem} from "../../shared/personalization";
import "./personalization.css";

type Snapshot={items:readonly ResolvedPersonalizationItem[];placementVersions:Readonly<Record<string,number>>};
type Command=
 | {action:"favorite_add"|"favorite_remove"|"recent_record";target:PersonalizationTarget}
 | {action:"pin"|"unpin";placement:string;expectedVersion:number;target:PersonalizationTarget}
 | {action:"reorder";placement:string;expectedVersion:number;targets:readonly PersonalizationTarget[]};
type State="loading"|"ready"|"error";
const endpoint="/api/workhub/personalization";
const equal=(a:PersonalizationTarget,b:PersonalizationTarget)=>a.type===b.type&&a.key===b.key;
const keyOf=(t:PersonalizationTarget)=>JSON.stringify([t.type,t.key]);
const routes:Readonly<Record<string,string>>=Object.freeze({"travel-request":"/#workhub-requests","approval-tasks":"/#workhub-my-work","expense-settlement":"/#workhub-expenses","announcements":"/#workhub-announcements","directory":"/#workhub-people","knowledge":"/#workhub-documents","admin-portal":"/admin"});
const validTarget=(t:unknown):t is PersonalizationTarget=>{
 if(!t||typeof t!=="object")return false;
 const v=t as PersonalizationTarget;
 return ["app","document","saved_view"].includes(v.type)&&typeof v.key==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(v.key);
};
function decode(v:unknown):Snapshot{
 if(!v||typeof v!=="object")throw Error("invalid snapshot");
 const s=v as Snapshot;
 if(!Array.isArray(s.items)||s.items.length>60||!s.placementVersions||
   !["home","launcher"].every(k=>Number.isSafeInteger(s.placementVersions[k])&&s.placementVersions[k]>=0))throw Error("invalid snapshot");
 for(const i of s.items){
  if(!i||!validTarget(i.target)||typeof i.label!=="string"||!i.label.trim()||i.label.length>160||
    !["favorite","pinned","recent"].includes(i.kind))throw Error("invalid item");
  if(i.kind==="pinned"&&(!["home","launcher"].includes(i.placement)||!Number.isSafeInteger(i.displayOrder)||i.displayOrder<0||i.displayOrder>=10))throw Error("invalid pin");
 }
 return s;
}
interface ContextValue{
 state:State;snapshot:Snapshot|null;busy:boolean;message:string;reload:()=>void;mutate:(cmd:Command)=>void;
 recordApp:(key:string)=>void;recordDocument:(key:string)=>void;openView:{id:string}|null;requestView:(id:string)=>void;finishView:()=>void;
}
const fallback:ContextValue={state:"error",snapshot:null,busy:false,message:"",reload:()=>{},mutate:()=>{},recordApp:()=>{},recordDocument:()=>{},openView:null,requestView:()=>{},finishView:()=>{}};
const Context=createContext<ContextValue>(fallback);
export const usePersonalization=()=>useContext(Context);
export function PersonalizationProvider({children}:{children:ReactNode}){
 const [state,setState]=useState<State>("loading"),[snapshot,setSnapshot]=useState<Snapshot|null>(null);
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(""),[openView,setOpenView]=useState<{id:string}|null>(null);
 const current=useRef<AbortController|null>(null),mutation=useRef<AbortController|null>(null),mounted=useRef(false);
 const read=useCallback(async(force=false)=>{
  if(!mounted.current||(!force&&(current.current||mutation.current)))return;
  current.current?.abort();
  const controller=new AbortController();current.current=controller;
  setState("loading");setSnapshot(null);
  try{
   const response=await fetch(endpoint,{credentials:"same-origin",cache:"no-store",signal:controller.signal});
   if(!response.ok){if(response.status===401)window.dispatchEvent(new Event("workhub:session-check"));throw Error("read failed");}
   const next=decode(await response.json());
   if(!controller.signal.aborted&&mounted.current){setSnapshot(next);setState("ready");}
  }catch{if(!controller.signal.aborted&&mounted.current){setSnapshot(null);setState("error");}}
  finally{if(current.current===controller)current.current=null;}
 },[]);
 useEffect(()=>{
  mounted.current=true;void read();
  // A paired visibilitychange/focus return is one refresh, not two. A focus
  // notification without a preceding departure must not create extra reads.
  let away=document.visibilityState!=="visible"||!document.hasFocus();
  const depart=()=>{away=true;};
  const refresh=()=>{
   if(document.visibilityState!=="visible"){away=true;return;}
   if(!document.hasFocus()||!away)return;
   away=false;void read();
  };
  window.addEventListener("blur",depart);
  window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);
  return()=>{mounted.current=false;current.current?.abort();current.current=null;mutation.current?.abort();mutation.current=null;
   window.removeEventListener("blur",depart);window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};
 },[read]);
 const mutate=useCallback((cmd:Command)=>{
  if(!mounted.current||mutation.current||current.current)return;
  const controller=new AbortController();mutation.current=controller;
  setBusy(true);setMessage("");
  void (async()=>{
   try{
    const proof=await fetch("/api/auth/csrf",{credentials:"same-origin",cache:"no-store",signal:controller.signal});
    if(!proof.ok)throw Error("csrf");
    const body=await proof.json() as {csrfToken?:unknown};
    if(typeof body.csrfToken!=="string")throw Error("csrf");
    const response=await fetch(endpoint,{method:"POST",credentials:"same-origin",cache:"no-store",signal:controller.signal,headers:{"content-type":"application/json","x-csrf-token":body.csrfToken},body:JSON.stringify(cmd)});
    if(controller.signal.aborted||!mounted.current)return;
    if(response.status===401)window.dispatchEvent(new Event("workhub:session-check"));
    if(response.status===409){setMessage("状態が変更されたか上限に達しました。最新状態を確認してください。");await read(true);}
    else if(!response.ok){setSnapshot(null);setState("error");setMessage("操作を確認できません。再取得してください。");}
    else{const result=await response.json() as {ok?:unknown};if(result.ok!==true)throw Error("invalid mutation");await read(true);}
   }catch{if(!controller.signal.aborted&&mounted.current){setSnapshot(null);setState("error");setMessage("操作結果を確認できません。再取得してください。");}}
   finally{if(mutation.current===controller){mutation.current=null;if(mounted.current)setBusy(false);}}
  })();
 },[read]);
 const reload=useCallback(()=>{if(!mutation.current){setMessage("");void read();}},[read]);
 const recordApp=useCallback((key:string)=>{if(key!=="admin-portal"&&Object.hasOwn(routes,key))mutate({action:"recent_record",target:{type:"app",key}});},[mutate]);
 const recordDocument=useCallback((key:string)=>{if(validTarget({type:"document",key}))mutate({action:"recent_record",target:{type:"document",key}});},[mutate]);
 const requestView=useCallback((id:string)=>setOpenView({id}),[]);
 const finishView=useCallback(()=>setOpenView(null),[]);
 return <Context.Provider value={{state,snapshot,busy,message,reload,mutate,recordApp,recordDocument,openView,requestView,finishView}}>{children}</Context.Provider>;
}
export function PersonalizationControls({target,label}:{target:PersonalizationTarget;label:string}){
 const p=usePersonalization();const items=p.snapshot?.items??[];
 const favorite=items.some(i=>i.kind==="favorite"&&equal(i.target,target));
 const pinned=items.some(i=>i.kind==="pinned"&&i.placement==="home"&&equal(i.target,target));
 const disabled=p.state!=="ready"||p.busy||!p.snapshot;
 return <div className="personalization-controls">
  <button type="button" aria-label={label+"のお気に入り"} aria-pressed={favorite} disabled={disabled}
   onClick={()=>p.mutate({action:favorite?"favorite_remove":"favorite_add",target})}>{favorite?"★ お気に入り済":"☆ お気に入り"}</button>
  <button type="button" aria-label={label+"のホームピン留め"} aria-pressed={pinned} disabled={disabled}
   onClick={()=>{if(p.snapshot)p.mutate({action:pinned?"unpin":"pin",placement:"home",expectedVersion:p.snapshot.placementVersions.home,target});}}>{pinned?"ピン留め済":"ホームにピン留め"}</button>
 </div>;
}
export function PersonalizationDocumentOpen({id,label}:{id:string;label:string}){
 const p=usePersonalization();
 return <button type="button" className="personalization-open" aria-label={label+"を確認"} onClick={()=>{document.getElementById("workhub-document-"+id)?.focus();p.recordDocument(id);}}>文書を確認</button>;
}
function OpenItem({item}:{item:ResolvedPersonalizationItem}){
 const p=usePersonalization(),t=item.target;
 if(t.type==="app"&&Object.hasOwn(routes,t.key))return <a href={routes[t.key]} onClick={()=>p.recordApp(t.key)}>{item.label}</a>;
 if(t.type==="document")return <a href={"#workhub-document-"+encodeURIComponent(t.key)} onClick={()=>p.recordDocument(t.key)}>{item.label}</a>;
 if(t.type==="saved_view")return <button type="button" onClick={()=>p.requestView(t.key)}>{item.label}</button>;
 return <span>{item.label}</span>;
}
export function PersonalizationHome(){
 const p=usePersonalization();
 const items=p.snapshot?.items??[];
 const groups=[{kind:"favorite",heading:"お気に入り"},{kind:"pinned",heading:"ホームのピン留め"},{kind:"recent",heading:"最近使った項目"}] as const;
 const pins=items.filter((i):i is Extract<ResolvedPersonalizationItem,{kind:"pinned"}>=>i.kind==="pinned"&&i.placement==="home").sort((a,b)=>a.displayOrder-b.displayOrder);
 const move=(index:number,step:number)=>{
  if(!p.snapshot)return;const targets=pins.map(i=>i.target),to=index+step;
  if(to<0||to>=targets.length)return;[targets[index],targets[to]]=[targets[to],targets[index]];
  p.mutate({action:"reorder",placement:"home",expectedVersion:p.snapshot.placementVersions.home,targets});
 };
 return <section id="workhub-personalization" className="personalization-panel" aria-labelledby="workhub-personalization-title">
  <div className="workhub-section-heading"><div><span className="workhub-card-label">PERSONALIZATION</span><h2 id="workhub-personalization-title">自分のショートカット</h2></div>
   <button type="button" disabled={p.busy||p.state==="loading"} onClick={p.reload}>ショートカットを再取得</button></div>
  {p.message&&<p role="status">{p.message}</p>}
  {p.state==="loading"?<p role="status">ショートカットを確認しています…</p>:p.state==="error"?<p role="alert">ショートカットを取得できません。0件とは限りません。</p>:
   <div className="personalization-groups">{groups.map(g=>{
    const group=g.kind==="pinned"?pins:items.filter(i=>i.kind===g.kind);
    return <section key={g.kind} aria-label={g.heading}><h3>{g.heading}</h3>{group.length===0?<p>登録された項目はありません。</p>:<ul>{group.map((item,index)=><li key={keyOf(item.target)}>
     <OpenItem item={item}/>
     {item.kind==="favorite"&&<button type="button" aria-label={item.label+"のお気に入り解除"} disabled={p.busy} onClick={()=>p.mutate({action:"favorite_remove",target:item.target})}>解除</button>}
     {item.kind==="pinned"&&<div className="personalization-controls">
      <button type="button" aria-label={item.label+"を上へ"} disabled={p.busy||index===0} onClick={()=>move(index,-1)}>↑</button>
      <button type="button" aria-label={item.label+"を下へ"} disabled={p.busy||index===group.length-1} onClick={()=>move(index,1)}>↓</button>
      <button type="button" aria-label={item.label+"のピン留め解除"} disabled={p.busy} onClick={()=>{if(p.snapshot)p.mutate({action:"unpin",placement:"home",expectedVersion:p.snapshot.placementVersions.home,target:item.target});}}>解除</button>
     </div>}
    </li>)}</ul>}</section>;
   })}</div>}
 </section>;
}
