import {resolveNotificationDelivery,validateNotificationPreferenceScope,validateNotificationPreferencePolicy,type NotificationPreferenceScope,type NotificationPreferencePolicy,type NotificationPreferencesStore,type NotificationDeliveryDecision} from "../shared/notification-preferences";
import type {TransactionalNotificationRecord,NotificationDeliveryChannel} from "./transactional-notification/types";

export type NotificationDeliveryProjection =
 | {readonly status:"ready";readonly decisions:readonly NotificationDeliveryDecision[]}
 | {readonly status:"unavailable"};
/** One current preference read per bounded owner batch, never an email send or a domain mutation. */
export async function projectNotificationDeliveryDecisions(input:{readonly scope:NotificationPreferenceScope;readonly policy:NotificationPreferencePolicy;readonly store:Pick<NotificationPreferencesStore,"get">;readonly records:readonly TransactionalNotificationRecord[]}):Promise<NotificationDeliveryProjection>{
 try{
  const scope=validateNotificationPreferenceScope(input.scope),policy=validateNotificationPreferencePolicy(input.policy);
  if(!Array.isArray(input.records)||input.records.length>50||input.records.some(r=>!r||r.recipientPrincipal!==scope.userId||r.environment!==scope.environment))return {status:"unavailable"};
  const categories=[...new Set(input.records.map(r=>r.category))];
  if(categories.some(key=>!policy.categories.some(c=>c.key===key)))return {status:"unavailable"};
  if(categories.length===0)return {status:"ready",decisions:[]};
  const record=await input.store.get(scope);
  return {status:"ready",decisions:resolveNotificationDelivery({scope,policy,record,categories})};
 }catch{return {status:"unavailable"};}
}
/** #258 transport may consume eligibility; do not equate eligibility with delivery. */
export function notificationChannelEligibility(projection:NotificationDeliveryProjection,category:string,channel:NotificationDeliveryChannel):"eligible"|"disabled"|"unresolved"{
 if(projection.status!=="ready")return "unresolved";
 const matches=projection.decisions.filter(d=>d.category===category&&d.channel===channel);
 if(matches.length!==1)return "unresolved";
 return matches[0].mode==="immediate"?"eligible":matches[0].mode==="disabled"?"disabled":"unresolved";
}
