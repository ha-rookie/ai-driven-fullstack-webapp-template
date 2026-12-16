import { err, ok, type Result } from "../errors/result";
import { invalid, valid, type ValidationResult } from "../validation/validation";
import { parseStrictInteger, type StrictIntegerPolicy } from "../number/strict-integer";

const MAX_TEXT = 4096;
const MAX_ALIASES = 64;

export type NormalizationError = "invalid_profile" | "invalid_text" | "output_too_long" |
  "invalid_integer" | "unsafe_integer" | "legacy_encoding_unrepresentable";

interface ProfileIdentity {
  readonly key: string;
  readonly version: string;
}

export interface NumericInputProfile extends ProfileIdentity, StrictIntegerPolicy {
  readonly kind: "numeric-input";
}

export interface CodeInputProfile extends ProfileIdentity {
  readonly kind: "code-input";
}

export interface KanaSearchProfile extends ProfileIdentity {
  readonly kind: "kana-search";
  readonly kanaFold?: boolean;
  readonly whitespace?: WhitespacePolicy;
}

export interface JapaneseSearchProfile extends ProfileIdentity {
  readonly kind: "japanese-search";
  readonly normalizeWidth?: boolean;
  readonly normalizeKana?: boolean;
  readonly kanaFold?: boolean;
  readonly whitespace?: WhitespacePolicy;
  readonly caseFoldAscii?: boolean;
  readonly aliases?: readonly (readonly [string, string])[];
}

export type WhitespacePolicy = "preserve" | "trim-edges" | "collapse";
export type Transformation = "fullwidth_digits" | "numeric_symbols" | "ascii_width" |
  "halfwidth_kana" | "kana_composition" | "kana_fold" | "whitespace" | "ascii_case" | "alias";

export interface NormalizationResult<T extends string | number = string> {
  readonly original: string;
  readonly value: T;
  readonly changed: boolean;
  /** Conservative: any changed representation may lose information without original. */
  readonly lossy: boolean;
  readonly transformations: readonly Transformation[];
  readonly profile: Readonly<ProfileIdentity>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const hasOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every(key => keys.includes(key));

const optionalBoolean = (value: unknown): boolean => value === undefined || typeof value === "boolean";
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/.test(value);
const identityValid = (value: Record<string, unknown>): boolean =>
  identifier(value.key) && identifier(value.version);
const whitespaceValid = (value: unknown): boolean =>
  value === undefined || value === "preserve" || value === "trim-edges" || value === "collapse";

const safeText = (value: unknown): value is string => typeof value === "string" &&
  value.length <= MAX_TEXT && !/[\uD800-\uDFFF]/u.test(value) &&
  !Array.from(value).some(ch => {
    const code = ch.codePointAt(0)!;
    return (code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159);
  });

const aliasesValid = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_ALIASES) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || !safeText(entry[0]) || !safeText(entry[1]) ||
        Array.from(entry[0]).length !== 1 || entry[1].length === 0 ||
        Array.from(entry[1]).length > 8 || /\s/u.test(entry[0]) ||
        /\s/u.test(entry[1]) || seen.has(entry[0])) return false;
    seen.add(entry[0]);
  }
  return true;
};

const numericValid = (profile: unknown): boolean =>
  isRecord(profile) && hasOnly(profile, ["kind", "key", "version", "allowSign", "allowGrouping"]) &&
  profile.kind === "numeric-input" && identityValid(profile) &&
  optionalBoolean(profile.allowSign) && optionalBoolean(profile.allowGrouping);

const searchValid = (profile: unknown): boolean => {
  if (!isRecord(profile) || !identityValid(profile) || !optionalBoolean(profile.kanaFold) ||
      !whitespaceValid(profile.whitespace)) return false;
  if (profile.kind === "kana-search") {
    return hasOnly(profile, ["kind", "key", "version", "kanaFold", "whitespace"]);
  }
  return profile.kind === "japanese-search" &&
    hasOnly(profile, ["kind", "key", "version", "normalizeWidth", "normalizeKana", "kanaFold",
      "whitespace", "caseFoldAscii", "aliases"]) &&
    optionalBoolean(profile.normalizeWidth) && optionalBoolean(profile.normalizeKana) &&
    optionalBoolean(profile.caseFoldAscii) && aliasesValid(profile.aliases);
};

const asciiWidth = (value: string): string =>
  value.replace(/[\uFF01-\uFF5E]/gu, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));

const result = <T extends string | number>(
  original: string, value: T, transformations: Transformation[], profile: ProfileIdentity,
): NormalizationResult<T> => ({
  original, value, changed: original !== String(value), lossy: transformations.length > 0 || original !== String(value),
  transformations: [...transformations], profile: { key: profile.key, version: profile.version },
});

const pipeline = (input: string) => {
  let value = input;
  const changes: Transformation[] = [];
  return {
    apply(kind: Transformation, fn: (text: string) => string) {
      const next = fn(value);
      if (next !== value) changes.push(kind);
      value = next;
    },
    get value() { return value; },
    get changes() { return changes; },
  };
};

/** Explicit numeric field entry point. Original remains a string, not a persisted number. */
export const normalizeForNumericInput = (
  input: string, profile: NumericInputProfile,
): Result<NormalizationResult<number>, NormalizationError> => {
  if (!numericValid(profile)) return err("invalid_profile");
  if (!safeText(input)) return err("invalid_text");
  const p = pipeline(input);
  p.apply("fullwidth_digits", text => text.replace(/[\uFF10-\uFF19]/gu,
    ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)));
  p.apply("numeric_symbols", text => text.replace(/[＋－，]/gu, ch => {
    if ((ch === "＋" || ch === "－") && profile.allowSign === true) return asciiWidth(ch);
    if (ch === "，" && profile.allowGrouping === true) return ",";
    return ch;
  }));
  const parsed = parseStrictInteger(p.value, { allowSign: profile.allowSign, allowGrouping: profile.allowGrouping });
  if (!parsed.ok) return err(parsed.error === "invalid_integer_policy" ? "invalid_profile" : parsed.error);
  return ok(result(input, parsed.value, p.changes, profile));
};

/** Width-only code input; not a number or search key. Domain validates exact shape. */
export const normalizeForCodeInput = (
  input: unknown, profile: CodeInputProfile,
): Result<NormalizationResult<string>, NormalizationError> => {
  if (!isRecord(profile) || !hasOnly(profile, ["kind", "key", "version"]) ||
      profile.kind !== "code-input" || !identityValid(profile)) return err("invalid_profile");
  if (!safeText(input) || !/^[0-9０-９\-－]+(?![\s\S])/u.test(input)) return err("invalid_text");
  const p = pipeline(input);
  p.apply("fullwidth_digits", text => text.replace(/[\uFF10-\uFF19]/gu, asciiWidth));
  p.apply("numeric_symbols", text => text.replace(/－/gu, asciiWidth));
  return ok(result(input, p.value, p.changes, profile));
};

/** Search-only derived representation; never a resource ID, credential or authorization key. */
export const normalizeForJapaneseSearch = (
  input: string, profile: KanaSearchProfile | JapaneseSearchProfile,
): Result<NormalizationResult, NormalizationError> => {
  if (!searchValid(profile)) return err("invalid_profile");
  if (!safeText(input)) return err("invalid_text");
  const p = pipeline(input);
  if (profile.kind === "japanese-search" && profile.normalizeWidth === true) p.apply("ascii_width", asciiWidth);
  if (profile.kind === "kana-search" || profile.normalizeKana === true || profile.kanaFold === true) {
    // NFKC is scoped to half-width kana, not all Unicode compatibility characters.
    p.apply("halfwidth_kana", text => text.replace(/[\uFF66-\uFF9F]+/gu, segment => segment.normalize("NFKC")));
    p.apply("kana_composition", text => text.replace(/[\u3041-\u3096\u30A1-\u30FA][\u3099\u309A]+/gu,
      segment => segment.normalize("NFC")));
  }
  if (profile.kanaFold === true) {
    p.apply("kana_fold", text => text.replace(/[\u3041-\u3094\u309D\u309E]/gu,
      ch => String.fromCharCode(ch.charCodeAt(0) + 0x60)));
  }
  if (profile.whitespace === "trim-edges") p.apply("whitespace", text => text.trim());
  if (profile.whitespace === "collapse") p.apply("whitespace", text => text.trim().replace(/\s+/gu, " "));
  if (profile.kind === "japanese-search") {
    if (profile.caseFoldAscii === true) p.apply("ascii_case", text => text.replace(/[A-Z]/g, ch => ch.toLowerCase()));
    if (profile.aliases !== undefined) {
      const aliases = new Map(profile.aliases);
      p.apply("alias", text => Array.from(text, ch => aliases.get(ch) ?? ch).join(""));
    }
  }
  if (p.value.length > MAX_TEXT) return err("output_too_long");
  return ok(result(input, p.value, p.changes, profile));
};

export interface KanaFieldPolicy {
  readonly script: "katakana" | "hiragana" | "either";
  readonly allowAsciiSpace?: boolean;
  readonly allowFullWidthSpace?: boolean;
  readonly allowMiddleDot?: boolean;
  readonly allowLongVowelMark?: boolean;
  readonly allowHyphen?: boolean;
  /** Unicode code points, not bytes or grapheme clusters. */
  readonly maxLength: number;
}

/** Validation only: no silent normalization. Apply an explicit input policy before calling if needed. */
export const validateKanaField = (input: string, policy: KanaFieldPolicy): ValidationResult => {
  if (!isRecord(policy) || !hasOnly(policy, ["script", "allowAsciiSpace", "allowFullWidthSpace",
    "allowMiddleDot", "allowLongVowelMark", "allowHyphen", "maxLength"]) ||
    !["katakana", "hiragana", "either"].includes(policy.script) ||
    !Number.isSafeInteger(policy.maxLength) || policy.maxLength < 1 || policy.maxLength > MAX_TEXT ||
    ![policy.allowAsciiSpace, policy.allowFullWidthSpace, policy.allowMiddleDot,
      policy.allowLongVowelMark, policy.allowHyphen].every(optionalBoolean)) {
    return invalid({ code: "invalid_profile", message: "Invalid kana field policy" });
  }
  if (!safeText(input) || input.length === 0 || Array.from(input).length > policy.maxLength) {
    return invalid({ code: "invalid_kana", message: "Invalid kana field" });
  }
  let hasKana = false;
  for (const ch of input) {
    const hira = /[\u3041-\u3096\u309D\u309E]/u.test(ch);
    const kata = /[\u30A1-\u30FA\u30FD\u30FE]/u.test(ch);
    if ((hira && policy.script !== "katakana") || (kata && policy.script !== "hiragana")) {
      hasKana = true;
      continue;
    }
    if ((ch === " " && policy.allowAsciiSpace === true) ||
        (ch === "　" && policy.allowFullWidthSpace === true) ||
        (ch === "・" && policy.allowMiddleDot === true) ||
        (ch === "ー" && policy.allowLongVowelMark === true) ||
        (ch === "-" && policy.allowHyphen === true)) continue;
    return invalid({ code: "invalid_kana", message: "Invalid kana field" });
  }
  return hasKana ? valid() : invalid({ code: "invalid_kana", message: "Invalid kana field" });
};

export interface LegacyRepresentabilityAdapter {
  readonly canEncode: (value: string) => boolean | undefined;
}

/** Guard only. The caller owns the actual codec and must encode exactly the checked value. */
export const validateLegacyRepresentation = (
  value: string, adapter: LegacyRepresentabilityAdapter,
): Result<string, NormalizationError> => {
  if (!safeText(value)) return err("invalid_text");
  try {
    if (!adapter || typeof adapter.canEncode !== "function" || adapter.canEncode(value) !== true) {
      return err("legacy_encoding_unrepresentable");
    }
  } catch {
    return err("legacy_encoding_unrepresentable");
  }
  return ok(value);
};
