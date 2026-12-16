import { err, ok, type Result } from "../errors/result";
import { visitPositionalCsv } from "../tabular-data/csv-import";
import { validateJapanPostalCodeShape } from "./postal-code";
import { createJapanPostalAddressProvider, isPostalAddressRecord, postalRecordIdentity,
  POSTAL_FORMAT_VERSION, type PostalAddressRecord, type PostalDatasetVersion,
  type JapanPostalAddressProvider, type PostalSnapshotError } from "./japan-postal-address";

export const POSTAL_CSV_MAX_BYTES = 32 * 1024 * 1024;
export const POSTAL_CSV_MAX_ROWS = 160000;
export type PostalImportOptions = Omit<PostalDatasetVersion, "formatVersion" | "contentHash" | "rowCount" | "uniqueCount" | "duplicateCount"> & {
  readonly expectedContentHash?: string;
  readonly expectedRowCount?: number;
};
export type PostalImportError = PostalSnapshotError | "invalid_bytes" | "payload_too_large" |
  "invalid_csv" | "hash_unavailable" | "source_mismatch";
const parseRow = (row: readonly string[]): PostalAddressRecord | null => {
  if (row.length !== 15 || !validateJapanPostalCodeShape(row[2])) return null;
  // Runtime validation below checks all discriminants; no coercion/trimming.
  const r = {
    recordType: "general_address", municipalityCode: row[0], oldPostalCode: row[1], postalCode: row[2],
    prefectureKana: row[3], municipalityKana: row[4], townKana: row[5],
    prefecture: row[6], municipality: row[7], town: row[8],
    multiplePostalCodes: row[9], koazaNumbering: row[10], hasChome: row[11], multipleTowns: row[12],
    updated: row[13], changeReason: row[14],
  } as PostalAddressRecord;
  return isPostalAddressRecord(r) ? r : null;
};
export const importJapanPostalCsv = async (
  source: Uint8Array, options: PostalImportOptions,
): Promise<Result<JapanPostalAddressProvider, PostalImportError>> => {
  if (!(source instanceof Uint8Array) || !source.byteLength) return err("invalid_bytes");
  if (source.byteLength > POSTAL_CSV_MAX_BYTES) return err("payload_too_large");
  if (!options) return err("invalid_dataset");
  const bytes = new Uint8Array(source);
  const fixed = { ...options, verification: options.verification ? { ...options.verification } : undefined };
  // Not a ZIP decoder. Reject archive input, BOM and all nonconforming rows.
  if ((bytes[0] === 0x50 && bytes[1] === 0x4b) ||
      (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) return err("invalid_csv");
  let contentHash: string;
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    contentHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  } catch { return err("hash_unavailable"); }
  if (fixed.expectedContentHash !== undefined && fixed.expectedContentHash !== contentHash) return err("source_mismatch");
  const records: PostalAddressRecord[] = [];
  const unique = new Set<string>();
  const parsed = await visitPositionalCsv(bytes, {
    maxBytes: POSTAL_CSV_MAX_BYTES, maxRows: POSTAL_CSV_MAX_ROWS,
    exactColumns: 15, maxFieldChars: 4096, maxRecordChars: 32768,
    quotedColumns: [1, 2, 3, 4, 5, 6, 7, 8],
  }, row => {
    const r = parseRow(row);
    if (!r) return false;
    records.push(r);
    unique.add(postalRecordIdentity(r));
    return true;
  });
  if (!parsed.ok || parsed.rowCount !== records.length || parsed.bytesRead !== bytes.byteLength) return err("invalid_csv");
  if (fixed.expectedRowCount !== undefined && fixed.expectedRowCount !== parsed.rowCount) return err("source_mismatch");
  if (fixed.sourceStatus === "official_verified" &&
      (!fixed.verification || fixed.verification.expectedContentHash !== contentHash ||
        fixed.verification.expectedRowCount !== parsed.rowCount)) return err("invalid_verification");
  const v: PostalDatasetVersion = {
    ...fixed, formatVersion: POSTAL_FORMAT_VERSION, contentHash,
    rowCount: parsed.rowCount, uniqueCount: unique.size, duplicateCount: parsed.rowCount - unique.size,
  };
  const provider = createJapanPostalAddressProvider(v, records);
  return provider.ok ? ok(provider.value) : provider;
};
