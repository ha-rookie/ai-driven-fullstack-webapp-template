import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRate, roundRational } from "../src/shared/number/rational-rounding";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
test("317 V2/V8 B: exact rational normalization, signed rounding and bounds",()=>{
  assert.deepEqual(value(normalizeRate({numerator:"10",denominator:"100"})),{numerator:"1",denominator:"10"});
  assert.deepEqual(value(normalizeRate({numerator:"0",denominator:"1000000"})),{numerator:"0",denominator:"1"});
  for(const r of [{numerator:"1",denominator:"0"},{numerator:"2",denominator:"1"},{numerator:"01",denominator:"10"},{numerator:"-1",denominator:"10"},{numerator:"1",denominator:"1000001"},{numerator:1,denominator:"10"},{numerator:"1",denominator:"10\n"}])assert.equal(normalizeRate(r).ok,false);
  for(const [n,m,expected] of [[5n,"floor",2n],[-5n,"floor",-3n],[5n,"ceil",3n],[-5n,"ceil",-2n],[5n,"half_up",3n],[-5n,"half_up",-3n],[-5n,"truncate",-2n],[4n,"half_up",2n],[-4n,"half_up",-2n]] as const)assert.equal(value(roundRational(n,2n,m)),expected);
  assert.equal(value(roundRational(90071992547409935n,10n,"half_up")),9007199254740994n);
  assert.equal(roundRational(1n,0n,"floor").ok,false);assert.equal(roundRational(1n,2n,"unknown").ok,false);
  assert.equal(roundRational(10n**36n,1n,"floor").ok,false);assert.equal(roundRational(1n,10n**36n,"floor").ok,false);
});
