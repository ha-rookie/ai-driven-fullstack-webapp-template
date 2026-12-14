import assert from "node:assert/strict";
import test from "node:test";
import { createJapanPublicHolidayProvider, diffHolidaySnapshots, fallbackAfterRetrievalFailure,
  JAPAN_HOLIDAY_SOURCE, toBusinessCalendarHolidaySnapshot, type HolidayDatasetVersion,
  type JapanPublicHoliday } from "../src/shared/date/japan-public-holiday";
import { createBusinessCalendar, type DayPolicy } from "../src/shared/date/business-calendar";
import type { Result } from "../src/shared/errors/result";
const value = <T,E>(r: Result<T,E>): T => { if (!r.ok) throw new Error(String(r.error)); return r.value; };
const metadata = (overrides: Partial<HolidayDatasetVersion> = {}): HolidayDatasetVersion => ({
  id: "fixture-v1", sourceUrl: JAPAN_HOLIDAY_SOURCE, retrievedAt: "2026-12-14T00:00:00.000Z",
  contentHash: "a".repeat(64), coverageFrom: "2026-05-01", coverageTo: "2026-05-10",
  provenance: "fixture", complete: true, verificationEvidence: "synthetic complete test interval", ...overrides,
});
const h = (date = "2026-05-06", nameOfficialJa = "休日"): JapanPublicHoliday => ({
  date, nameOfficialJa, kind: "substitute_holiday", status: "confirmed", classificationEvidence: "fixture: official table Art.3(2)",
});
const provider = (v = metadata(), holidays: readonly JapanPublicHoliday[] = [h()]) => value(createJapanPublicHolidayProvider(v, holidays));
test("V1/V8 versioned provider is independent, immutable and copies input", () => {
  const v = metadata(), records = [h()], p = provider(v, records);
  records[0] = h("2026-05-07");
  assert.equal(value(p.getHoliday("2026-05-06"))?.nameOfficialJa, "休日");
  assert.equal(value(p.getHoliday("2026-05-07")), null);
  assert.equal(p.datasetVersion().id, "fixture-v1");
  assert.equal(Object.isFrozen(p.datasetVersion()), true);
  assert.equal(Object.isFrozen(value(p.getHoliday("2026-05-06"))), true);
  assert.equal(Object.isFrozen(value(p.listHolidays("2026-05-01","2026-05-10"))), true);
});
test("V5/V7 estimated, malformed, duplicate and missing evidence rejected", () => {
  for (const rows of [[{ ...h(), status: "estimated" }], [h("2026-02-30")], [h(),h()], [h("2026-06-01")],
    [h("2026-05-06"," ")], [{ ...h(), classificationEvidence: undefined }], [{ ...h(), kind: "unknown" }]]) {
    assert.equal(createJapanPublicHolidayProvider(metadata(), rows as JapanPublicHoliday[]).ok, false);
  }
  for (const v of [metadata({contentHash:"bad"}),metadata({retrievedAt:"2026-02-30T00:00:00.000Z"}),
    metadata({sourceUrl:"https://example.com"}),metadata({verificationEvidence:""}),metadata({coverageTo:"2127-01-01"})]) {
    assert.equal(createJapanPublicHolidayProvider(v,[h()]).ok,false);
  }
});
test("V10 incomplete and out-of-coverage dates never become negative facts", () => {
  const p = provider(metadata({complete:false}));
  assert.equal(value(p.getHoliday("2026-05-06"))?.kind,"substitute_holiday");
  assert.deepEqual(p.getHoliday("2026-05-07"), {ok:false,error:"incomplete_coverage"});
  assert.deepEqual(p.getHoliday("2026-05-11"), {ok:false,error:"outside_coverage"});
  assert.equal(p.listHolidays("2026-05-01","2026-05-10").ok,false);
  assert.equal(provider().listHolidays("2026-05-10","2026-05-01").ok,false);
  assert.equal(provider().listHolidays("1900-01-01","2100-01-01").ok,false);
});
test("V9 caller-selected verified old snapshot only; synthetic attestation, not actual official bytes", () => {
  const fixture = provider();
  assert.equal(fallbackAfterRetrievalFailure(fixture,"2026-05-01","2026-05-10").ok,false);
  const old = provider(metadata({provenance:"official-verified",verificationEvidence:"synthetic trusted-caller attestation in test"}));
  assert.equal(value(fallbackAfterRetrievalFailure(old,"2026-05-01","2026-05-10")),old);
  assert.equal(fallbackAfterRetrievalFailure(old,"2026-05-01","2026-05-11").ok,false);
  assert.equal(fallbackAfterRetrievalFailure(provider(metadata({provenance:"official-verified",complete:false})),"2026-05-01","2026-05-10").ok,false);
});
test("V8 snapshot diff preserves prior facts and treats date change as add/remove", () => {
  const old = provider(metadata(),[h(),h("2026-05-04","旧名称")]);
  const newer = provider(metadata({id:"v2",contentHash:"b".repeat(64)}),[h("2026-05-07"),h("2026-05-04","新名称")]);
  const d = value(diffHolidaySnapshots(old,newer,"2026-05-01","2026-05-10"));
  assert.deepEqual(d.added.map(x=>x.date),["2026-05-07"]);
  assert.deepEqual(d.removed.map(x=>x.date),["2026-05-06"]);
  assert.equal(d.changed[0].before.nameOfficialJa,"旧名称");
  assert.equal(d.changed[0].after.nameOfficialJa,"新名称");
  assert.equal(value(old.getHoliday("2026-05-06"))?.nameOfficialJa,"休日");
  assert.equal(diffHolidaySnapshots(old,newer,"2026-05-01","2026-05-11").ok,false);
});
test("V2/V11 same holiday fact, independent corporate/store policy, exception and version", () => {
  const p = provider();
  const a = value(toBusinessCalendarHolidaySnapshot(p,"2026-05-01","2026-05-10",{closeBusinessOnHoliday:true,closeOperatingOnHoliday:true},"fixture-test"));
  const b = value(toBusinessCalendarHolidaySnapshot(p,"2026-05-01","2026-05-10",{closeBusinessOnHoliday:false,closeOperatingOnHoliday:false},"fixture-test"));
  assert.equal(a.datasetVersion,"fixture-v1");
  assert.equal(Object.keys(a.snapshot.facts).length,10);
  assert.equal(a.snapshot.facts["2026-05-06"],"holiday");
  assert.equal(a.snapshot.facts["2026-05-07"],"not-holiday");
  const day: DayPolicy = {businessDay:true,operatingDay:true,hours:{kind:"full-day"}};
  const base = {key:"calendar",version:a.datasetVersion,timezone:"Asia/Tokyo",weeklySchedule:Array<DayPolicy>(7).fill(day)};
  const corporate = value(createBusinessCalendar({...base,holidaySnapshot:a.snapshot}));
  const store = value(createBusinessCalendar({...base,holidaySnapshot:b.snapshot}));
  assert.equal(value(corporate.isBusinessDay("2026-05-06")),false);
  assert.equal(value(corporate.isOperatingDay("2026-05-06")),false);
  assert.equal(value(store.isBusinessDay("2026-05-06")),true);
  assert.equal(value(store.isOperatingDay("2026-05-06")),true);
  const exception = value(createBusinessCalendar({...base,holidaySnapshot:a.snapshot,exceptions:[{date:"2026-05-06",policy:day}]}));
  assert.equal(value(exception.isBusinessDay("2026-05-06")),true);
  assert.equal(corporate.isBusinessDay("2026-05-11").ok,false);
  assert.equal(toBusinessCalendarHolidaySnapshot(p,"2026-05-01","2026-05-10",a.snapshot,"official-use").ok,false);
  assert.equal(toBusinessCalendarHolidaySnapshot(p,"2026-05-01","2026-05-11",a.snapshot,"fixture-test").ok,false);
});
