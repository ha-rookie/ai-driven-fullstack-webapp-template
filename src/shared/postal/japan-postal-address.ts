import { err, ok, type Result } from "../errors/result";
import { parseLocalDate } from "../date/local-date";
import { normalizeJapanPostalCode, validateJapanPostalCodeShape, type PostalCode } from "./postal-code";

export const POSTAL_SOURCE_URL = "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip";
export const POSTAL_FORMAT_VERSION = "japan-post-utf8-town-v1";
export type PostalRecordType = "general_address" | "business_office";
export type PostalSourceStatus = "fixture" | "official_unverified" | "official_verified";
export interface PostalVerification {
  readonly expectedContentHash: string;
  readonly expectedRowCount: number;
  readonly evidenceRef: string;
  readonly independentComparison: "all_rows_equal";
  readonly sourceUrl: string;
  readonly sourceUpdatedAt: string;
}
export interface PostalDatasetVersion {
  readonly id: string;
  readonly sourceUrl: string;
  readonly sourceUpdatedAt: string;
  readonly retrievedAt: string;
  readonly formatVersion: typeof POSTAL_FORMAT_VERSION;
  readonly contentHash: string;
  readonly rowCount: number;
  readonly uniqueCount: number;
  readonly duplicateCount: number;
  readonly sourceStatus: PostalSourceStatus;
  readonly coverage: "fixture_scope" | "nationwide_general_address";
  readonly verification?: PostalVerification;
}
export interface PostalAddressRecord {
  readonly recordType: "general_address";
  readonly municipalityCode: string;
  readonly oldPostalCode: string;
  readonly postalCode: PostalCode;
  readonly prefectureKana: string;
  readonly municipalityKana: string;
  readonly townKana: string;
  readonly prefecture: string;
  readonly municipality: string;
  readonly town: string;
  readonly multiplePostalCodes: "0" | "1";
  readonly koazaNumbering: "0" | "1";
  readonly hasChome: "0" | "1";
  readonly multipleTowns: "0" | "1";
  readonly updated: "0" | "1";
  readonly changeReason: "0" | "1" | "2" | "3" | "4" | "5";
}
export interface JapanPostalAddressCandidate extends PostalAddressRecord {
  readonly sourceDatasetVersion: string;
}
export type PostalLookupResult =
  | { readonly status: "found"; readonly candidates: readonly JapanPostalAddressCandidate[]; readonly datasetVersion: PostalDatasetVersion }
  | { readonly status: "not_found"; readonly candidates: readonly []; readonly datasetVersion: PostalDatasetVersion }
  | { readonly status: "invalid_input" | "unavailable"; readonly candidates: readonly [] };
export interface JapanPostalAddressProvider {
  datasetVersion(): PostalDatasetVersion;
  lookupByPostalCode(code: PostalCode, recordType: PostalRecordType): PostalLookupResult | Promise<PostalLookupResult>;
}
export type PostalSnapshotError = "invalid_dataset" | "invalid_record" | "invalid_verification";
const empty = Object.freeze([]) as readonly [];
const unavailable = (): PostalLookupResult => Object.freeze({ status: "unavailable", candidates: empty });
const invalidInput = (): PostalLookupResult => Object.freeze({ status: "invalid_input", candidates: empty });
const safeId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/u.test(s);
const hash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}(?![\s\S])/u.test(s);
const instant = (s: unknown): s is string => {
  if (typeof s !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z(?![\s\S])/u.test(s) ||
      !parseLocalDate(s.slice(0, 10)).ok) return false;
  const time = new Date(s);
  return Number.isFinite(time.getTime()) && time.toISOString() === (s.length === 20 ? s.slice(0, -1) + ".000Z" : s);
};
const hasControlCharacter = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};
const sourceName = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 4096 &&
  s.trim().length > 0 && !hasControlCharacter(s) && !/[\ufffd\ufeff\uD800-\uDFFF]/u.test(s);
const bit = (s: unknown): s is "0" | "1" => s === "0" || s === "1";
const validEvidence = (v: PostalDatasetVersion): boolean => {
  const e = v.verification;
  return !!e && e.independentComparison === "all_rows_equal" &&
    e.expectedContentHash === v.contentHash && e.expectedRowCount === v.rowCount &&
    e.sourceUrl === v.sourceUrl && e.sourceUpdatedAt === v.sourceUpdatedAt &&
    typeof e.evidenceRef === "string" && e.evidenceRef.length <= 512 && !!e.evidenceRef.trim() &&
    !hasControlCharacter(e.evidenceRef);
};
export const validPostalDatasetVersion = (v: PostalDatasetVersion): boolean =>
  !!v && safeId(v.id) && v.formatVersion === POSTAL_FORMAT_VERSION && hash(v.contentHash) &&
  parseLocalDate(v.sourceUpdatedAt).ok && instant(v.retrievedAt) &&
  v.sourceUpdatedAt <= v.retrievedAt.slice(0, 10) &&
  Number.isSafeInteger(v.rowCount) && v.rowCount > 0 && v.rowCount <= 160000 &&
  Number.isSafeInteger(v.uniqueCount) && v.uniqueCount > 0 && v.uniqueCount <= v.rowCount &&
  Number.isSafeInteger(v.duplicateCount) && v.duplicateCount === v.rowCount - v.uniqueCount &&
  ((v.sourceStatus === "fixture" && v.coverage === "fixture_scope" && v.sourceUrl === "fixture:synthetic" && v.verification === undefined) ||
   ((v.sourceStatus === "official_unverified" || v.sourceStatus === "official_verified") &&
    v.coverage === "nationwide_general_address" && v.sourceUrl === POSTAL_SOURCE_URL &&
    (v.sourceStatus === "official_verified" ? validEvidence(v) : v.verification === undefined)));
export const isPostalAddressRecord = (r: PostalAddressRecord): boolean =>
  !!r && r.recordType === "general_address" && validateJapanPostalCodeShape(r.postalCode) &&
  typeof r.municipalityCode === "string" && /^[0-9]{5}(?![\s\S])/u.test(r.municipalityCode) &&
  typeof r.oldPostalCode === "string" && r.oldPostalCode.length <= 5 && /^(?:[0-9]{3}|[0-9]{5}) *(?![\s\S])/u.test(r.oldPostalCode) &&
  [r.prefectureKana, r.municipalityKana, r.townKana, r.prefecture, r.municipality, r.town].every(sourceName) &&
  [r.multiplePostalCodes, r.koazaNumbering, r.hasChome, r.multipleTowns, r.updated].every(bit) &&
  typeof r.changeReason === "string" && /^[0-5](?![\s\S])/u.test(r.changeReason);
const recordCopy = (r: PostalAddressRecord): PostalAddressRecord => ({
  recordType: r.recordType, municipalityCode: r.municipalityCode, oldPostalCode: r.oldPostalCode,
  postalCode: r.postalCode, prefectureKana: r.prefectureKana, municipalityKana: r.municipalityKana,
  townKana: r.townKana, prefecture: r.prefecture, municipality: r.municipality, town: r.town,
  multiplePostalCodes: r.multiplePostalCodes, koazaNumbering: r.koazaNumbering, hasChome: r.hasChome,
  multipleTowns: r.multipleTowns, updated: r.updated, changeReason: r.changeReason,
});
export const postalRecordIdentity = (r: PostalAddressRecord): string => JSON.stringify(Object.values(recordCopy(r)));
const versionCopy = (v: PostalDatasetVersion): PostalDatasetVersion => Object.freeze({
  id: v.id, sourceUrl: v.sourceUrl, sourceUpdatedAt: v.sourceUpdatedAt, retrievedAt: v.retrievedAt,
  formatVersion: v.formatVersion, contentHash: v.contentHash, rowCount: v.rowCount, uniqueCount: v.uniqueCount,
  duplicateCount: v.duplicateCount, sourceStatus: v.sourceStatus, coverage: v.coverage,
  ...(v.verification ? { verification: Object.freeze({
    expectedContentHash: v.verification.expectedContentHash, expectedRowCount: v.verification.expectedRowCount,
    evidenceRef: v.verification.evidenceRef, independentComparison: v.verification.independentComparison,
    sourceUrl: v.verification.sourceUrl, sourceUpdatedAt: v.verification.sourceUpdatedAt,
  }) } : {}),
});
const candidateCopy = (r: PostalAddressRecord, id: string): JapanPostalAddressCandidate =>
  Object.freeze({ ...recordCopy(r), sourceDatasetVersion: id });
const canReportAbsence = (v: PostalDatasetVersion): boolean =>
  v.sourceStatus === "fixture" || v.sourceStatus === "official_verified";
export const createJapanPostalAddressProvider = (
  version: PostalDatasetVersion, records: readonly PostalAddressRecord[],
): Result<JapanPostalAddressProvider, PostalSnapshotError> => {
  try {
    if (!validPostalDatasetVersion(version) || !Array.isArray(records) || records.length !== version.rowCount)
      return err("invalid_dataset");
    const fixed = versionCopy(version);
    const map = new Map<PostalCode, JapanPostalAddressCandidate[]>();
    const seen = new Set<string>();
    for (const r of records) {
      if (!isPostalAddressRecord(r)) return err("invalid_record");
      const identity = postalRecordIdentity(r);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const list = map.get(r.postalCode) ?? [];
      list.push(candidateCopy(r, fixed.id));
      map.set(r.postalCode, list);
    }
    if (seen.size !== fixed.uniqueCount) return err("invalid_dataset");
    for (const list of map.values()) Object.freeze(list);
    return ok(Object.freeze({
      datasetVersion: () => fixed,
      lookupByPostalCode: (code: PostalCode, type: PostalRecordType): PostalLookupResult => {
        if (!validateJapanPostalCodeShape(code)) return invalidInput();
        if (type !== "general_address") return unavailable();
        const candidates = map.get(code);
        if (candidates) return Object.freeze({ status: "found", candidates, datasetVersion: fixed });
        return canReportAbsence(fixed) ? Object.freeze({ status: "not_found", candidates: empty, datasetVersion: fixed }) : unavailable();
      },
    }));
  } catch { return err("invalid_dataset"); }
};
export const lookupJapanPostalAddress = async (
  input: unknown, provider: JapanPostalAddressProvider, recordType: PostalRecordType = "general_address",
): Promise<PostalLookupResult> => {
  const code = normalizeJapanPostalCode(input);
  if (!code.ok) return invalidInput();
  if (recordType !== "general_address") return unavailable();
  try {
    const source = provider.datasetVersion();
    if (!validPostalDatasetVersion(source)) return unavailable();
    const fixed = versionCopy(source);
    const result = await provider.lookupByPostalCode(code.value, recordType);
    if (!result || !Array.isArray(result.candidates) ||
        result.candidates.length > fixed.uniqueCount) return unavailable();
    if (result.status === "unavailable" || result.status === "invalid_input") return unavailable();
    if ((result.status !== "found" && result.status !== "not_found") ||
        !validPostalDatasetVersion(result.datasetVersion) ||
        JSON.stringify(versionCopy(result.datasetVersion)) !== JSON.stringify(fixed)) return unavailable();
    if (result.status === "not_found")
      return result.candidates.length === 0 && canReportAbsence(fixed)
        ? Object.freeze({ status: "not_found", candidates: empty, datasetVersion: fixed }) : unavailable();
    if (!result.candidates.length) return unavailable();
    const seen = new Set<string>();
    const candidates: JapanPostalAddressCandidate[] = [];
    for (const c of result.candidates) {
      if (!isPostalAddressRecord(c) || c.postalCode !== code.value || c.recordType !== recordType ||
          c.sourceDatasetVersion !== fixed.id) return unavailable();
      const identity = postalRecordIdentity(c);
      if (seen.has(identity)) return unavailable();
      seen.add(identity);
      candidates.push(candidateCopy(c, fixed.id));
    }
    return Object.freeze({ status: "found", candidates: Object.freeze(candidates), datasetVersion: fixed });
  } catch { return unavailable(); } // Never expose exception text or log raw queries/results.
};
