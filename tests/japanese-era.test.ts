import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw new Error(String(r.error));return r.value;};
import { formatJapaneseEra,createJapaneseEraParser,type JapaneseEraDefinition } from "../src/shared/date/japanese-era";
const eras:JapaneseEraDefinition[]=[{key:"h",nameJa:"平成",shortName:"H",effectiveFrom:"1989-01-08",effectiveTo:"2019-04-30"},{key:"r",nameJa:"令和",shortName:"R",effectiveFrom:"2019-05-01",effectiveTo:"2027-12-31"}];
const long={format:"longJapanese",allowGannen:true} as const;
const short={format:"shortSlash",allowGannen:false} as const;
test("318 V1 ISO source and Intl era presentation",()=>{
  const iso="2026-10-04";
  assert.equal(value(formatJapaneseEra(iso,"numeric")),"令和8年10月4日");
  assert.equal(iso,"2026-10-04");
  assert.equal(value(formatJapaneseEra("2019-04-30","gannen")),"平成31年4月30日");
  assert.equal(formatJapaneseEra("2026-02-29","numeric").ok,false);
});
test("318 V2 first year style is presentation only",()=>{
  assert.equal(value(formatJapaneseEra("2019-05-01","gannen")),"令和元年5月1日");
  assert.equal(value(formatJapaneseEra("2019-05-01","numeric")),"令和1年5月1日");
});
test("318 V3 opt-in era parsing boundary and strict grammar",()=>{
  const parser=value(createJapaneseEraParser({version:"fixture-v1",eras}));
  assert.equal(parser.version,"fixture-v1");
  assert.equal(value(parser.parse("H31/4/30",short)),"2019-04-30");
  assert.equal(value(parser.parse("R元年5月1日",long)),"2019-05-01");
  assert.equal(value(parser.parse("令和8年10月4日",long)),"2026-10-04");
  for(const s of ["H31/5/1","R1/4/30","R31/1/1","R8/2/29","R元/5/1"," R1/5/1","R01/5/1","R1/5/1\n","X1/5/1","令和1/5/1"]) assert.equal(parser.parse(s,short).ok,false,s);
  assert.equal(parser.parse("令和元年5月1日",{...long,allowGannen:false}).ok,false);
});
test("318 V3 rejects overlapping era metadata and duplicate aliases",()=>{
  const parser=createJapaneseEraParser({version:"v",eras:[eras[0],{...eras[1],shortName:"H"}]});
  assert.equal(parser.ok,false);
  assert.equal(createJapaneseEraParser({version:"v",eras:[eras[0],{...eras[1],effectiveFrom:"2019-04-30"}]}).ok,false);
  assert.equal(createJapaneseEraParser({version:"v",eras:[{...eras[0],effectiveTo:""}]}).ok,false);
});
