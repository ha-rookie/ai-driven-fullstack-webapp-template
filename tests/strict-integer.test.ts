import assert from "node:assert/strict";
import test from "node:test";
import { parseStrictInteger } from "../src/shared/number/strict-integer";

test("strict ASCII integer rejects partial, empty, coercion, newline and overflow", () => {
  for (const value of ["", " ", "12abc", "1.2", "1e3", "0x10", "12\n", "１２", "1,000", "+12", "-1"]) {
    assert.equal(parseStrictInteger(value).ok, false);
  }
  assert.deepEqual(parseStrictInteger("9007199254740991"), { ok: true, value: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(parseStrictInteger("9007199254740992"), { ok: false, error: "unsafe_integer" });
  assert.deepEqual(parseStrictInteger("00012"), { ok: true, value: 12 });
});

test("sign and grouping opt in independently; malformed grouping rejected", () => {
  assert.deepEqual(parseStrictInteger("-1,234", { allowSign: true, allowGrouping: true }), { ok: true, value: -1234 });
  assert.deepEqual(parseStrictInteger("-0", { allowSign: true }), { ok: true, value: 0 });
  for (const value of ["1,23", "1234,567", "1,,234", ",123", "123,"]) {
    assert.equal(parseStrictInteger(value, { allowGrouping: true }).ok, false);
  }
  assert.equal(parseStrictInteger("1,234", { allowSign: true }).ok, false);
  assert.equal(parseStrictInteger("-123", { allowGrouping: true }).ok, false);
  assert.equal(parseStrictInteger("1".repeat(4097)).ok, false);
  assert.equal(parseStrictInteger("1", { allowSign: "yes" } as unknown as { allowSign: boolean }).ok, false);
});
