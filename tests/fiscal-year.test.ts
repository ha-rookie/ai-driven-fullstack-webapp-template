import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw new Error(String(r.error));return r.value;};
const meta={key:"project",version:"v1",effectiveFrom:"2020-01-01"};
import { fiscalYearOf,fiscalYearStart,fiscalYearEnd,fiscalQuarterOf,fiscalPeriodOf,type FiscalYearPolicy } from "../src/shared/date/fiscal-year";
const p:FiscalYearPolicy={...meta,startMonth:4,startDay:1,labelPolicy:"start_year"};
test("318 V4 arbitrary fiscal start and strict yearly anchor",()=>{
  assert.equal(value(fiscalYearOf("2026-03-31",p)).labelYear,2025);
  assert.equal(value(fiscalYearOf("2026-04-01",p)).labelYear,2026);
  assert.equal(value(fiscalYearOf("2026-08-31",{...p,startMonth:9})).labelYear,2025);
  assert.equal(value(fiscalYearOf("2026-10-14",{...p,startMonth:10,startDay:15})).labelYear,2025);
  assert.equal(fiscalYearOf("2026-03-01",{...p,startMonth:2,startDay:29}).ok,false);
  assert.equal(fiscalYearOf("0001-01-01",p).ok,false);
  assert.equal(fiscalYearOf("9999-12-31",p).ok,false);
});
test("318 V5 label semantics reverse mapping and January start",()=>{
  const q={...p,labelPolicy:"end_year"} as const;
  assert.equal(value(fiscalYearOf("2026-04-01",q)).labelYear,2027);
  assert.equal(value(fiscalYearStart(2027,q)),"2026-04-01");
  assert.equal(value(fiscalYearEnd(2027,q)),"2027-03-31");
  assert.equal(value(fiscalYearStart(2026,p)),"2026-04-01");
  assert.equal(value(fiscalYearOf("2026-01-01",{...q,startMonth:1})).labelYear,2026);
  assert.equal(value(fiscalYearStart(2026,{...q,startMonth:1})),"2026-01-01");
  assert.equal(fiscalYearStart(0,p).ok,false);
});
test("318 V6 fiscal quarters and month periods use original anchor",()=>{
  const q=value(fiscalQuarterOf("2027-01-01",p));
  assert.equal(q.period,4);assert.equal(q.labelYear,2026);assert.equal(q.periodToExclusive,"2027-04-01");
  const anchored={...p,startMonth:1,startDay:31};
  assert.equal(value(fiscalQuarterOf("2026-04-30",anchored)).periodFromInclusive,"2026-04-30");
  assert.equal(value(fiscalQuarterOf("2026-07-31",anchored)).periodFromInclusive,"2026-07-31");
  const m=value(fiscalPeriodOf("2024-02-29",anchored));
  assert.equal(m.periodFromInclusive,"2024-02-29");assert.equal(m.periodToExclusive,"2024-03-31");
});
