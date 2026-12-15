import { err, ok, type Result } from "../errors/result";

declare const localDateBrand: unique symbol;
export type LocalDate = string & { readonly [localDateBrand]: true };
export type LocalDateError = "invalid_local_date" | "invalid_day_delta" | "date_out_of_range";
const DAY = 86_400_000;
const ISO = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?![\s\S])/u;
const COMPACT = /^([0-9]{4})([0-9]{2})([0-9]{2})(?![\s\S])/u;
const utcDate = (year: number, month: number, day: number): Date => {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d;
};
export const parseLocalDate = (input: unknown): Result<LocalDate, LocalDateError> => {
  if (typeof input !== "string") return err("invalid_local_date");
  const m = ISO.exec(input);
  if (!m) return err("invalid_local_date");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = utcDate(y, mo, d);
  return y >= 1 && y <= 9999 && mo >= 1 && mo <= 12 && d >= 1 &&
    date.getUTCFullYear() === y && date.getUTCMonth() + 1 === mo && date.getUTCDate() === d
    ? ok(input as LocalDate) : err("invalid_local_date");
};
export const parseCompactLocalDate = (input: unknown): Result<LocalDate, LocalDateError> => {
  const m = typeof input === "string" ? COMPACT.exec(input) : null;
  return m ? parseLocalDate(m[1] + "-" + m[2] + "-" + m[3]) : err("invalid_local_date");
};
export const formatCompactLocalDate = (date: unknown): Result<string, LocalDateError> => {
  const p = parseLocalDate(date);
  return p.ok ? ok(p.value.replace(/-/gu, "")) : p;
};
const toUtc = (date: LocalDate): Date =>
  utcDate(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)));
const fromUtc = (d: Date): Result<LocalDate, LocalDateError> => {
  const y = d.getUTCFullYear();
  if (!Number.isFinite(y) || y < 1 || y > 9999) return err("date_out_of_range");
  return parseLocalDate(String(y).padStart(4, "0") + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"));
};
export const addCalendarDays = (date: unknown, delta: number): Result<LocalDate, LocalDateError> => {
  const p = parseLocalDate(date);
  if (!p.ok) return p;
  if (!Number.isSafeInteger(delta)) return err("invalid_day_delta");
  return fromUtc(new Date(toUtc(p.value).getTime() + delta * DAY));
};
export const calendarDayDistance = (from: unknown, to: unknown): Result<number, LocalDateError> => {
  const a = parseLocalDate(from), b = parseLocalDate(to);
  if (!a.ok) return a;
  if (!b.ok) return b;
  return ok((toUtc(b.value).getTime() - toUtc(a.value).getTime()) / DAY);
};
export const weekdayOf = (date: unknown): Result<number, LocalDateError> => {
  const p = parseLocalDate(date);
  return p.ok ? ok(toUtc(p.value).getUTCDay()) : p;
};
export const startOfMonth = (date: unknown): Result<LocalDate, LocalDateError> => {
  const p = parseLocalDate(date);
  return p.ok ? parseLocalDate(p.value.slice(0, 7) + "-01") : p;
};
export const endOfMonth = (date: unknown): Result<LocalDate, LocalDateError> => {
  const p = parseLocalDate(date);
  if (!p.ok) return p;
  const d = toUtc(p.value);
  return fromUtc(utcDate(d.getUTCFullYear(), d.getUTCMonth() + 2, 0));
};

declare const yearMonthBrand: unique symbol;
export type YearMonth = string & { readonly [yearMonthBrand]: true };
export type YearMonthError = LocalDateError | "invalid_year_month" | "invalid_month_delta" | "invalid_month_day" | "missing_month_day";
export const parseYearMonth = (input: unknown): Result<YearMonth, YearMonthError> =>
  typeof input === "string" && /^[0-9]{4}-[0-9]{2}(?![\s\S])/u.test(input) && parseLocalDate(input + "-01").ok
    ? ok(input as YearMonth) : err("invalid_year_month");
export const yearMonthOf = (date: unknown): Result<YearMonth, YearMonthError> => {
  const p = parseLocalDate(date);
  return p.ok ? parseYearMonth(p.value.slice(0,7)) : p;
};
export const addCalendarMonths = (month: unknown, delta: number): Result<YearMonth, YearMonthError> => {
  const p = parseYearMonth(month);
  if (!p.ok) return p;
  if (!Number.isSafeInteger(delta)) return err("invalid_month_delta");
  const index = (Number(p.value.slice(0,4))-1)*12 + Number(p.value.slice(5,7))-1 + delta;
  if (!Number.isSafeInteger(index) || index < 0 || index >= 9999*12) return err("date_out_of_range");
  return parseYearMonth(String(Math.floor(index/12)+1).padStart(4,"0")+"-"+String(index%12+1).padStart(2,"0"));
};
export const dateInMonth = (month: unknown, day: number, missing: "reject" | "month_end"): Result<LocalDate, YearMonthError> => {
  const p = parseYearMonth(month);
  if (!p.ok) return p;
  if (!Number.isInteger(day) || day<1 || day>31 || (missing!=="reject" && missing!=="month_end")) return err("invalid_month_day");
  const end = endOfMonth(p.value+"-01");
  if (!end.ok) return end;
  const max = Number(end.value.slice(8));
  if (day>max && missing==="reject") return err("missing_month_day");
  return parseLocalDate(p.value+"-"+String(Math.min(day,max)).padStart(2,"0"));
};
