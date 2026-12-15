import { err, ok, type Result } from "../errors/result";
import { addCalendarDays, addCalendarMonths, dateInMonth, parseYearMonth, type LocalDate, type YearMonth } from "./local-date";
import { adjustBusinessDate, policyDecision, validAdjustment, validDatePolicy, type AdjustmentPolicy, type AdjustedBusinessDate, type DatePolicy, type DatePolicyError, type PolicyDecision } from "./date-policy";
import type { BusinessCalendar } from "./business-calendar";

export type ClosingDayPolicy = DatePolicy & AdjustmentPolicy & ({readonly kind:"month_end"}|{readonly kind:"day_of_month";readonly dayOfMonth:number;readonly missingDayPolicy:"month_end"|"reject"|"next_month"});
export type ClosingError=DatePolicyError|"invalid_closing_day"|"closing_date_unresolvable";
export interface ClosingDateDecision extends PolicyDecision,AdjustedBusinessDate { readonly targetYearMonth:YearMonth; }
export interface ClosingPeriodDecision extends PolicyDecision { readonly targetYearMonth:YearMonth; readonly previousNominal:LocalDate; readonly nominalDate:LocalDate; readonly fromInclusive:LocalDate; readonly toExclusive:LocalDate; readonly endInclusive:LocalDate; }
const valid=(p:ClosingDayPolicy):boolean=>validDatePolicy(p)&&validAdjustment(p)&&(p.kind==="month_end" || (p.kind==="day_of_month" && Number.isInteger(p.dayOfMonth) && p.dayOfMonth>=1 && p.dayOfMonth<=31 && ["month_end","reject","next_month"].includes(p.missingDayPolicy)));
export const resolveNominalClosingDate=(month:unknown,p:ClosingDayPolicy):Result<LocalDate,ClosingError>=>{
  if (!valid(p)) return err("invalid_closing_day");
  const m=parseYearMonth(month);
  if (!m.ok) return m;
  if (p.kind==="month_end") return dateInMonth(m.value,31,"month_end");
  const d=dateInMonth(m.value,p.dayOfMonth,p.missingDayPolicy==="reject"?"reject":"month_end");
  if (!d.ok) return d.error==="missing_month_day"?err("closing_date_unresolvable"):d;
  if (p.missingDayPolicy==="next_month") return addCalendarDays(d.value,p.dayOfMonth-Number(d.value.slice(8)));
  return d;
};
export const resolveClosingDate=(month:unknown,p:ClosingDayPolicy,calendar?:BusinessCalendar):Result<ClosingDateDecision,ClosingError>=>{
  const m=parseYearMonth(month);
  if (!m.ok) return m;
  const d=resolveNominalClosingDate(m.value,p);
  if (!d.ok) return d;
  const adjusted=adjustBusinessDate(d.value,p,calendar);
  return adjusted.ok?ok(Object.freeze({...policyDecision(p),targetYearMonth:m.value,...adjusted.value})):adjusted;
};
export const resolveClosingPeriod=(month:unknown,p:ClosingDayPolicy):Result<ClosingPeriodDecision,ClosingError>=>{
  const m=parseYearMonth(month);
  if (!m.ok) return m;
  const prev=addCalendarMonths(m.value,-1);
  if (!prev.ok) return prev;
  const a=resolveNominalClosingDate(prev.value,p),b=resolveNominalClosingDate(m.value,p);
  if (!a.ok) return a;
  if (!b.ok) return b;
  if (a.value>=b.value) return err("closing_date_unresolvable");
  const from=addCalendarDays(a.value,1),to=addCalendarDays(b.value,1);
  if (!from.ok) return from;
  if (!to.ok) return to;
  return ok(Object.freeze({...policyDecision(p),targetYearMonth:m.value,previousNominal:a.value,nominalDate:b.value,fromInclusive:from.value,toExclusive:to.value,endInclusive:b.value}));
};
