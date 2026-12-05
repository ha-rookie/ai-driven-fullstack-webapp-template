import {resolveApplicationSession} from "./auth";
import {findScopeMembership} from "./authorization";
import {WORKHUB_APP_SCOPE_ID} from "../reference/workhub/app-catalog";
import {WORKHUB_NOTIFICATION_PREFERENCE_POLICY as policy} from "../reference/workhub/notification-preferences";
import {resolveWorkhubRuntimeEnvironment} from "./workhub-login";
import {D1OperationModeStore} from "../infrastructure/d1-operation-mode-store";
import {OperationModeGuard,operationModeRejectionResponse} from "./http/operation-mode";
import {apiErrorResponse,csrfGuardFailureResponse,requireCsrfProtection,readJsonBody} from "./http";
import {D1NotificationPreferencesStore} from "./d1-notification-preferences-store";
import {NotificationPreferenceConflictError,validateNotificationPreferencePatch,resolveNotificationDelivery,type NotificationPreferenceScope,type NotificationPreferenceRecord} from "../shared/notification-preferences";

const noStore=(response:Response)=>{response.headers.set("cache-control","no-store");return response;};
const failure=(rid:string,status:number,code:string,message:string)=>noStore(apiErrorResponse({status,code,message},rid));
const unavailable=(rid:string)=>failure(rid,503,"notification_preferences_unavailable","Notification preferences are unavailable");
const json=(scope:NotificationPreferenceScope,record:NotificationPreferenceRecord|null)=>Response.json({schemaVersion:1,version:record?.version??0,updatedAt:record?.updatedAt??null,values:{channels:record?.channels??{},categoryPreferences:record?.categoryPreferences??{}},policy,decisions:resolveNotificationDelivery({scope,policy,record,categories:policy.categories.map(c=>c.key)})},{headers:{"cache-control":"no-store"}});

export async function handleMyNotificationPreferencesApi(request:Request,env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string},rid:string):Promise<Response|null>{
 const url=new URL(request.url);
 if(url.pathname!=="/api/me/notification-preferences")return null;
 if(request.method!=="GET"&&request.method!=="PATCH")return failure(rid,405,"method_not_allowed","Method not allowed");
 if(url.search)return failure(rid,400,"invalid_request","Query parameters are not supported");
 try{
  const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
  const session=await resolveApplicationSession(request,env.DB);
  if(!session)return failure(rid,401,"authentication_required","Authentication is required");
  const scope:NotificationPreferenceScope={userId:session.user.id,environment};
  const mode=await new OperationModeGuard(new D1OperationModeStore(env.DB,environment),{environment,retryAfterSeconds:30}).check(request);
  if(!mode.allowed)return operationModeRejectionResponse(mode,rid);
  const csrf=await requireCsrfProtection(request);
  if(!csrf.allowed)return noStore(csrfGuardFailureResponse(csrf,rid));
  if(!await findScopeMembership(env.DB,scope.userId,WORKHUB_APP_SCOPE_ID))return failure(rid,403,"notification_preferences_forbidden","Notification preferences are unavailable");
  const store=new D1NotificationPreferencesStore(env.DB,policy);
  if(request.method==="GET")return json(scope,await store.get(scope));
  const body=await readJsonBody(request,{maxBytes:16384});
  if(!body.ok)return failure(rid,body.status,body.code,body.message);
  if(!body.value||typeof body.value!=="object"||Array.isArray(body.value))return failure(rid,400,"invalid_request","Invalid preference request");
  const input=body.value as Record<string,unknown>;
  if(Object.keys(input).length!==2||!Object.hasOwn(input,"expectedVersion")||!Object.hasOwn(input,"patch")||typeof input.expectedVersion!=="number"||!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<0||input.expectedVersion>=Number.MAX_SAFE_INTEGER)return failure(rid,400,"invalid_request","Invalid preference request");
  let patch;
  try{patch=validateNotificationPreferencePatch(input.patch,policy);}catch{return failure(rid,422,"validation_failed","Invalid notification preference");}
  try{return json(scope,await store.update({...scope,expectedVersion:input.expectedVersion,patch},policy));}
  catch(error){if(error instanceof NotificationPreferenceConflictError)return failure(rid,409,"stale_update","Preference version conflict");return unavailable(rid);}
 }catch{return unavailable(rid);}
}
