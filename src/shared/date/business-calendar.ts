import { err, ok, type Result } from "../errors/result";
import { addCalendarDays, calendarDayDistance, endOfMonth, parseLocalDate, weekdayOf, type LocalDate, type LocalDateError } from "./local-date";

export type CalendarError = LocalDateError | "invalid_calendar" | "invalid_instant" |
  "outside_effective_range" | "unknown_holiday" | "search_limit" | "no_qualifying_day" | "invalid_count_range";
export type Hours = { readonly kind: "full-day" } | {
  readonly kind: "interval"; readonly start: string; readonly end: string; readonly crossMidnight: boolean;
};
export interface DayPolicy {
  readonly businessDay: boolean;
  readonly operatingDay: boolean;
  readonly hours: Hours | null;
}
export interface DateException { readonly date: string; readonly policy: DayPolicy }
export type HolidayFact = "holiday" | "not-holiday" | "unknown";
export interface HolidaySnapshot {
  readonly facts: Readonly<Record<string, HolidayFact>>;
  readonly closeBusinessOnHoliday: boolean;
  readonly closeOperatingOnHoliday: boolean;
}
export interface BusinessCalendarDefinition {
  readonly key: string; readonly version: string; readonly timezone: string;
  /** Sunday=0 through Saturday=6. */
  readonly weeklySchedule: readonly DayPolicy[];
  readonly businessDayBoundary?: string;
  readonly exceptions?: readonly DateException[];
  readonly effectiveFrom?: string;
  readonly effectiveTo?: string;
  readonly holidaySnapshot?: HolidaySnapshot;
}
export interface BusinessDateDecision {
  readonly calendarKey: string; readonly calendarVersion: string; readonly timezone: string;
  readonly calendarDate: LocalDate; readonly businessDate: LocalDate;
}
export interface CountBoundary { readonly includeFrom: boolean; readonly includeTo: boolean }
export interface BusinessCalendar {
  readonly key: string; readonly version: string; readonly timezone: string;
  isBusinessDay(date: string): Result<boolean, CalendarError>;
  isOperatingDay(date: string): Result<boolean, CalendarError>;
  nextBusinessDay(date: string): Result<LocalDate, CalendarError>;
  previousBusinessDay(date: string): Result<LocalDate, CalendarError>;
  addBusinessDays(date: string, amount: number): Result<LocalDate, CalendarError>;
  countBusinessDays(from: string, to: string, boundary: CountBoundary): Result<number, CalendarError>;
  lastBusinessDayOfMonth(date: string): Result<LocalDate, CalendarError>;
  lastOperatingDayOfMonth(date: string): Result<LocalDate, CalendarError>;
  resolveBusinessDate(instant: Date | string): Result<BusinessDateDecision, CalendarError>;
  isWithinBusinessHours(instant: Date | string): Result<boolean, CalendarError>;
}
export const BUSINESS_CALENDAR_SEARCH_LIMIT = 36_600;
const LIMIT = BUSINESS_CALENDAR_SEARCH_LIMIT;
const TIME = /^([0-9]{2}):([0-9]{2})(?![\s\S])/u;
const minutes = (value: unknown): number | null => {
  const m = typeof value === "string" ? TIME.exec(value) : null;
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
type ParsedHours = { start: number; end: number; cross: boolean };
type ParsedDay = { businessDay: boolean; operatingDay: boolean; hours: ParsedHours | null };
const parseDay = (v: unknown): Result<ParsedDay, CalendarError> => {
  if (!record(v) || typeof v.businessDay !== "boolean" || typeof v.operatingDay !== "boolean") return err("invalid_calendar");
  let hours: ParsedHours | null = null;
  if (v.hours !== null) {
    if (!v.businessDay || !record(v.hours)) return err("invalid_calendar");
    if (v.hours.kind === "full-day") hours = { start: 0, end: 1440, cross: false };
    else if (v.hours.kind === "interval" && typeof v.hours.crossMidnight === "boolean") {
      const start = minutes(v.hours.start), end = minutes(v.hours.end), cross = v.hours.crossMidnight;
      if (start === null || end === null || (cross ? start <= end : start >= end)) return err("invalid_calendar");
      hours = { start, end, cross };
    } else return err("invalid_calendar");
  }
  return ok({ businessDay: v.businessDay, operatingDay: v.operatingDay, hours });
};
const INSTANT = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,3})?(Z|[+-][0-9]{2}:[0-9]{2})(?![\s\S])/u;
const parseInstant = (input: unknown): Result<Date, CalendarError> => {
  if (input instanceof Date) return Number.isFinite(input.getTime()) ? ok(new Date(input.getTime())) : err("invalid_instant");
  const m = typeof input === "string" ? INSTANT.exec(input) : null;
  if (!m || !parseLocalDate(m[1]).ok || Number(m[2]) >= 24 || Number(m[3]) >= 60 || Number(m[4]) >= 60 ||
      (m[5] !== "Z" && minutes(m[5].slice(1)) === null)) return err("invalid_instant");
  const d = new Date(input as string);
  return Number.isFinite(d.getTime()) ? ok(d) : err("invalid_instant");
};

export const createBusinessCalendar = (definition: BusinessCalendarDefinition): Result<BusinessCalendar, CalendarError> => {
  if (!record(definition) || typeof definition.key !== "string" || !definition.key.trim() ||
      typeof definition.version !== "string" || !definition.version.trim() ||
      typeof definition.timezone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]*(?![\s\S])/u.test(definition.timezone) ||
      !Array.isArray(definition.weeklySchedule) || definition.weeklySchedule.length !== 7) return err("invalid_calendar");
  const key = definition.key, version = definition.version, timezone = definition.timezone;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, calendar: "gregory", numberingSystem: "latn",
      era: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  } catch { return err("invalid_calendar"); }
  const boundary = minutes(definition.businessDayBoundary === undefined ? "00:00" : definition.businessDayBoundary);
  if (boundary === null) return err("invalid_calendar");
  const weekly: ParsedDay[] = [];
  for (const d of definition.weeklySchedule) {
    const p = parseDay(d);
    if (!p.ok) return p;
    weekly.push(p.value);
  }
  const from = definition.effectiveFrom === undefined ? ok(undefined) : parseLocalDate(definition.effectiveFrom);
  const to = definition.effectiveTo === undefined ? ok(undefined) : parseLocalDate(definition.effectiveTo);
  if (!from.ok || !to.ok || (from.value && to.value && from.value > to.value)) return err("invalid_calendar");
  const effective = (d: LocalDate): boolean => (!from.value || d >= from.value) && (!to.value || d <= to.value);
  const overrides = new Map<LocalDate, ParsedDay>();
  if (definition.exceptions !== undefined && !Array.isArray(definition.exceptions)) return err("invalid_calendar");
  for (const e of definition.exceptions ?? []) {
    if (!record(e)) return err("invalid_calendar");
    const date = parseLocalDate(e.date), day = parseDay(e.policy);
    if (!date.ok || !day.ok || !effective(date.value) || overrides.has(date.value)) return err("invalid_calendar");
    overrides.set(date.value, day.value);
  }
  let holiday: { facts: Map<string, HolidayFact>; business: boolean; operating: boolean } | undefined;
  const snapshot = definition.holidaySnapshot;
  if (snapshot !== undefined) {
    if (!record(snapshot) || !record(snapshot.facts) || typeof snapshot.closeBusinessOnHoliday !== "boolean" ||
        typeof snapshot.closeOperatingOnHoliday !== "boolean") return err("invalid_calendar");
    const facts = new Map<string, HolidayFact>();
    for (const [date, fact] of Object.entries(snapshot.facts)) {
      if (!parseLocalDate(date).ok || (fact !== "holiday" && fact !== "not-holiday" && fact !== "unknown")) return err("invalid_calendar");
      facts.set(date, fact);
    }
    holiday = { facts, business: snapshot.closeBusinessOnHoliday, operating: snapshot.closeOperatingOnHoliday };
  }
  const valid = (date: unknown): Result<LocalDate, CalendarError> => {
    const p = parseLocalDate(date);
    return !p.ok ? p : effective(p.value) ? p : err("outside_effective_range");
  };
  const dayFor = (date: LocalDate): Result<ParsedDay, CalendarError> => {
    if (!effective(date)) return err("outside_effective_range");
    const override = overrides.get(date);
    if (override) return ok(override);
    const w = weekdayOf(date);
    if (!w.ok) return w;
    const policy = weekly[w.value];
    if (!holiday) return ok(policy);
    const fact = holiday.facts.get(date);
    if (!fact || fact === "unknown") return err("unknown_holiday");
    if (fact === "not-holiday") return ok(policy);
    return ok({ businessDay: policy.businessDay && !holiday.business,
      operatingDay: policy.operatingDay && !holiday.operating, hours: holiday.business ? null : policy.hours });
  };
  const isDay = (date: string, kind: "businessDay" | "operatingDay"): Result<boolean, CalendarError> => {
    const p = valid(date);
    if (!p.ok) return p;
    const d = dayFor(p.value);
    return d.ok ? ok(d.value[kind]) : d;
  };
  const add = (date: string, amount: number): Result<LocalDate, CalendarError> => {
    const p = valid(date);
    if (!p.ok) return p;
    if (!Number.isSafeInteger(amount)) return err("invalid_day_delta");
    if (Math.abs(amount) > LIMIT) return err("search_limit");
    if (amount === 0) return p;
    let cursor = p.value, left = Math.abs(amount);
    for (let i = 0; i < LIMIT; i++) {
      const next = addCalendarDays(cursor, Math.sign(amount));
      if (!next.ok) return next;
      cursor = next.value;
      const policy = dayFor(cursor);
      if (!policy.ok) return policy;
      if (policy.value.businessDay && --left === 0) return ok(cursor);
    }
    return err("search_limit");
  };
  const count = (fromDate: string, toDate: string, edges: CountBoundary): Result<number, CalendarError> => {
    const a = valid(fromDate), b = valid(toDate);
    if (!a.ok) return a;
    if (!b.ok) return b;
    if (!record(edges) || typeof edges.includeFrom !== "boolean" || typeof edges.includeTo !== "boolean" || a.value > b.value) return err("invalid_count_range");
    const distance = calendarDayDistance(a.value, b.value);
    if (!distance.ok) return distance;
    if (distance.value + 1 > LIMIT) return err("search_limit");
    let result = 0, cursor = a.value;
    for (let i = 0; i <= distance.value; i++) {
      if ((i !== 0 || edges.includeFrom) && (i !== distance.value || edges.includeTo)) {
        const d = dayFor(cursor);
        if (!d.ok) return d;
        if (d.value.businessDay) result++;
      }
      if (i < distance.value) {
        const n = addCalendarDays(cursor, 1);
        if (!n.ok) return n;
        cursor = n.value;
      }
    }
    return ok(result);
  };
  const lastOfMonth = (date: string, kind: "businessDay" | "operatingDay"): Result<LocalDate, CalendarError> => {
    const p = valid(date);
    if (!p.ok) return p;
    const end = endOfMonth(p.value);
    if (!end.ok) return end;
    let cursor = end.value;
    for (let i = 0; i < 31 && cursor.slice(0, 7) === p.value.slice(0, 7); i++) {
      const d = dayFor(cursor);
      if (!d.ok) return d;
      if (d.value[kind]) return ok(cursor);
      if (cursor.endsWith("-01")) break;
      const previous = addCalendarDays(cursor, -1);
      if (!previous.ok) return previous;
      cursor = previous.value;
    }
    return err("no_qualifying_day");
  };
  const wall = (instant: Date | string): Result<{ date: LocalDate; minute: number }, CalendarError> => {
    const parsed = parseInstant(instant);
    if (!parsed.ok) return parsed;
    const parts = new Map(formatter.formatToParts(parsed.value).map(p => [p.type, p.value]));
    if (parts.get("era") !== "AD") return err("date_out_of_range");
    const date = parseLocalDate((parts.get("year") ?? "").padStart(4, "0") + "-" + parts.get("month") + "-" + parts.get("day"));
    const minute = minutes(parts.get("hour") + ":" + parts.get("minute"));
    if (!date.ok || minute === null) return err("date_out_of_range");
    if (!effective(date.value)) return err("outside_effective_range");
    return ok({ date: date.value, minute });
  };
  const resolveBusinessDate = (instant: Date | string): Result<BusinessDateDecision, CalendarError> => {
    const w = wall(instant);
    if (!w.ok) return w;
    const date = w.value.minute < boundary ? addCalendarDays(w.value.date, -1) : ok(w.value.date);
    if (!date.ok) return date;
    if (!effective(date.value)) return err("outside_effective_range");
    return ok({ calendarKey: key, calendarVersion: version, timezone, calendarDate: w.value.date, businessDate: date.value });
  };
  const withinHours = (instant: Date | string): Result<boolean, CalendarError> => {
    const w = wall(instant);
    if (!w.ok) return w;
    const d = dayFor(w.value.date);
    if (!d.ok) return d;
    const h = d.value.hours, t = w.value.minute;
    if (h && t >= h.start && (h.cross || t < h.end)) return ok(true);
    // Only a cross-midnight interval may spill from yesterday. Avoid looking at
    // an out-of-range or unknown day if no configured interval can reach t.
    const possibleSpill = [...weekly, ...overrides.values()].some(p => p.hours?.cross && t < p.hours.end);
    if (!possibleSpill) return ok(false);
    const previous = addCalendarDays(w.value.date, -1);
    if (!previous.ok) return previous;
    const prior = dayFor(previous.value);
    if (!prior.ok) return prior;
    const ph = prior.value.hours;
    return ok(!!ph && ph.cross && t < ph.end);
  };
  return ok({ key, version, timezone, isBusinessDay: d => isDay(d, "businessDay"), isOperatingDay: d => isDay(d, "operatingDay"),
    nextBusinessDay: d => add(d, 1), previousBusinessDay: d => add(d, -1), addBusinessDays: add,
    countBusinessDays: count, lastBusinessDayOfMonth: d => lastOfMonth(d, "businessDay"),
    lastOperatingDayOfMonth: d => lastOfMonth(d, "operatingDay"), resolveBusinessDate, isWithinBusinessHours: withinHours });
};
