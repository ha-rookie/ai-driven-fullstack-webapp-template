import assert from "node:assert/strict";
import test from "node:test";
import { createBusinessCalendar, BUSINESS_CALENDAR_SEARCH_LIMIT, type BusinessCalendarDefinition, type DayPolicy } from "../src/shared/date/business-calendar";
import { createFixedClock } from "../src/shared/runtime/clock";
import type { Result } from "../src/shared/errors/result";

const value = <T, E>(r: Result<T, E>): T => {
  if (!r.ok) throw new Error(String(r.error));
  return r.value;
};
const closed: DayPolicy = { businessDay: false, operatingDay: false, hours: null };
const open: DayPolicy = { businessDay: true, operatingDay: true, hours: { kind: "interval", start: "09:00", end: "18:00", crossMidnight: false } };
const night: DayPolicy = { businessDay: true, operatingDay: false, hours: { kind: "interval", start: "18:00", end: "02:00", crossMidnight: true } };
const def = (extra: Partial<BusinessCalendarDefinition> = {}): BusinessCalendarDefinition => ({
  key: "store", version: "v1", timezone: "Asia/Tokyo", weeklySchedule: [closed, open, open, open, open, open, closed],
  businessDayBoundary: "05:00", ...extra,
});
const cal = (extra: Partial<BusinessCalendarDefinition> = {}) => value(createBusinessCalendar(def(extra)));
test("V1–3/11 civil day, business date, business and operating day are distinct; explicit zone, fixed instant", () => {
  const c = cal({ weeklySchedule: Array<DayPolicy>(7).fill(night) });
  assert.equal(value(c.isBusinessDay("2026-10-04")), true);
  assert.equal(value(c.isOperatingDay("2026-10-04")), false);
  const fixed = createFixedClock("2026-10-04T19:59:59Z");
  assert.deepEqual(value(c.resolveBusinessDate(fixed.now())), { calendarKey: "store", calendarVersion: "v1", timezone: "Asia/Tokyo", calendarDate: "2026-10-05", businessDate: "2026-10-04" });
  assert.equal(value(c.resolveBusinessDate("2026-10-05T05:00:00+09:00")).businessDate, "2026-10-05");
  assert.equal(value(cal({ timezone: "UTC" }).resolveBusinessDate(fixed.now())).calendarDate, "2026-10-04");
});
test("V4–6 weekly schedule is not fixed weekends; complete exceptions take precedence", () => {
  const c = cal({ weeklySchedule: [open, closed, open, open, open, open, open], exceptions: [
    { date: "2026-10-04", policy: closed }, { date: "2026-10-05", policy: night },
  ] });
  assert.equal(value(c.isBusinessDay("2026-10-10")), true);
  assert.equal(value(c.isBusinessDay("2026-10-12")), false);
  assert.equal(value(c.isBusinessDay("2026-10-04")), false);
  assert.equal(value(c.isBusinessDay("2026-10-05")), true);
  assert.equal(value(c.isOperatingDay("2026-10-05")), false);
  assert.equal(createBusinessCalendar(def({ exceptions: [{ date: "2026-10-05", policy: open }, { date: "2026-10-05", policy: closed }] })).ok, false);
});
test("V7 deterministic next previous add, positive negative zero and exceptions", () => {
  const c = cal({ exceptions: [{ date: "2026-10-05", policy: closed }] });
  assert.equal(value(c.nextBusinessDay("2026-10-02")), "2026-10-06");
  assert.equal(value(c.previousBusinessDay("2026-10-06")), "2026-10-02");
  assert.equal(value(c.addBusinessDays("2026-10-02", 3)), "2026-10-08");
  assert.equal(value(c.addBusinessDays("2026-10-08", -3)), "2026-10-02");
  assert.equal(value(c.addBusinessDays("2026-10-03", 0)), "2026-10-03");
  assert.equal(c.addBusinessDays("2026-10-02", 1.2).ok, false);
});
test("V8 explicit count edges, same date, reverse and invalid inputs", () => {
  const c = cal(), a = "2026-10-02", b = "2026-10-05";
  for (const [includeFrom, includeTo, expected] of [[true,true,2],[true,false,1],[false,true,1],[false,false,0]] as const) {
    assert.equal(value(c.countBusinessDays(a, b, { includeFrom, includeTo })), expected);
    assert.equal(value(c.countBusinessDays(a, a, { includeFrom, includeTo })), includeFrom && includeTo ? 1 : 0);
  }
  assert.equal(c.countBusinessDays(b, a, { includeFrom: true, includeTo: true }).ok, false);
  assert.equal(c.countBusinessDays(a, b, {} as { includeFrom: boolean; includeTo: boolean }).ok, false);
});
test("V9 calendar month end differs from business and operating month end", () => {
  const c = cal({ exceptions: [{ date: "2026-10-30", policy: { ...closed, operatingDay: true } }] });
  assert.equal(value(c.lastBusinessDayOfMonth("2026-10-01")), "2026-10-29");
  assert.equal(value(c.lastOperatingDayOfMonth("2026-10-01")), "2026-10-30");
  const none = cal({ weeklySchedule: Array<DayPolicy>(7).fill(closed) });
  assert.deepEqual(none.lastBusinessDayOfMonth("2026-10-01"), { ok: false, error: "no_qualifying_day" });
  assert.deepEqual(none.lastOperatingDayOfMonth("2026-10-01"), { ok: false, error: "no_qualifying_day" });
});
test("V10 cross-midnight, half-open seconds, start-day exceptions, full-day and overlap", () => {
  const c = cal({ weeklySchedule: Array<DayPolicy>(7).fill(night), exceptions: [{ date: "2026-10-05", policy: closed }] });
  for (const t of ["2026-10-04T18:00:00+09:00", "2026-10-05T01:59:59.999+09:00"]) assert.equal(value(c.isWithinBusinessHours(t)), true);
  for (const t of ["2026-10-04T17:59:59+09:00", "2026-10-05T02:00:00+09:00", "2026-10-06T01:30:00+09:00"]) assert.equal(value(c.isWithinBusinessHours(t)), false);
  assert.equal(value(c.resolveBusinessDate("2026-10-05T03:00:00+09:00")).businessDate, "2026-10-04");
  const full = cal({ weeklySchedule: Array<DayPolicy>(7).fill({ ...open, hours: { kind: "full-day" } }), exceptions: [{ date: "2026-10-04", policy: night }] });
  assert.equal(value(full.isWithinBusinessHours("2026-10-05T00:00:00+09:00")), true);
  assert.equal(value(full.isWithinBusinessHours("2026-10-05T23:59:59+09:00")), true);
});
test("V2/10/11 DST spring gap and autumn repeated wall time evaluated from instants", () => {
  const c = cal({ timezone: "America/New_York", weeklySchedule: Array<DayPolicy>(7).fill({ ...open, hours: { kind: "interval", start: "01:00", end: "02:00", crossMidnight: false } }) });
  assert.equal(value(c.isWithinBusinessHours("2026-11-01T05:30:00Z")), true);
  assert.equal(value(c.isWithinBusinessHours("2026-11-01T06:30:00Z")), true);
  assert.equal(value(c.isWithinBusinessHours("2026-03-08T06:59:59Z")), true);
  assert.equal(value(c.isWithinBusinessHours("2026-03-08T07:00:00Z")), false);
  assert.equal(value(c.resolveBusinessDate("2026-11-01T06:30:00Z")).businessDate, "2026-10-31");
  assert.equal(c.resolveBusinessDate("2026-03-08T02:30:00").ok, false);
});
test("V12 immutable snapshot and explicit version: previous decision not changed", () => {
  const week = Array<DayPolicy>(7).fill(open);
  const exceptions = [{ date: "2026-10-05", policy: night }];
  const c = cal({ weeklySchedule: week, exceptions });
  const old = value(c.resolveBusinessDate("2026-10-05T12:00:00Z"));
  week[1] = closed; exceptions[0] = { date: "2026-10-05", policy: closed };
  assert.equal(value(c.isBusinessDay("2026-10-05")), true);
  const newer = cal({ version: "v2", weeklySchedule: week, exceptions, businessDayBoundary: "23:00" });
  assert.equal(value(newer.isBusinessDay("2026-10-05")), false);
  assert.equal(value(newer.resolveBusinessDate("2026-10-05T12:00:00Z")).businessDate, "2026-10-04");
  assert.equal(old.calendarVersion, "v1");
  assert.equal(old.businessDate, "2026-10-05");
});
test("invalid config, instant, effective boundary and bounded search fail closed", () => {
  for (const bad of [{ timezone: "+09:00" }, { timezone: "Mars/Olympus" }, { businessDayBoundary: "24:00" }, { key: "" }, { weeklySchedule: [open] },
    { effectiveFrom: "2026-12-01", effectiveTo: "2026-01-01" },
    { weeklySchedule: Array<DayPolicy>(7).fill({ ...open, hours: { kind: "interval", start: "18:00", end: "02:00", crossMidnight: false } }) }]) {
    assert.equal(createBusinessCalendar(def(bad)).ok, false);
  }
  const c = cal({ effectiveFrom: "2026-10-01", effectiveTo: "2026-10-31" });
  for (const instant of ["2026-02-30T00:00:00Z", "2026-10-01T24:00:00Z", "2026-10-01T00:00:60Z", "2026-10-01T00:00:00+99:00", "2026-10-01T00:00:00Z\n", new Date(NaN)]) assert.equal(c.resolveBusinessDate(instant).ok, false);
  assert.deepEqual(c.resolveBusinessDate("2026-10-01T01:00:00+09:00"), { ok: false, error: "outside_effective_range" });
  assert.equal(c.nextBusinessDay("2026-10-30").ok, false);
  assert.equal(c.addBusinessDays("2026-10-01", BUSINESS_CALENDAR_SEARCH_LIMIT + 1).ok, false);
  assert.equal(cal().countBusinessDays("1900-01-01", "2100-01-01", { includeFrom: true, includeTo: true }).ok, false);
  const none = cal({ weeklySchedule: Array<DayPolicy>(7).fill(closed) });
  assert.deepEqual(none.nextBusinessDay("2026-10-01"), { ok: false, error: "search_limit" });
});
test("holiday facts are explicit and copied, missing/unknown do not become non-holiday", () => {
  const facts = { "2026-10-05": "holiday", "2026-10-06": "not-holiday", "2026-10-07": "unknown" } as const;
  const c = cal({ holidaySnapshot: { facts, closeBusinessOnHoliday: true, closeOperatingOnHoliday: false },
    exceptions: [{ date: "2026-10-08", policy: open }] });
  assert.equal(value(c.isBusinessDay("2026-10-05")), false);
  assert.equal(value(c.isOperatingDay("2026-10-05")), true);
  assert.equal(value(c.isBusinessDay("2026-10-06")), true);
  assert.deepEqual(c.isBusinessDay("2026-10-07"), { ok: false, error: "unknown_holiday" });
  assert.deepEqual(c.isBusinessDay("2026-10-09"), { ok: false, error: "unknown_holiday" });
  assert.equal(value(c.isBusinessDay("2026-10-08")), true);
});
