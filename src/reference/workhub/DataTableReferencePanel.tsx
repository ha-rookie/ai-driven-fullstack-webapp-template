import {useCallback,useEffect,useMemo,useState} from "react";
import {tableFeatures,useTable} from "@tanstack/react-table";
import {defaultTablePreference,normalizeTableUrl,resolveSavedView,travelTableDefinition as def,
 type SavedViewListEntry,type TablePreference,type SortDirection} from "../../shared/data-table";
import {useUserPreferences} from "../../frontend/preferences/context";
import {createWorkhubReferenceLocalization} from "./LocalizationReferencePanel";
import type {Localization} from "../../shared/localization";
import type {WorkhubTableRow} from "./travel-request/table-query";
import "./data-table.css";
import {PersonalizationControls,usePersonalization} from "./WorkhubPersonalization";
const features=tableFeatures({});
const tableCellText=(key:string,value:unknown,l10n:Localization)=>{
 if(key==="updatedAt"&&typeof value==="string"){
  try{return l10n.formatDateTime(value,{dateStyle:"short",timeStyle:"medium"})}catch{return l10n.t("table.invalid_time")}
 }
 return String(value??"");
};
class TableApiError extends Error{
 constructor(readonly status:number){super("Table API error")}
}
const errorText=(error:unknown,l10n:Localization,fallback:string)=>
 error instanceof TableApiError
  ?error.status===409?l10n.t("table.error_conflict"):error.status===403?l10n.t("table.error_forbidden"):l10n.t("table.error_http",{status:error.status})
  :l10n.t(fallback);
const readInitial=()=>{
 if(typeof window==="undefined")return{sort:"updatedAt",direction:"desc" as SortDirection,status:""};
 try{return normalizeTableUrl(def,new URLSearchParams(window.location.search))}
 catch{return{sort:"updatedAt",direction:"desc" as SortDirection,status:""}}
};
const csrf=async()=>{
 const r=await fetch("/api/auth/csrf",{credentials:"same-origin",cache:"no-store"});
 if(!r.ok)throw new Error("CSRF token unavailable");
 const j=await r.json() as {csrfToken?:string};
 if(!j.csrfToken)throw new Error("CSRF token unavailable");
 return j.csrfToken;
};
const api=async<T,>(url:string,method="GET",body?:unknown,signal?:AbortSignal):Promise<T>=>{
 const headers:Record<string,string>={};
 if(method!=="GET"){headers["content-type"]="application/json";headers["x-csrf-token"]=await csrf()}
 const r=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body),credentials:"same-origin",cache:"no-store",signal});
 if(!r.ok)throw new TableApiError(r.status);
 return r.json() as Promise<T>;
};
export default function DataTableReferencePanel(){
 const personal=usePersonalization();
 const prefs=useUserPreferences();
 const l10n=useMemo(()=>createWorkhubReferenceLocalization(prefs.resolved),[prefs.resolved.locale,prefs.resolved.timezone]);
 const t=l10n.t;
 const labels=useMemo(()=>Object.fromEntries(def.columns.map(col=>[col.key,l10n.t(col.labelKey)])),[l10n]);
 const editorLabels:Record<string,string>={...labels,startDate:t("table.editor_start")};
 const [pref,setPref]=useState<TablePreference>(()=>defaultTablePreference(def));
 const [views,setViews]=useState<readonly SavedViewListEntry[]>([]);
 const [initial]=useState(readInitial);
 const [sort,setSort]=useState(initial.sort);
 const [direction,setDirection]=useState<SortDirection>(initial.direction);
 const [status,setStatus]=useState(initial.status);
 const [cursor,setCursor]=useState<string|null>(null);
 const [refreshVersion,setRefreshVersion]=useState(0);
 const [nextCursor,setNextCursor]=useState<string|null>(null);
 const [items,setItems]=useState<readonly WorkhubTableRow[]>([]);
 const [load,setLoad]=useState<"loading"|"ready"|"error">("loading");
 const [message,setMessage]=useState("");
 const [busy,setBusy]=useState(false);
 const [name,setName]=useState(()=>t("table.default_name"));
 const [selected,setSelected]=useState("");
 const [savedLoad,setSavedLoad]=useState<"loading"|"ready"|"error">("loading");
 // StrictMode can start overlapping bootstrap reads. An obsolete response must
 // never overwrite the user's edits after the current read has made them editable.
 useEffect(()=>{
  const controller=new AbortController();
  void Promise.all([
   api<{preference:TablePreference}>("/api/workhub/table-preferences","GET",undefined,controller.signal),
   api<{views:SavedViewListEntry[]}>("/api/workhub/saved-views","GET",undefined,controller.signal),
  ]).then(([p,v])=>{
   if(controller.signal.aborted)return;
   setPref(p.preference);setViews(v.views);setSavedLoad("ready");
  }).catch(()=>{
   if(!controller.signal.aborted){setSavedLoad("error");setMessage("table.saved_load_failed")}
  });
  return()=>controller.abort();
 },[]);
 useEffect(()=>{
  // Wait for the persisted page size before the initial query.
  if(savedLoad==="loading")return;
  const search=new URLSearchParams({sort,direction,limit:String(pref.pageSize)});
  if(status)search.set("filter.status",status);
  if(cursor)search.set("cursor",cursor);
  const controller=new AbortController();
  setLoad("loading");
  void api<{items:WorkhubTableRow[];pagination:{nextCursor:string|null;limit:number;hasMore:boolean}}>(
   "/api/workhub/table/travel?"+search.toString(),"GET",undefined,controller.signal,
  ).then(v=>{if(controller.signal.aborted)return;setItems(v.items);setNextCursor(v.pagination.nextCursor);setLoad("ready")})
  .catch(()=>{if(controller.signal.aborted)return;setItems([]);setLoad("error")});
  return()=>controller.abort();
 },[sort,direction,status,cursor,pref.pageSize,savedLoad,refreshVersion]);
 useEffect(()=>{
  if(typeof window==="undefined")return;
  const u=new URL(window.location.href);
  for(const key of ["sort","direction","filter.status","cursor"])u.searchParams.delete(key);
  // Preserve the plain WORKHUB URL for default settings so /#workhub-* links
  // remain in-page navigation instead of reloading a query-mutated document.
  if(sort!==def.defaultSort.key)u.searchParams.set("sort",sort);
  if(direction!==def.defaultSort.direction)u.searchParams.set("direction",direction);
  if(status)u.searchParams.set("filter.status",status);
  if(cursor)u.searchParams.set("cursor",cursor);
  // #152: intra-page filter/sort is replaceState, not an extra Back entry.
  const target=u.pathname+u.search+u.hash;
  if(target!==window.location.pathname+window.location.search+window.location.hash)
   window.history.replaceState(window.history.state,"",target);
 },[sort,direction,status,cursor]);
 const refresh=()=>{
  setCursor(null);setMessage("");
  // The query effect owns all list reads, including refresh from page 2.
  // Batched cursor reset and revision update trigger only one new GET.
  setRefreshVersion(v=>v+1);
 };
 const columns=useMemo(()=>{
  const keys=pref.columnOrder.filter(k=>pref.visibleColumns.includes(k));
  return keys.map(k=>({id:k,accessorKey:k,header:labels[k]??k,cell:(ctx:{getValue:()=>unknown})=>{
   const value=ctx.getValue();
   return tableCellText(k,value,l10n);
  }}));
 },[pref.columnOrder,pref.visibleColumns,labels,l10n]);
 const table=useTable({features,columns,data:items});
 const setVisible=(key:string,visible:boolean)=>{
  const next=visible?[...pref.visibleColumns,key]:pref.visibleColumns.filter(k=>k!==key);
  if(next.length)setPref(p=>({...p,visibleColumns:next}));
 };
 const move=(key:string,step:number)=>{
  const a=[...pref.columnOrder],index=a.indexOf(key),to=index+step;
  if(index<0||to<0||to>=a.length)return;
  [a[index],a[to]]=[a[to],a[index]];
  setPref(p=>({...p,columnOrder:a}));
 };
 const savePref=async()=>{
  setBusy(true);setMessage("");
  try{
   const r=await api<{preference:TablePreference}>("/api/workhub/table-preferences","PUT",
    {expectedVersion:pref.version,preference:pref});
   setPref(r.preference);setMessage(t("table.pref_saved"));
  }catch(e){setMessage(errorText(e,l10n,"table.pref_failed"))}
  finally{setBusy(false)}
 };
 const viewPayload=()=>({
  tableId:def.id,name,schemaVersion:def.schemaVersion,filters:status?{status}:{},
  sort:{key:sort,direction},columnOrder:pref.columnOrder,
  visibleColumns:pref.visibleColumns,pageSize:pref.pageSize,density:pref.density,isDefault:false,
 });
 const saveView=async(edit=false)=>{
  setBusy(true);setMessage("");
  try{
   if(edit){
    const old=views.find(v=>v.id===selected);
    if(!old){setMessage(t("table.select_to_edit"));return}
    await api("/api/workhub/saved-views/"+encodeURIComponent(old.id),"PATCH",
     {expectedVersion:old.version,view:viewPayload()});
   }else{
    await api("/api/workhub/saved-views","POST",viewPayload());
   }
   const r=await api<{views:SavedViewListEntry[]}>("/api/workhub/saved-views");
   setViews(r.views);setMessage(t(edit?"table.view_updated":"table.view_created"));
  }catch(e){setMessage(errorText(e,l10n,"table.view_failed"))}
  finally{setBusy(false)}
 };
 const removeView=async()=>{
  const old=views.find(v=>v.id===selected);
  if(!old)return;
  setBusy(true);setMessage("");
  try{
   await api("/api/workhub/saved-views/"+encodeURIComponent(old.id),"DELETE",{expectedVersion:old.version});
   const r=await api<{views:SavedViewListEntry[]}>("/api/workhub/saved-views");
   setViews(r.views);setSelected("");setMessage(t("table.view_deleted"));
  }catch(e){setMessage(errorText(e,l10n,"table.delete_failed"))}
  finally{setBusy(false)}
 };
 const selectedView=views.find(v=>v.id===selected&&!("needsMigration" in v));
 const apply=useCallback((id:string,source:readonly SavedViewListEntry[]=views)=>{
  setSelected(id);const candidate=source.find(v=>v.id===id);if(!candidate)return;
  if("needsMigration" in candidate){setMessage(t("table.migration_required"));return}
  const result=resolveSavedView(def,candidate);
  if(!result.view){setMessage(t("table.migration_invalid"));return}
  const v=result.view;setName(v.name);setSort(v.sort.key);setDirection(v.sort.direction);
  setStatus(v.filters.status??"");setCursor(null);
  setPref(p=>({...p,columnOrder:v.columnOrder,visibleColumns:v.visibleColumns,pageSize:v.pageSize,density:v.density}));
  setMessage(t("table.view_applied"));
 },[views,t]);
 useEffect(()=>{
  if(!personal.openView)return;
  const id=personal.openView.id,controller=new AbortController();
  void api<{views:SavedViewListEntry[]}>("/api/workhub/saved-views","GET",undefined,controller.signal).then(r=>{
   if(controller.signal.aborted)return;
   setViews(r.views);
   if(!r.views.some(v=>v.id===id&&!("needsMigration" in v))){setMessage(t("table.migration_required"));personal.finishView();return;}
   apply(id,r.views);personal.finishView();
   document.getElementById("workhub-data-table")?.scrollIntoView({block:"start"});
  }).catch(()=>{if(!controller.signal.aborted){setMessage(t("table.saved_load_failed"));personal.finishView();}});
  return()=>controller.abort();
 },[personal.openView,personal.finishView,apply,t]);
 return <section className="workhub-table-foundation" id="workhub-data-table" aria-labelledby="workhub-data-table-heading" data-testid="workhub-data-table" lang={prefs.resolved.locale}>
  <div className="workhub-section-heading"><div><span className="workhub-card-label">DATA TABLE / SAVED VIEWS</span>
   <h2 id="workhub-data-table-heading">{t("table.title")}</h2></div>
   <button type="button" onClick={refresh}>{t("table.refresh")}</button></div>
  <p className="workhub-reference-note">{t("table.description")}</p>
  <div className="workhub-table-controls">
   <label>{t("table.status")}<select aria-label={t("table.status_control")} value={status} onChange={e=>{setStatus(e.target.value);setCursor(null)}}>
    <option value="">{t("table.all")}</option><option value="draft">{t("table.draft")}</option>
    <option value="submitting">{t("table.submitting")}</option><option value="submitted">{t("table.submitted")}</option></select></label>
   <label>{t("table.sort")}<select aria-label={t("table.sort_control")} value={sort} onChange={e=>{setSort(e.target.value);setCursor(null)}}>
    <option value="updatedAt">{t("table.updated_sort")}</option><option value="id">{t("table.id")}</option></select></label>
   <label>{t("table.direction")}<select aria-label={t("table.direction_control")} value={direction} onChange={e=>{setDirection(e.target.value as SortDirection);setCursor(null)}}>
    <option value="desc">{t("table.desc")}</option><option value="asc">{t("table.asc")}</option></select></label>
   <label>{t("table.page_size")}<select aria-label={t("table.page_size_control")} value={pref.pageSize} disabled={savedLoad!=="ready"} onChange={e=>{setPref(p=>({...p,pageSize:Number(e.target.value)}));setCursor(null)}}>
    {def.allowedPageSizes.map(n=><option key={n} value={n}>{t("table.count",{count:l10n.formatNumber(n)})}</option>)}</select></label>
   <label>{t("table.density")}<select aria-label={t("table.density_control")} value={pref.density} disabled={savedLoad!=="ready"} onChange={e=>setPref(p=>({...p,density:e.target.value as TablePreference["density"]}))}>
    <option value="comfortable">{t("table.comfortable")}</option><option value="compact">{t("table.compact")}</option></select></label>
  </div>
  <details><summary>{t("table.columns")}</summary>
   <div className="workhub-table-columns">{def.columns.map(col=><div key={col.key}>
    <label><input type="checkbox" disabled={savedLoad!=="ready"} checked={pref.visibleColumns.includes(col.key)} onChange={e=>setVisible(col.key,e.target.checked)}/>{editorLabels[col.key]}</label>
    <button type="button" disabled={savedLoad!=="ready"} onClick={()=>move(col.key,-1)} aria-label={t("table.left",{label:editorLabels[col.key]})}>←</button>
    <button type="button" disabled={savedLoad!=="ready"} onClick={()=>move(col.key,1)} aria-label={t("table.right",{label:editorLabels[col.key]})}>→</button>
    <label>{t("table.width")}<input type="number" disabled={savedLoad!=="ready"} min={col.minWidth??64} max={col.maxWidth??960} value={pref.columnWidths[col.key]??col.width??140}
     aria-label={t("table.width_control",{label:editorLabels[col.key]})} onChange={e=>setPref(p=>({...p,columnWidths:{...p.columnWidths,[col.key]:Number(e.target.value)}}))}/></label>
   </div>)}</div>
  </details>
  <button type="button" disabled={busy||savedLoad!=="ready"} onClick={()=>void savePref()}>{t("table.save_pref")}</button>
  {load==="loading"?<p role="status">{t("table.loading")}</p>:
   load==="error"?<p role="alert">{t("table.load_error")}</p>:
   items.length===0?<p className="workhub-empty-state" role="status">{t("table.empty")}</p>:
   <div className="workhub-table-scroll" role="region" aria-label={t("table.scroll")} tabIndex={0}><table className={pref.density==="compact"?"is-compact":""}>
    <thead>{table.getHeaderGroups().map(g=><tr key={g.id}>{g.headers.map(h=><th key={h.id} scope="col" aria-sort={h.column.id===sort?(direction==="asc"?"ascending":"descending"):undefined} style={{width:pref.columnWidths[h.column.id]??def.columns.find(c=>c.key===h.column.id)?.width}}>
     {labels[h.column.id]??h.column.id}</th>)}</tr>)}</thead>
    <tbody>{table.getRowModel().rows.map(row=><tr key={row.id}>{row.getAllCells().map(cell=><td key={cell.id}>{tableCellText(cell.column.id,cell.getValue(),l10n)}</td>)}</tr>)}</tbody>
   </table></div>}
  <div className="workhub-table-pagination">
   <button type="button" disabled={!cursor||load!=="ready"} onClick={()=>setCursor(null)}>{t("table.first")}</button>
   <button type="button" disabled={!nextCursor||load!=="ready"} onClick={()=>setCursor(nextCursor)}>{t("table.next")}</button>
   <small>{t("table.page_count",{count:l10n.formatNumber(items.length)})}</small>
  </div>
  <div className="workhub-table-saved" aria-label={t("table.saved_views")}>
   <h3>{t("table.personal_views")}</h3>
   {savedLoad==="error"&&<p role="alert">{t("table.saved_error")}</p>}
   <label>{t("table.saved_views")}<select aria-label={t("table.select_view")} value={selected} onChange={e=>apply(e.target.value)}>
    <option value="">{t("table.unselected")}</option>{views.map(v=><option key={v.id} value={v.id}>{"needsMigration" in v?t("table.migration_option",{id:v.id.slice(0,8)}):v.name}</option>)}</select></label>
   {savedLoad==="ready"&&selectedView&&!("needsMigration" in selectedView)&&<PersonalizationControls target={{type:"saved_view",key:selectedView.id}} label={selectedView.name}/>}
   <label>{t("table.view_name")}<input aria-label={t("table.view_name_control")} value={name} maxLength={80} onChange={e=>setName(e.target.value)}/></label>
   <div className="workhub-table-actions">
    <button type="button" disabled={busy||savedLoad!=="ready"} onClick={()=>void saveView()}>{t("table.create")}</button>
    <button type="button" disabled={busy||!selected} onClick={()=>void saveView(true)}>{t("table.update")}</button>
    <button type="button" disabled={busy||!selected} onClick={()=>void removeView()}>{t("table.delete")}</button>
   </div>
   {message&&<p role="status">{message==="table.saved_load_failed"?t(message):message}</p>}
  </div>
 </section>;
}
