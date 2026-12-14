import { err, type Result } from "../errors/result";
import { parseAndValidateCsvImport, type CsvImportSchema } from "../tabular-data/csv-import";
import { parseLocalDate } from "./local-date";
import { createJapanPublicHolidayProvider, isHolidayKind, hasInvalidHolidayNameCharacter, type HolidayDatasetVersion,
  type HolidayError, type HolidayKind, type JapanPublicHoliday, type JapanPublicHolidayProvider } from "./japan-public-holiday";

export const HOLIDAY_CSV_MAX_BYTES = 1_048_576;
export const HOLIDAY_CSV_MAX_ROWS = 10_000;
export const HOLIDAY_CSV_HEADER = "国民の祝日・休日月日,国民の祝日・休日名称";
const [DATE_HEADER, NAME_HEADER] = HOLIDAY_CSV_HEADER.split(",");
export type HolidayCsvEncoding = "utf-8" | "shift_jis";
export interface HolidayClassification {
  readonly date: string;
  readonly nameOfficialJa: string;
  readonly kind: Exclude<HolidayKind, "official-unclassified">;
  readonly evidence: string;
}
export interface HolidayCsvImportOptions {
  readonly encoding: HolidayCsvEncoding;
  readonly version: Omit<HolidayDatasetVersion, "contentHash">;
  readonly classification?: readonly HolidayClassification[];
}
export type HolidayImportError = HolidayError | "invalid_encoding" | "invalid_bytes" | "payload_too_large" |
  "invalid_csv" | "invalid_classification" | "hash_unavailable";
const slashDate = (raw: string): string | null => {
  const m = /^([0-9]{4})\/([0-9]{1,2})\/([0-9]{1,2})(?![\s\S])/u.exec(raw);
  if (!m) return null;
  const p = parseLocalDate(m[1] + "-" + m[2].padStart(2,"0") + "-" + m[3].padStart(2,"0"));
  return p.ok ? p.value : null;
};
type Row = { date: string; nameOfficialJa: string };
const schema: CsvImportSchema<Row> = {
  columns: [{ key: "date", header: DATE_HEADER, required: true, parse: raw => {
    const date = slashDate(raw);
    return date === null ? { ok: false, code: "invalid_date", message: "Invalid holiday date" } : { ok: true, value: date };
  } }, { key: "name", header: NAME_HEADER, required: true }],
  unknownColumns: "reject",
  build: values => typeof values.date === "string" && typeof values.name === "string" &&
      values.name.trim().length > 0 && !hasInvalidHolidayNameCharacter(values.name)
    ? { ok: true, value: { date: values.date, nameOfficialJa: values.name } }
    : { ok: false, issues: [{ code: "invalid_name", message: "Invalid holiday name" }] },
};
export const importJapanPublicHolidayCsv = async (
  source: Uint8Array, options: HolidayCsvImportOptions,
): Promise<Result<JapanPublicHolidayProvider, HolidayImportError>> => {
  if (!(source instanceof Uint8Array) || source.byteLength === 0) return err("invalid_bytes");
  if (source.byteLength > HOLIDAY_CSV_MAX_BYTES) return err("payload_too_large");
  if (!options || (options.encoding !== "utf-8" && options.encoding !== "shift_jis")) return err("invalid_encoding");
  const bytes = new Uint8Array(source);
  const version = { ...options.version };
  if (options.classification !== undefined && !Array.isArray(options.classification)) return err("invalid_classification");
  const classification = new Map<string, HolidayClassification>();
  for (const c of options.classification ?? []) {
    if (!c || !parseLocalDate(c.date).ok || classification.has(c.date) ||
        !isHolidayKind(c.kind) || (c.kind as HolidayKind) === "official-unclassified" ||
        typeof c.nameOfficialJa !== "string" || !c.nameOfficialJa.trim() ||
        typeof c.evidence !== "string" || !c.evidence.trim()) return err("invalid_classification");
    classification.set(c.date, { ...c });
  }
  let decoded: string;
  try { decoded = new TextDecoder(options.encoding, { fatal: true }).decode(bytes); }
  catch { return err("invalid_bytes"); }
  if (decoded.includes("\ufffd") || decoded.includes("\u0000") || /\r(?!\n)/u.test(decoded) ||
      decoded.split(/\r?\n/u, 1)[0] !== HOLIDAY_CSV_HEADER) return err("invalid_csv");
  const parsed = await parseAndValidateCsvImport(decoded, schema, { maxBytes: HOLIDAY_CSV_MAX_BYTES * 3, maxRows: HOLIDAY_CSV_MAX_ROWS });
  if (!parsed.ok || parsed.preview.summary.invalidRows !== 0 || parsed.preview.summary.warnings !== 0 ||
      parsed.preview.headers.length !== 2 || parsed.preview.headers[0] !== DATE_HEADER || parsed.preview.headers[1] !== NAME_HEADER) return err("invalid_csv");
  const holidays: JapanPublicHoliday[] = [];
  const dates = new Set<string>();
  for (const row of parsed.preview.rows) {
    if (!row.value) return err("invalid_csv");
    const h = row.value;
    if (dates.has(h.date)) return err("duplicate_date");
    dates.add(h.date);
    const c = classification.get(h.date);
    if (c && c.nameOfficialJa !== h.nameOfficialJa) return err("invalid_classification");
    holidays.push(c ? { ...h, kind: c.kind, status: "confirmed", classificationEvidence: c.evidence }
      : { ...h, kind: "official-unclassified", status: "confirmed" });
  }
  if ([...classification.keys()].some(date => !dates.has(date))) return err("invalid_classification");
  let contentHash: string;
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    contentHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
  } catch { return err("hash_unavailable"); }
  return createJapanPublicHolidayProvider({ ...version, contentHash }, holidays);
};
