import assert from "node:assert/strict";
import test from "node:test";
import { normalizeForCodeInput, normalizeForNumericInput, normalizeForJapaneseSearch, validateKanaField,
  validateLegacyRepresentation, type JapaneseSearchProfile, type NumericInputProfile } from "../src/shared/text/japanese-normalization";

const numeric = { kind: "numeric-input", key: "numeric", version: "1" } as const;
const search = { kind: "japanese-search", key: "search", version: "1" } as const;
const kana = { kind: "kana-search", key: "kana", version: "1" } as const;

test("V1–3: original preserved, fullwidth digits, strict numeric policy", () => {
  const r = normalizeForNumericInput("１２３４５", numeric);
  assert.deepEqual(r, { ok: true, value: { original: "１２３４５", value: 12345, changed: true, lossy: true,
    transformations: ["fullwidth_digits"], profile: { key: "numeric", version: "1" } } });
  for (const s of ["１２abc", "", "　", "１２\n", "＋１２", "１，０００", "９００７１９９２５４７４０９９２", "①"]) {
    assert.equal(normalizeForNumericInput(s, numeric).ok, false);
  }
  const signed = normalizeForNumericInput("－１，２３４", { ...numeric, allowSign: true, allowGrouping: true });
  assert.equal(signed.ok && signed.value.value, -1234);
  const padded = normalizeForNumericInput("001", numeric);
  assert.equal(padded.ok && padded.value.lossy, true);
});

test("V4–5: kana width, combining marks and explicit hiragana fold", () => {
  const r = normalizeForJapaneseSearch("ｶﾞｯｺｳ ﾊﾟ う\u3099 ー ヵヶ", { ...kana, kanaFold: true });
  assert.equal(r.ok && r.value.value, "ガッコウ パ ヴ ー ヵヶ");
  assert.equal(r.ok && r.value.original, "ｶﾞｯｺｳ ﾊﾟ う\u3099 ー ヵヶ");
  const plain = normalizeForJapaneseSearch("がっこう", kana);
  assert.equal(plain.ok && plain.value.value, "がっこう");
  const fold = normalizeForJapaneseSearch("がっこう", { ...kana, kanaFold: true });
  assert.equal(fold.ok && fold.value.value, "ガッコウ");
});

test("V6–9: whitespace, compatibility and aliases explicit; no recursive alias expansion", () => {
  const input = "  ＡＢＣ　髙橋\u00a0①Ⅰ㈱﨑  ";
  const plain = normalizeForJapaneseSearch(input, search);
  assert.equal(plain.ok && plain.value.value, input);
  const r = normalizeForJapaneseSearch(input, { ...search, normalizeWidth: true, caseFoldAscii: true,
    whitespace: "collapse", aliases: [["髙", "高"], ["高", "別"]] });
  assert.equal(r.ok && r.value.value, "abc 高橋 ①Ⅰ㈱﨑");
  assert.equal(r.ok && r.value.original, input);
  assert.equal(r.ok && r.value.lossy, true);
  assert.deepEqual(r.ok && r.value.transformations, ["ascii_width", "whitespace", "ascii_case", "alias"]);
  const trim = normalizeForJapaneseSearch("　山田　太郎\u00a0", { ...search, whitespace: "trim-edges" });
  assert.equal(trim.ok && trim.value.value, "山田　太郎");
  const unchanged = normalizeForJapaneseSearch("髙橋", search);
  assert.equal(unchanged.ok && unchanged.value.lossy, false);
});

test("V10–11: explicit profile kind only; derived collision does not change originals", () => {
  assert.equal(normalizeForJapaneseSearch("opaque", { ...search, kind: "credential" } as unknown as JapaneseSearchProfile).ok, false);
  assert.equal(normalizeForNumericInput("123", search as unknown as NumericInputProfile).ok, false);
  const a = normalizeForJapaneseSearch("髙橋", { ...search, aliases: [["髙", "高"]] });
  const b = normalizeForJapaneseSearch("高橋", search);
  assert.equal(a.ok && a.value.value, b.ok && b.value.value);
  assert.notEqual(a.ok && a.value.original, b.ok && b.value.original);
});

test("V12: explicit representability check rejects false, unknown and exception", () => {
  for (const adapter of [
    { canEncode: () => false }, { canEncode: () => undefined }, { canEncode: () => { throw new Error("fixture"); } },
  ]) assert.deepEqual(validateLegacyRepresentation("髙橋", adapter), { ok: false, error: "legacy_encoding_unrepresentable" });
  assert.deepEqual(validateLegacyRepresentation("原文", { canEncode: v => v === "原文" }), { ok: true, value: "原文" });
});

test("V13–14: versioned rebuild deterministic and original untouched", () => {
  const v1 = normalizeForJapaneseSearch("髙橋", search);
  const v2 = normalizeForJapaneseSearch("髙橋", { ...search, version: "2", aliases: [["髙", "高"]] });
  assert.equal(v1.ok && v1.value.profile.version, "1");
  assert.equal(v2.ok && v2.value.profile.version, "2");
  assert.equal(v2.ok && v2.value.original, "髙橋");
  assert.equal(v2.ok && v2.value.value, "高橋");
  assert.deepEqual(v2, normalizeForJapaneseSearch("髙橋", { ...search, version: "2", aliases: [["髙", "高"]] }));
});

test("kana validator permits only explicit script, symbols and code point length", () => {
  const policy = { script: "katakana", maxLength: 8, allowLongVowelMark: true, allowFullWidthSpace: true } as const;
  assert.equal(validateKanaField("ヤマダ　タロー", policy).valid, true);
  for (const value of ["やまだ", "ﾔﾏﾀﾞ", "山田", "　", "ヤマダ タロ", "ア".repeat(9)]) {
    assert.equal(validateKanaField(value, policy).valid, false);
  }
  assert.equal(validateKanaField("やまだ", { script: "either", maxLength: 3 }).valid, true);
});

test("failure safety: malformed profile, alias duplicates, bounds, invalid Unicode", () => {
  for (const profile of [
    { ...search, version: "" }, { ...search, normalizeWidth: "true" },
    { ...search, aliases: [["髙", "高"], ["髙", "別"]] },
    { ...search, aliases: [["", "高"]] }, { ...search, aliases: [["髙", ""]] },
    { ...search, unknown: true },
  ]) assert.equal(normalizeForJapaneseSearch("髙", profile as unknown as JapaneseSearchProfile).ok, false);
  assert.equal(normalizeForJapaneseSearch("あ".repeat(4097), search).ok, false);
  assert.equal(normalizeForJapaneseSearch("\uD800", search).ok, false);
  assert.equal(normalizeForJapaneseSearch("a\u0000", search).ok, false);
  assert.deepEqual(normalizeForJapaneseSearch("髙".repeat(4096), { ...search, aliases: [["髙", "高高"]] }),
    { ok: false, error: "output_too_long" });
  assert.equal(normalizeForJapaneseSearch("😀", search).ok, true);
});

test("315 A code width profile preserves zeros and original", () => {
  const profile = { kind: "code-input", key: "postal", version: "1" } as const;
  const r = normalizeForCodeInput("００１－０００１", profile);
  assert.deepEqual(r, { ok: true, value: { original: "００１－０００１", value: "001-0001", changed: true, lossy: true,
    transformations: ["fullwidth_digits", "numeric_symbols"], profile: { key: "postal", version: "1" } } });
  for (const input of [1, "", "１２\n", " 001", "①", "＋１", "１−２", "１ー２", "１，２"]) assert.equal(normalizeForCodeInput(input, profile).ok, false);
});
