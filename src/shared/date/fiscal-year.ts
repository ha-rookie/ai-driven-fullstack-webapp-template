import { err, ok, type Result } from "../errors/result";
import { addCalendarDays, addCalendarMonths, dateInMonth, parseLocalDate, parseYearMonth, type LocalDate, type YearMonth } from "./local-date";
import { policyDecision, validDatePolicy, type DatePolicy, type DatePolicyError, type PolicyDecision } from "./date-policy";

export interface FiscalYearPolicy extends DatePolicy { readonly startMonth:number; readonly startDay:number; readonly labelPolicy:"start_year"|"end_year"; }
export type FiscalError=DatePolicyError|"invalid_fiscal_policy"|"invalid_fiscal_label"|"invalid_fiscal_period";
export interface FiscalYearDecision extends PolicyDecision { readonly basisDate:LocalDate; readonly labelYear:number; readonly fromInclusive:LocalDate; readonly toExclusive:LocalDate; readonly endInclusive:LocalDate; }
export interface FiscalPeriodDecision extends FiscalYearDecision { readonly period:number; readonly periodFromInclusive:LocalDate; readonly periodToExclusive:LocalDate; readonly periodEndInclusive:LocalDate; }
const valid=(p:FiscalYearPolicy):boolean=>validDatePolicy(p) && Number.isInteger(p.startMonth) && Number.isInteger(p.startDay) && (p.labelPolicy==="start_year"||p.labelPolicy==="end_year") && parseLocalDate("2001-"+String(p.startMonth).padStart(2,"0")+"-"+String(p.startDay).padStart(2,"0")).ok;
const month=(year:number,p:FiscalYearPolicy):Result<YearMonth,FiscalError>=>parseYearMonth(String(year).padStart(4,"0")+"-"+String(p.startMonth).padStart(2,"0"));
const boundary=(anchor:YearMonth,offset:number,p:FiscalYearPolicy):Result<LocalDate,FiscalError>=>{
  const m=addCalendarMonths(anchor,offset);
  return m.ok?dateInMonth(m.value,p.startDay,"month_end"):m;
};
const yearBounds=(year:number,p:FiscalYearPolicy)=>{
  const anchor=month(year,p);
  if (!anchor.ok) return anchor;
  const from=boundary(anchor.value,0,p),to=boundary(anchor.value,12,p);
  if (!from.ok) return from;
  if (!to.ok) return to;
  const end=addCalendarDays(to.value,-1);
  if (!end.ok) return end;
  return ok({anchor:anchor.value,fromInclusive:from.value,toExclusive:to.value,endInclusive:end.value,labelYear:p.labelPolicy==="start_year"?year:Number(end.value.slice(0,4))});
};
const startYearForLabel=(label:number,p:FiscalYearPolicy):Result<number,FiscalError>=>{
  if (!valid(p)) return err("invalid_fiscal_policy");
  if (!Number.isInteger(label)||label<1||label>9999) return err("invalid_fiscal_label");
  const y=label-(p.labelPolicy==="end_year" && !(p.startMonth===1&&p.startDay===1)?1:0);
  return y>=1?ok(y):err("invalid_fiscal_label");
};
export const fiscalYearStart=(label:number,p:FiscalYearPolicy):Result<LocalDate,FiscalError>=>{
  const y=startYearForLabel(label,p);
  if (!y.ok) return y;
  const b=yearBounds(y.value,p);
  return b.ok?ok(b.value.fromInclusive):b;
};
export const fiscalYearEnd=(label:number,p:FiscalYearPolicy):Result<LocalDate,FiscalError>=>{
  const y=startYearForLabel(label,p);
  if (!y.ok) return y;
  const b=yearBounds(y.value,p);
  return b.ok?ok(b.value.endInclusive):b;
};
export const fiscalYearOf=(date:unknown,p:FiscalYearPolicy):Result<FiscalYearDecision,FiscalError>=>{
  if (!valid(p)) return err("invalid_fiscal_policy");
  const d=parseLocalDate(date);
  if (!d.ok) return d;
  const year=Number(d.value.slice(0,4)),m=month(year,p);
  if (!m.ok) return m;
  const start=boundary(m.value,0,p);
  if (!start.ok) return start;
  const b=yearBounds(d.value<start.value?year-1:year,p);
  if (!b.ok) return b;
  const {fromInclusive,toExclusive,endInclusive,labelYear}=b.value;
  return ok(Object.freeze({...policyDecision(p),basisDate:d.value,fromInclusive,toExclusive,endInclusive,labelYear}));
};
const periodOf=(date:unknown,p:FiscalYearPolicy,span:1|3):Result<FiscalPeriodDecision,FiscalError>=>{
  const y=fiscalYearOf(date,p);
  if (!y.ok) return y;
  const anchor=parseYearMonth(y.value.fromInclusive.slice(0,7));
  if (!anchor.ok) return anchor;
  for (let i=0;i<12;i+=span) {
    const from=boundary(anchor.value,i,p),to=boundary(anchor.value,i+span,p);
    if (!from.ok) return from;
    if (!to.ok) return to;
    if (from.value>=to.value) return err("invalid_fiscal_period");
    if (y.value.basisDate>=from.value && y.value.basisDate<to.value) {
      const end=addCalendarDays(to.value,-1);
      return end.ok?ok(Object.freeze({...y.value,period:i/span+1,periodFromInclusive:from.value,periodToExclusive:to.value,periodEndInclusive:end.value})):end;
    }
  }
  return err("invalid_fiscal_period");
};
export const fiscalQuarterOf=(date:unknown,p:FiscalYearPolicy)=>periodOf(date,p,3);
export const fiscalPeriodOf=(date:unknown,p:FiscalYearPolicy)=>periodOf(date,p,1);
