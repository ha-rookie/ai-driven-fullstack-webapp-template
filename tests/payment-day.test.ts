import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw new Error(String(r.error));return r.value;};
const meta={key:"project",version:"v1",effectiveFrom:"2020-01-01"};
import { isScheduledPaymentDay,listScheduledPaymentDays,type PaymentDayPolicy } from "../src/shared/date/payment-day";
import { createBusinessCalendar,type DayPolicy } from "../src/shared/date/business-calendar";
const p:PaymentDayPolicy={...meta,daysOfMonth:[5,10,15,20,25],includeMonthEnd:true,businessDayAdjustment:"none"};
test("318 V10 opt-in custom days and nominal membership",()=>{
  const custom={...p,daysOfMonth:[7,19],includeMonthEnd:false};
  assert.deepEqual(value(listScheduledPaymentDays("2026-02",custom)).map(x=>x.adjustedDate),["2026-02-07","2026-02-19"]);
  assert.equal(value(isScheduledPaymentDay("2026-02-05",custom)),false);
  assert.equal(value(isScheduledPaymentDay("2026-02-07",custom)),true);
  assert.equal(listScheduledPaymentDays("2026-02",{...p,daysOfMonth:[5,5]}).ok,false);
  assert.deepEqual(value(listScheduledPaymentDays("2026-02",{...p,daysOfMonth:[31],includeMonthEnd:false})),[]);
});
test("318 V11 actual month end and nominal deduplication",()=>{
  for(const [month,end] of [["2026-02","28"],["2024-02","29"],["2026-04","30"],["2026-03","31"]]){
    const days=value(listScheduledPaymentDays(month,{...p,daysOfMonth:[28,29,30,31]}));
    assert.equal(days.at(-1)?.adjustedDate,month+"-"+end);
    assert.equal(days.at(-1)?.nominalDates.length,1);
  }
});
test("318 V12 grouped adjusted dates retain nominal identities and month spill",()=>{
  const closed:DayPolicy={businessDay:false,operatingDay:true,hours:null},open:DayPolicy={businessDay:true,operatingDay:false,hours:{kind:"full-day"}};
  const c=value(createBusinessCalendar({key:"c",version:"v",timezone:"Asia/Tokyo",weeklySchedule:[closed,open,open,open,open,open,closed]}));
  const previous={...p,daysOfMonth:[27,28],calendarKey:"c",businessDayAdjustment:"previous"} as const;
  const grouped=value(listScheduledPaymentDays("2026-02",previous,c));
  assert.equal(grouped.length,1);assert.equal(grouped[0].adjustedDate,"2026-02-27");
  assert.deepEqual(grouped[0].nominalDates,["2026-02-27","2026-02-28"]);
  assert.equal(grouped[0].adjustments[1].reason,"previous");
  assert.equal(grouped[0].calendarVersion,"v");assert.equal(Object.isFrozen(grouped[0].nominalDates),true);
  const next=value(listScheduledPaymentDays("2026-02",{...previous,businessDayAdjustment:"next"},c));
  assert.equal(next.at(-1)?.adjustedDate,"2026-03-02");
});
