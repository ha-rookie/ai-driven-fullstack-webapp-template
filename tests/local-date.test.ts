import assert from "node:assert/strict";
import test from "node:test";
import { parseYearMonth, yearMonthOf, addCalendarMonths, dateInMonth, addCalendarDays, calendarDayDistance, endOfMonth, formatCompactLocalDate, parseCompactLocalDate, parseLocalDate, startOfMonth, weekdayOf } from "../src/shared/date/local-date";

test("strict Gregorian date including low years, leap and invalid input", () => {
  for (const d of ["0001-01-01", "0099-12-31", "2000-02-29", "2024-02-29", "9999-12-31"]) assert.deepEqual(parseLocalDate(d), { ok: true, value: d });
  for (const d of ["0000-01-01", "1900-02-29", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-01", "2026-01-00", "2026-1-01", "2026-01-01\n", " 2026-01-01", "２０２６-01-01", 20260101, null]) assert.equal(parseLocalDate(d).ok, false);
});
test("compact format is strict and technical only", () => {
  assert.deepEqual(parseCompactLocalDate("20240229"), { ok: true, value: "2024-02-29" });
  assert.deepEqual(formatCompactLocalDate("0001-01-01"), { ok: true, value: "00010101" });
  for (const d of ["20260230", "20260101\n", "2026-01-01", "2026011"]) assert.equal(parseCompactLocalDate(d).ok, false);
  assert.equal(formatCompactLocalDate("2026-02-30").ok, false);
});
test("civil arithmetic avoids timezone and year 0-99 coercion", () => {
  assert.deepEqual(addCalendarDays("0099-12-31", 1), { ok: true, value: "0100-01-01" });
  assert.deepEqual(addCalendarDays("2024-03-01", -1), { ok: true, value: "2024-02-29" });
  assert.deepEqual(calendarDayDistance("2024-02-28", "2024-03-01"), { ok: true, value: 2 });
  assert.deepEqual(weekdayOf("2026-10-02"), { ok: true, value: 5 });
  for (const n of [1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER]) assert.equal(addCalendarDays("2026-01-01", n).ok, false);
  assert.equal(addCalendarDays("0001-01-01", -1).ok, false);
  assert.equal(addCalendarDays("9999-12-31", 1).ok, false);
});
test("month boundaries include leap and maximum year", () => {
  assert.deepEqual(startOfMonth("2026-10-31"), { ok: true, value: "2026-10-01" });
  assert.deepEqual(endOfMonth("2024-02-01"), { ok: true, value: "2024-02-29" });
  assert.deepEqual(endOfMonth("9999-12-01"), { ok: true, value: "9999-12-31" });
});

test("318 A strict YearMonth and month arithmetic",()=>{
  assert.deepEqual(parseYearMonth("0001-01"),{ok:true,value:"0001-01"});
  assert.deepEqual(yearMonthOf("2024-02-29"),{ok:true,value:"2024-02"});
  assert.deepEqual(addCalendarMonths("0099-12",1),{ok:true,value:"0100-01"});
  assert.deepEqual(addCalendarMonths("2026-01",-1),{ok:true,value:"2025-12"});
  for(const m of ["0000-01","2026-1","2026-13","2026-02\n"," 2026-02"]) assert.equal(parseYearMonth(m).ok,false);
  for(const [m,d] of [["0001-01",-1],["9999-12",1],["2026-01",1.5],["2026-01",Number.MAX_SAFE_INTEGER]] as const) assert.equal(addCalendarMonths(m,d).ok,false);
});
test("318 A month day explicit reject or clamp",()=>{
  assert.deepEqual(dateInMonth("2024-02",31,"month_end"),{ok:true,value:"2024-02-29"});
  assert.deepEqual(dateInMonth("2026-02",31,"month_end"),{ok:true,value:"2026-02-28"});
  assert.equal(dateInMonth("2026-02",31,"reject").ok,false);
  assert.equal(dateInMonth("2026-02",0,"month_end").ok,false);
  assert.deepEqual(dateInMonth("9999-12",31,"reject"),{ok:true,value:"9999-12-31"});
});
