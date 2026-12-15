import { err, ok, type Result } from "../errors/result";
import { dateInMonth, parseLocalDate, parseYearMonth, type LocalDate, type YearMonth } from "./local-date";
import { adjustBusinessDate, policyDecision, validAdjustment, validDatePolicy, type AdjustmentPolicy, type AdjustedBusinessDate, type DatePolicy, type DatePolicyError, type PolicyDecision } from "./date-policy";
import type { BusinessCalendar } from "./business-calendar";

export interface PaymentDayPolicy extends DatePolicy,AdjustmentPolicy { readonly daysOfMonth:readonly number[]; readonly includeMonthEnd:boolean; }
export type PaymentError=DatePolicyError|"invalid_payment_policy";
export interface ScheduledBusinessDate extends PolicyDecision { readonly targetYearMonth:YearMonth; readonly adjustedDate:LocalDate; readonly nominalDates:readonly LocalDate[]; readonly adjustments:readonly AdjustedBusinessDate[]; readonly calendarKey?:string; readonly calendarVersion?:string; }
const nominalDays=(month:unknown,p:PaymentDayPolicy):Result<{month:YearMonth;dates:LocalDate[]},PaymentError>=>{
  if (!validDatePolicy(p)||!validAdjustment(p)||!Array.isArray(p.daysOfMonth)||typeof p.includeMonthEnd!=="boolean"||p.daysOfMonth.some(d=>!Number.isInteger(d)||d<1||d>31)||new Set(p.daysOfMonth).size!==p.daysOfMonth.length) return err("invalid_payment_policy");
  const m=parseYearMonth(month);
  if (!m.ok) return m;
  const end=dateInMonth(m.value,31,"month_end");
  if (!end.ok) return end;
  const days=new Set(p.daysOfMonth.filter(d=>d<=Number(end.value.slice(8))));
  if (p.includeMonthEnd) days.add(Number(end.value.slice(8)));
  const dates:LocalDate[]=[];
  for (const day of [...days].sort((a,b)=>a-b)) {
    const d=dateInMonth(m.value,day,"reject");
    if (!d.ok) return d;
    dates.push(d.value);
  }
  return ok({month:m.value,dates});
};
export const isScheduledPaymentDay=(date:unknown,p:PaymentDayPolicy):Result<boolean,PaymentError>=>{
  const d=parseLocalDate(date);
  if (!d.ok) return d;
  const n=nominalDays(d.value.slice(0,7),p);
  return n.ok?ok(n.value.dates.includes(d.value)):n;
};
export const listScheduledPaymentDays=(month:unknown,p:PaymentDayPolicy,calendar?:BusinessCalendar):Result<readonly ScheduledBusinessDate[],PaymentError>=>{
  const n=nominalDays(month,p);
  if (!n.ok) return n;
  if (p.businessDayAdjustment!=="none" && (!calendar || calendar.key!==p.calendarKey || !calendar.version)) return err("business_calendar_unavailable");
  const groups=new Map<LocalDate,AdjustedBusinessDate[]>();
  for (const d of n.value.dates) {
    const a=adjustBusinessDate(d,p,calendar);
    if (!a.ok) return a;
    const list=groups.get(a.value.adjustedDate)??[];
    list.push(a.value);groups.set(a.value.adjustedDate,list);
  }
  const result=[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([adjustedDate,adjustments])=>Object.freeze({
    ...policyDecision(p),targetYearMonth:n.value.month,adjustedDate,nominalDates:Object.freeze(adjustments.map(a=>a.nominalDate)),adjustments:Object.freeze(adjustments),
    ...(adjustments[0].calendarKey===undefined?{}:{calendarKey:adjustments[0].calendarKey,calendarVersion:adjustments[0].calendarVersion}),
  }));
  return ok(Object.freeze(result));
};
