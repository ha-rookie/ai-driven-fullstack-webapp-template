import { err, ok, type Result } from "../errors/result";
import { addCalendarDays, calendarDayDistance, parseLocalDate, type LocalDate } from "./local-date";
import type { HolidayFact, HolidaySnapshot } from "./business-calendar";

export const JAPAN_HOLIDAY_SOURCE = "https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv";
export const JAPAN_HOLIDAY_RANGE_LIMIT = 36_600;
export type HolidayKind = "national_holiday" | "substitute_holiday" | "citizens_holiday" | "official-unclassified";
export interface JapanPublicHoliday {
  readonly date: string;
  readonly nameOfficialJa: string;
  readonly kind: HolidayKind;
  readonly status: "confirmed";
  readonly classificationEvidence?: string;
}
export interface HolidayDatasetVersion {
  readonly id: string;
  readonly sourceUrl: string;
  readonly retrievedAt: string;
  readonly contentHash: string;
  readonly coverageFrom: string;
  readonly coverageTo: string;
  readonly provenance: "fixture" | "official-verified";
  readonly complete: boolean;
  readonly verificationEvidence: string;
}
export type HolidayError = "invalid_snapshot" | "invalid_holiday" | "duplicate_date" | "invalid_range" | "outside_coverage" | "incomplete_coverage" | "range_limit" | "not_verified";
export interface JapanPublicHolidayProvider {
  datasetVersion(): HolidayDatasetVersion;
  getHoliday(date: string): Result<JapanPublicHoliday | null, HolidayError>;
  listHolidays(from: string, to: string): Result<readonly JapanPublicHoliday[], HolidayError>;
}
export const isHolidayKind = (kind: unknown): kind is HolidayKind =>
  kind === "national_holiday" || kind === "substitute_holiday" || kind === "citizens_holiday" || kind === "official-unclassified";
export const hasInvalidHolidayNameCharacter = (name: string): boolean => Array.from(name).some(character => {
  const code = character.charCodeAt(0);
  return code <= 0x1f || code === 0x7f || code === 0xfffd;
});
const nonblank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const canonicalInstant = (v: unknown): boolean => {
  if (typeof v !== "string") return false;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) && d.toISOString() === v;
};
const validRange = (from: string, to: string): Result<{ from: LocalDate; to: LocalDate }, HolidayError> => {
  const a = parseLocalDate(from), b = parseLocalDate(to);
  if (!a.ok || !b.ok || a.value > b.value) return err("invalid_range");
  const distance = calendarDayDistance(a.value, b.value);
  if (!distance.ok || distance.value + 1 > JAPAN_HOLIDAY_RANGE_LIMIT) return err("range_limit");
  return ok({ from: a.value, to: b.value });
};
const covered = (v: HolidayDatasetVersion, from: string, to: string): Result<{ from: LocalDate; to: LocalDate }, HolidayError> => {
  const r = validRange(from, to);
  if (!r.ok) return r;
  if (r.value.from < v.coverageFrom || r.value.to > v.coverageTo) return err("outside_coverage");
  return v.complete ? r : err("incomplete_coverage");
};
export const createJapanPublicHolidayProvider = (
  version: HolidayDatasetVersion, holidays: readonly JapanPublicHoliday[],
): Result<JapanPublicHolidayProvider, HolidayError> => {
  if (!isRecord(version) || !nonblank(version.id) || version.sourceUrl !== JAPAN_HOLIDAY_SOURCE ||
      !canonicalInstant(version.retrievedAt) || typeof version.contentHash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(version.contentHash) || version.contentHash.length !== 64 ||
      (version.provenance !== "fixture" && version.provenance !== "official-verified") ||
      typeof version.complete !== "boolean" || !nonblank(version.verificationEvidence) ||
      !validRange(version.coverageFrom, version.coverageTo).ok || !Array.isArray(holidays)) return err("invalid_snapshot");
  const metadata: HolidayDatasetVersion = Object.freeze({ ...version });
  const byDate = new Map<string, JapanPublicHoliday>();
  for (const holiday of holidays) {
    if (!isRecord(holiday) || !parseLocalDate(holiday.date).ok ||
        typeof holiday.date !== "string" || holiday.date < metadata.coverageFrom || holiday.date > metadata.coverageTo ||
        !nonblank(holiday.nameOfficialJa) || hasInvalidHolidayNameCharacter(holiday.nameOfficialJa) ||
        !isHolidayKind(holiday.kind) || holiday.status !== "confirmed" ||
        (holiday.kind !== "official-unclassified" && !nonblank(holiday.classificationEvidence)) ||
        (holiday.classificationEvidence !== undefined && !nonblank(holiday.classificationEvidence))) return err("invalid_holiday");
    if (byDate.has(holiday.date)) return err("duplicate_date");
    const validated: JapanPublicHoliday = {
      date: holiday.date, nameOfficialJa: holiday.nameOfficialJa, kind: holiday.kind,
      status: holiday.status,
      ...(typeof holiday.classificationEvidence === "string" ? { classificationEvidence: holiday.classificationEvidence } : {}),
    };
    byDate.set(validated.date, Object.freeze(validated));
  }
  const sorted = [...byDate.values()].sort((a,b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const provider: JapanPublicHolidayProvider = {
    datasetVersion: () => metadata,
    getHoliday: date => {
      const p = parseLocalDate(date);
      if (!p.ok) return err("invalid_range");
      if (p.value < metadata.coverageFrom || p.value > metadata.coverageTo) return err("outside_coverage");
      const found = byDate.get(p.value);
      return found ? ok(found) : metadata.complete ? ok(null) : err("incomplete_coverage");
    },
    listHolidays: (from, to) => {
      const r = covered(metadata, from, to);
      return r.ok ? ok(Object.freeze(sorted.filter(h => h.date >= r.value.from && h.date <= r.value.to))) : r;
    },
  };
  return ok(Object.freeze(provider));
};
export interface HolidayDiff {
  readonly added: readonly JapanPublicHoliday[];
  readonly removed: readonly JapanPublicHoliday[];
  readonly changed: readonly { before: JapanPublicHoliday; after: JapanPublicHoliday }[];
}
export const diffHolidaySnapshots = (before: JapanPublicHolidayProvider, after: JapanPublicHolidayProvider, from: string, to: string): Result<HolidayDiff, HolidayError> => {
  const a = before.listHolidays(from, to), b = after.listHolidays(from, to);
  if (!a.ok) return a;
  if (!b.ok) return b;
  const x = new Map(a.value.map(h => [h.date, h])), y = new Map(b.value.map(h => [h.date,h]));
  const changed: { before: JapanPublicHoliday; after: JapanPublicHoliday }[] = [];
  for (const h of b.value) {
    const prior = x.get(h.date);
    if (prior && (prior.nameOfficialJa !== h.nameOfficialJa || prior.kind !== h.kind)) changed.push({ before: prior, after: h });
  }
  return ok({ added: b.value.filter(h => !x.has(h.date)), removed: a.value.filter(h => !y.has(h.date)), changed });
};
/** External retrieval failure is a caller precondition. No network access. */
export const fallbackAfterRetrievalFailure = (
  prior: JapanPublicHolidayProvider, from: string, to: string,
): Result<JapanPublicHolidayProvider, HolidayError> => {
  const v = prior.datasetVersion();
  if (v.provenance !== "official-verified") return err("not_verified");
  const r = covered(v, from, to);
  return r.ok ? ok(prior) : r;
};
export interface HolidayCalendarPolicy {
  readonly closeBusinessOnHoliday: boolean;
  readonly closeOperatingOnHoliday: boolean;
}
export interface HolidayCalendarAdapter {
  readonly datasetVersion: string;
  readonly snapshot: HolidaySnapshot;
}
export const toBusinessCalendarHolidaySnapshot = (
  provider: JapanPublicHolidayProvider, from: string, to: string,
  policy: HolidayCalendarPolicy, purpose: "fixture-test" | "official-use",
): Result<HolidayCalendarAdapter, HolidayError> => {
  const v = provider.datasetVersion();
  if ((purpose !== "fixture-test" && purpose !== "official-use") ||
      (purpose === "official-use" && v.provenance !== "official-verified")) return err("not_verified");
  if (!isRecord(policy) || typeof policy.closeBusinessOnHoliday !== "boolean" ||
      typeof policy.closeOperatingOnHoliday !== "boolean") return err("invalid_snapshot");
  const r = covered(v, from, to);
  if (!r.ok) return r;
  const list = provider.listHolidays(from, to);
  if (!list.ok) return list;
  const dates = new Set(list.value.map(h => h.date));
  const facts: Record<string, HolidayFact> = {};
  let day = r.value.from;
  for (;;) {
    facts[day] = dates.has(day) ? "holiday" : "not-holiday";
    if (day === r.value.to) break;
    const next = addCalendarDays(day, 1);
    if (!next.ok) return err("invalid_range");
    day = next.value;
  }
  return ok(Object.freeze({ datasetVersion: v.id, snapshot: Object.freeze({
    facts: Object.freeze(facts), closeBusinessOnHoliday: policy.closeBusinessOnHoliday,
    closeOperatingOnHoliday: policy.closeOperatingOnHoliday,
  }) }));
};
