import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value = <T,E>(r: Result<T,E>):T => { if (!r.ok) throw new Error(String(r.error)); return r.value; };
import { normalizeJapanPostalCode, validateJapanPostalCodeShape, formatJapanPostalCode } from "../src/shared/postal/postal-code";
test("315 V1/V2 canonical postal code is a strict seven-digit string", () => {
  for (const s of ["００１－０００１","001-0001","0010001","００１-0001"]) assert.equal(value(normalizeJapanPostalCode(s)), "0010001");
  assert.equal(value(formatJapanPostalCode("0010001")), "001-0001");
  assert.equal(validateJapanPostalCodeShape("001-0001"), false);
  assert.equal(validateJapanPostalCodeShape("0010001"), true);
  for (const s of [10001,"10001","0010001\n","〒0010001"," 0010001","0010001 ","001−0001","001ー0001","001--0001","①010001","+0010001","0010-001"]) {
    assert.equal(normalizeJapanPostalCode(s).ok,false);
  }
});
