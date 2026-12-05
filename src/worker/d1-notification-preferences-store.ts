import {NotificationPreferenceConflictError,validateNotificationPreferenceScope,validateNotificationPreferencePolicy,
 validateNotificationPreferencePatch,validateNotificationPreferenceRecord,planNotificationPreferenceUpdate,
 type NotificationPreferenceRecord,type NotificationPreferenceScope,type NotificationPreferenceUpdate,
 type NotificationPreferencePolicy,type NotificationPreferencesStore} from "../shared/notification-preferences";
interface Row {environment:unknown;user_id:unknown;schema_version:unknown;version:unknown;channels_json:unknown;categories_json:unknown;updated_at:unknown}
const MAX_JSON=16384;
const decodeJson=(value:unknown):unknown=>{
 if(typeof value!=="string"||value.length>MAX_JSON)throw new Error("Invalid stored notification preferences");
 try{return JSON.parse(value)}catch{throw new Error("Invalid stored notification preferences");}
};
/** Trusted server policy only. No dispatch, schedule, or provider calls. */
export class D1NotificationPreferencesStore implements NotificationPreferencesStore {
 private readonly policy:NotificationPreferencePolicy;
 constructor(private readonly db:D1Database,policy:NotificationPreferencePolicy,private readonly clock:()=>string=()=>new Date().toISOString()){
  this.policy=validateNotificationPreferencePolicy(policy);
 }
 private async read(scope:NotificationPreferenceScope,policy:NotificationPreferencePolicy):Promise<NotificationPreferenceRecord|null>{
  const row=await this.db.prepare("SELECT environment,user_id,schema_version,version,channels_json,categories_json,updated_at FROM notification_preferences WHERE environment=? AND user_id=?").bind(scope.environment,scope.userId).first<Row>();
  if(row===null)return null;
  return validateNotificationPreferenceRecord({environment:row.environment,userId:row.user_id,schemaVersion:row.schema_version,version:row.version,channels:decodeJson(row.channels_json),categoryPreferences:decodeJson(row.categories_json),updatedAt:row.updated_at},scope,policy);
 }
 async get(inputScope:NotificationPreferenceScope):Promise<NotificationPreferenceRecord|null>{
  return this.read(validateNotificationPreferenceScope(inputScope),this.policy);
 }
 async update(input:NotificationPreferenceUpdate,inputPolicy:NotificationPreferencePolicy):Promise<NotificationPreferenceRecord>{
  const policy=validateNotificationPreferencePolicy(inputPolicy);
  if(JSON.stringify(policy)!==JSON.stringify(this.policy))throw new Error("Notification preference policy mismatch");
  if(!input||typeof input!=="object"||Array.isArray(input))throw new TypeError("Invalid notification preference update");
  const proto=Object.getPrototypeOf(input);
  const keys=Reflect.ownKeys(input);
  if((proto!==Object.prototype&&proto!==null)||keys.length!==4||!["userId","environment","expectedVersion","patch"].every(k=>{const d=Object.getOwnPropertyDescriptor(input,k);return d?.enumerable&&"value" in d;}))throw new TypeError("Invalid notification preference update");
  const scope=validateNotificationPreferenceScope({userId:input.userId,environment:input.environment});
  const expectedVersion=input.expectedVersion;
  if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0||expectedVersion>=Number.MAX_SAFE_INTEGER)throw new NotificationPreferenceConflictError();
  const patch=validateNotificationPreferencePatch(input.patch,policy);
  const prior=await this.read(scope,policy);
  const planned=planNotificationPreferenceUpdate({...scope,expectedVersion,patch},prior,policy,this.clock());
  const channels=JSON.stringify(planned.channels),categories=JSON.stringify(planned.categoryPreferences);
  if(channels.length>MAX_JSON||categories.length>MAX_JSON)throw new Error("Notification preference exceeds storage budget");
  const result=expectedVersion===0?await this.db.prepare("INSERT INTO notification_preferences(environment,user_id,schema_version,version,channels_json,categories_json,updated_at) VALUES(?,?,1,1,?,?,?) ON CONFLICT(environment,user_id) DO NOTHING").bind(scope.environment,scope.userId,channels,categories,planned.updatedAt).run():await this.db.prepare("UPDATE notification_preferences SET channels_json=?,categories_json=?,updated_at=?,version=version+1 WHERE environment=? AND user_id=? AND version=? AND schema_version=1").bind(channels,categories,planned.updatedAt,scope.environment,scope.userId,expectedVersion).run();
  if(!result.success)throw new Error("Notification preference write unavailable");
  if(result.meta.changes===0)throw new NotificationPreferenceConflictError();
  if(result.meta.changes!==1)throw new Error("Unexpected notification preference write result");
  return planned;
 }
}
