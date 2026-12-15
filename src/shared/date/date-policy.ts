import { err, ok, type Result } from "../errors/result";
import { parseLocalDate, type LocalDate, type YearMonthError } from "./local-date";
import type { BusinessCalendar, CalendarError } from "./business-calendar";

export interface DatePolicy { readonly key:string; readonly version:string; readonly effectiveFrom:string; readonly effectiveTo?:string; }
export type DatePolicyError = YearMonthError | CalendarError | "invalid_date_policy" | "policy_overlap" | "policy_not_found" | "business_calendar_unavailable" | "invalid_adjustment";
export const validDatePolicy = (p:DatePolicy):boolean => !!p && typeof p.key==="string" && !!p.key.trim() && typeof p.version==="string" && !!p.version.trim() && parseLocalDate(p.effectiveFrom).ok && (p.effectiveTo===undefined || (parseLocalDate(p.effectiveTo).ok && p.effectiveFrom<p.effectiveTo));
export interface DatePolicyResolver<T extends DatePolicy> { resolve(key:string,date:unknown):Result<Readonly<T>,DatePolicyError>; }
// Policies are plain serializable data. Clone before freezing, never mutate caller input.
const freezeData = (v:unknown,seen=new WeakSet<object>()):void => {
  if (v===null || typeof v!=="object" || seen.has(v)) return;
  if (!Array.isArray(v) && Object.getPrototypeOf(v)!==Object.prototype && Object.getPrototypeOf(v)!==null) throw new TypeError("Policy must be plain data");
  seen.add(v);
  for (const item of Object.values(v)) freezeData(item,seen);
  Object.freeze(v);
};
export const createDatePolicyResolver = <T extends DatePolicy>(policies:readonly T[]):Result<DatePolicyResolver<T>,DatePolicyError> => {
  if (!Array.isArray(policies)) return err("invalid_date_policy");
  const byKey=new Map<string,T[]>();
  try {
    for (const p of policies) {
      if (!validDatePolicy(p)) return err("invalid_date_policy");
      const copy=structuredClone(p);
      freezeData(copy);
      const list=byKey.get(copy.key)??[];
      if (list.some(x=>x.version===copy.version)) return err("invalid_date_policy");
      list.push(copy); byKey.set(copy.key,list);
    }
  } catch { return err("invalid_date_policy"); }
  for (const list of byKey.values()) {
    list.sort((a,b)=>a.effectiveFrom.localeCompare(b.effectiveFrom));
    if (list.some((p,i)=>i>0 && (list[i-1].effectiveTo===undefined || list[i-1].effectiveTo!>p.effectiveFrom))) return err("policy_overlap");
  }
  return ok(Object.freeze({resolve:(key:string,date:unknown):Result<Readonly<T>,DatePolicyError>=>{
    const d=parseLocalDate(date);
    if (!d.ok) return d;
    const match=byKey.get(key)?.find(p=>p.effectiveFrom<=d.value && (p.effectiveTo===undefined || d.value<p.effectiveTo));
    return match ? ok(match) : err("policy_not_found");
  }}));
};
export interface PolicyDecision { readonly policyKey:string; readonly policyVersion:string; }
export const policyDecision = (policy:DatePolicy):PolicyDecision => ({policyKey:policy.key,policyVersion:policy.version});
export type BusinessDayAdjustment = "none"|"previous"|"next";
export interface AdjustmentPolicy { readonly businessDayAdjustment:BusinessDayAdjustment; readonly calendarKey?:string; }
export interface AdjustedBusinessDate {
  readonly nominalDate:LocalDate; readonly adjustedDate:LocalDate;
  readonly reason:"none"|"already_business_day"|"previous"|"next";
  readonly calendarKey?:string; readonly calendarVersion?:string;
}
export const validAdjustment = (p:AdjustmentPolicy):boolean => !!p && (p.businessDayAdjustment==="none" || ((p.businessDayAdjustment==="previous" || p.businessDayAdjustment==="next") && typeof p.calendarKey==="string" && !!p.calendarKey.trim()));
export const adjustBusinessDate = (date:unknown,policy:AdjustmentPolicy,calendar?:BusinessCalendar):Result<AdjustedBusinessDate,DatePolicyError> => {
  const d=parseLocalDate(date);
  if (!d.ok) return d;
  if (!validAdjustment(policy)) return err("invalid_adjustment");
  if (policy.businessDayAdjustment==="none") return ok(Object.freeze({nominalDate:d.value,adjustedDate:d.value,reason:"none"}));
  if (!calendar || calendar.key!==policy.calendarKey || !calendar.version) return err("business_calendar_unavailable");
  const is=calendar.isBusinessDay(d.value);
  if (!is.ok) return is;
  const result=is.value?d:policy.businessDayAdjustment==="previous"?calendar.previousBusinessDay(d.value):calendar.nextBusinessDay(d.value);
  if (!result.ok) return result;
  return ok(Object.freeze({nominalDate:d.value,adjustedDate:result.value,reason:is.value?"already_business_day":policy.businessDayAdjustment,calendarKey:calendar.key,calendarVersion:calendar.version}));
};
