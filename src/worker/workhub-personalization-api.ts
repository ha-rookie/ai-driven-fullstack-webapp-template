import { resolveApplicationSession } from "./auth";
import { findScopeMembership } from "./authorization";
import { resolveWorkhubRuntimeEnvironment } from "./workhub-login";
import { D1OperationModeStore } from "../infrastructure/d1-operation-mode-store";
import { OperationModeGuard, operationModeRejectionResponse } from "./http/operation-mode";
import { requireCsrfProtection, csrfGuardFailureResponse } from "./http/csrf";
import { readJsonBody } from "./http/request-body";
import { apiErrorResponse } from "./http/api-error";
import { listWorkhubApps, WORKHUB_APP_SCOPE_ID } from "../reference/workhub/app-catalog";
import { listWorkhubReferenceDocuments } from "../reference/workhub/documents";
import { D1WorkhubTableViewsStore } from "./d1-workhub-table-views-store";
import { D1PersonalizationStore } from "./d1-personalization-store";
import { resolvePersonalization, validatePersonalizationPolicy, validatePersonalizationTarget, canRecordRecent,
  type PersonalizationScope, type PersonalizationTarget, type PersonalizationResolver } from "../shared/personalization";

export const WORKHUB_PERSONALIZATION_POLICY = validatePersonalizationPolicy({
  targetTypes:["app","document","saved_view"],recentTypes:["app","document"],
  placements:["home","launcher"],maxFavorites:20,maxPinnedPerPlacement:10,maxRecent:20,recentMaxAgeDays:30,
});
const policy=WORKHUB_PERSONALIZATION_POLICY;
const recentAllowed=(t:PersonalizationTarget)=>canRecordRecent(t,policy)&&!(t.type==="app"&&t.key==="admin-portal");
const noStore=(r:Response)=>{r.headers.set("cache-control","no-store");return r;};
const json=(v:unknown)=>Response.json(v,{headers:{"cache-control":"no-store"}});
const failure=(rid:string,status:number,code:string,message:string)=>noStore(apiErrorResponse({status,code,message},rid));
const denied=(rid:string)=>failure(rid,403,"personalization_forbidden","Personalization target is unavailable");
const unavailable=(rid:string)=>failure(rid,503,"personalization_unavailable","Personalization is unavailable");
const conflict=(rid:string)=>failure(rid,409,"personalization_conflict","Personalization changed or limit reached; reload");
const invalid=(rid:string)=>failure(rid,422,"validation_failed","Invalid personalization command");
const identity=(t:PersonalizationTarget)=>JSON.stringify([t.type,t.key]);

/** Reference authorization only. No client role, no admin/AI ownership bypass.
 * Reuses current role-filtered source projections, not a cached search index. */
export const createWorkhubPersonalizationResolver=(db:D1Database):PersonalizationResolver=>async(scope,targets)=>{
  const membership=await findScopeMembership(db,scope.userId,WORKHUB_APP_SCOPE_ID);
  const labels=new Map<string,string>();
  if(membership){
    const apps=listWorkhubApps(membership.role).filter(a=>a.availability==="available"&&a.launchTarget!==null);
    for(const app of apps)labels.set(identity({type:"app",key:app.key}),app.displayName);
    if(apps.some(a=>a.key==="knowledge")){
      for(const doc of listWorkhubReferenceDocuments(membership.role))labels.set(identity({type:"document",key:doc.id}),doc.title);
    }
    // The existing table API is limited to Aoi; require current employee role too.
    if(scope.userId==="workhub-demo-aoi"&&membership.role==="employee"&&targets.some(t=>t.type==="saved_view")){
      const views=await new D1WorkhubTableViewsStore(db,scope.environment,scope.userId).listViews();
      for(const view of views)if(!("needsMigration" in view))labels.set(identity({type:"saved_view",key:view.id}),view.name);
    }
  }
  return targets.map(target=>{
    const label=labels.get(identity(target));
    if(label===undefined)return {target,status:"denied" as const};
    if(!label.trim()||label.length>160||Array.from(label).some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127))return {target,status:"unavailable" as const};
    return {target,status:"authorized" as const,label};
  });
};

type Command =
  | {action:"favorite_add"|"favorite_remove"|"recent_record";target:PersonalizationTarget}
  | {action:"pin"|"unpin";placement:string;expectedVersion:number;target:PersonalizationTarget}
  | {action:"reorder";placement:string;expectedVersion:number;targets:readonly PersonalizationTarget[]};
function parseCommand(value:unknown):Command{
  if(!value||typeof value!=="object"||Array.isArray(value))throw new TypeError("invalid command");
  const v=value as Record<string,unknown>;
  const exact=(keys:string[])=>Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const action=v.action;
  if(action==="favorite_add"||action==="favorite_remove"||action==="recent_record"){
    if(!exact(["action","target"]))throw new TypeError("invalid command");
    const target=validatePersonalizationTarget(v.target,policy);
    if(action==="recent_record"&&!recentAllowed(target))throw new TypeError("recent excluded");
    return {action,target};
  }
  if(action!=="pin"&&action!=="unpin"&&action!=="reorder")throw new TypeError("invalid action");
  if(!exact(["action","placement","expectedVersion",action==="reorder"?"targets":"target"])||
    typeof v.placement!=="string"||!policy.placements.includes(v.placement)||
    typeof v.expectedVersion!=="number"||!Number.isSafeInteger(v.expectedVersion)||v.expectedVersion<0||v.expectedVersion>=Number.MAX_SAFE_INTEGER)throw new TypeError("invalid placement command");
  const base={placement:v.placement,expectedVersion:v.expectedVersion};
  if(action!=="reorder")return {...base,action,target:validatePersonalizationTarget(v.target,policy)};
  if(!Array.isArray(v.targets)||v.targets.length>policy.maxPinnedPerPlacement)throw new TypeError("invalid reorder");
  const targets=Array.from(v.targets,t=>validatePersonalizationTarget(t,policy));
  if(new Set(targets.map(identity)).size!==targets.length)throw new TypeError("duplicate target");
  return {...base,action,targets};
}

export const handleWorkhubPersonalizationApi=async(request:Request,env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string}):Promise<Response|null>=>{
  const url=new URL(request.url);
  if(url.pathname!=="/api/workhub/personalization")return null;
  const rid=crypto.randomUUID();
  if(request.method!=="GET"&&request.method!=="POST")return failure(rid,405,"method_not_allowed","Only GET/POST supported");
  if(url.search)return failure(rid,400,"invalid_request","Query parameters are not supported");
  try{
    const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
    const session=await resolveApplicationSession(request,env.DB);
    if(!session)return failure(rid,401,"authentication_required","Authentication is required");
    const scope:PersonalizationScope={userId:session.user.id,environment};
    const mode=await new OperationModeGuard(new D1OperationModeStore(env.DB,environment),{environment,retryAfterSeconds:30}).check(request);
    if(!mode.allowed)return operationModeRejectionResponse(mode,rid);
    const csrf=await requireCsrfProtection(request);
    if(!csrf.allowed)return noStore(csrfGuardFailureResponse(csrf,rid));
    // Membership required even when the stored collection is empty.
    if(!await findScopeMembership(env.DB,scope.userId,WORKHUB_APP_SCOPE_ID))return denied(rid);
    const store=new D1PersonalizationStore(env.DB,scope,policy);
    const resolver=createWorkhubPersonalizationResolver(env.DB);
    if(request.method==="GET"){
      const snapshot=await store.readSnapshot();
      const records=snapshot.records.filter(r=>r.kind!=="recent"||recentAllowed(r.target));
      const resolved=await resolvePersonalization(scope,policy,records,snapshot.observedAt,resolver);
      if(resolved.status!=="ready")return unavailable(rid);
      const orders=new Map<string,number>();
      const items=resolved.items.map(item=>{
        if(item.kind!=="pinned")return item;
        const order=orders.get(item.placement)??0;orders.set(item.placement,order+1);
        return {...item,displayOrder:order};
      });
      return json({items,placementVersions:snapshot.placementVersions});
    }
    const body=await readJsonBody(request,{maxBytes:4096});
    if(!body.ok)return failure(rid,body.status,body.code,body.message);
    let command:Command;
    try{command=parseCommand(body.value);}catch{return invalid(rid);}
    const targets=command.action==="reorder"?command.targets:[command.target];
    // Resolve all proposed targets with current authority. Empty reorder still requires membership.
    const observations=await resolver(scope,targets);
    if(observations.length!==targets.length||observations.some(o=>o.status==="unavailable"))return unavailable(rid);
    if(observations.some(o=>o.status!=="authorized"))return denied(rid);
    if(command.action==="favorite_add"){
      if(await store.addFavorite(command.target)==="limit")return conflict(rid);
    }else if(command.action==="favorite_remove")await store.removeFavorite(command.target);
    else if(command.action==="recent_record")await store.recordRecent(command.target);
    else if(command.action==="pin")await store.pin(command.placement,command.target,command.expectedVersion);
    else if(command.action==="unpin")await store.unpin(command.placement,command.target,command.expectedVersion);
    else if(command.action==="reorder"){
      // Validate full membership without disclosing inaccessible references or counts.
      const current=await store.getPinned(command.placement);
      if(current.version!==command.expectedVersion||current.items.length!==command.targets.length||
        current.items.some(i=>!command.targets.some(t=>identity(t)===identity(i.target))))return conflict(rid);
      await store.reorderPinned(command.placement,command.targets,command.expectedVersion);
    }
    return json({ok:true});
  }catch(error){
    if(error instanceof Error&&(error.message==="version_conflict"||error.message==="limit"))return conflict(rid);
    return unavailable(rid);
  }
};
