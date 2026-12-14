import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createFixedClock } from "../src/shared/runtime/clock";
import { JAPAN_HOLIDAY_SOURCE } from "../src/shared/date/japan-public-holiday";
import { importJapanPublicHolidayCsv, HOLIDAY_CSV_HEADER, HOLIDAY_CSV_MAX_BYTES, HOLIDAY_CSV_MAX_ROWS,
  type HolidayCsvImportOptions, type HolidayClassification } from "../src/shared/date/japan-public-holiday-import";
import type { Result } from "../src/shared/errors/result";
const value = <T,E>(r: Result<T,E>): T => { if (!r.ok) throw new Error(String(r.error)); return r.value; };
const encode = (s: string) => new TextEncoder().encode(s);
const source = (rows: readonly string[]) => encode(HOLIDAY_CSV_HEADER+"\r\n"+rows.join("\r\n")+"\r\n");
const options = (year = "2026"): HolidayCsvImportOptions => ({encoding:"utf-8",version:{
  id:"annual-fixture-"+year,sourceUrl:JAPAN_HOLIDAY_SOURCE,
  retrievedAt:createFixedClock("2026-12-14T00:00:00Z").now().toISOString(),
  coverageFrom:year+"-01-01",coverageTo:year+"-12-31",complete:true,
  provenance:"fixture",verificationEvidence:"Cabinet Office annual table transcribed test fixture; not raw official CSV",
}});
// Annual table https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html, not original CSV.
const y2026 = ["1/1,元日","1/12,成人の日","2/11,建国記念の日","2/23,天皇誕生日","3/20,春分の日",
  "4/29,昭和の日","5/3,憲法記念日","5/4,みどりの日","5/5,こどもの日","5/6,休日",
  "7/20,海の日","8/11,山の日","9/21,敬老の日","9/22,休日","9/23,秋分の日",
  "10/12,スポーツの日","11/3,文化の日","11/23,勤労感謝の日"];
const y2027 = ["1/1,元日","1/11,成人の日","2/11,建国記念の日","2/23,天皇誕生日","3/21,春分の日",
  "3/22,休日","4/29,昭和の日","5/3,憲法記念日","5/4,みどりの日","5/5,こどもの日",
  "7/19,海の日","8/11,山の日","9/20,敬老の日","9/23,秋分の日","10/11,スポーツの日",
  "11/3,文化の日","11/23,勤労感謝の日"];
const classification: HolidayClassification[] = [
  {date:"2026-05-06",nameOfficialJa:"休日",kind:"substitute_holiday",evidence:"Cabinet Office 2026 table: Article 3 paragraph 2"},
  {date:"2026-09-22",nameOfficialJa:"休日",kind:"citizens_holiday",evidence:"Cabinet Office 2026 table: Article 3 paragraph 3"},
];
test("V3/V4/V8 complete annual-table UTF-8 fixtures 2026 and 2027, raw SHA-256", async () => {
  const raw = source(y2026.map(x=>"2026/"+x));
  const a = value(await importJapanPublicHolidayCsv(raw,{...options(),classification}));
  const b = value(await importJapanPublicHolidayCsv(source(y2027.map(x=>"2027/"+x)),{...options("2027"),classification:[
    {date:"2027-03-21",nameOfficialJa:"春分の日",kind:"national_holiday",evidence:"Cabinet Office 2027 table"},
    {date:"2027-03-22",nameOfficialJa:"休日",kind:"substitute_holiday",evidence:"Cabinet Office 2027 table: Article 3 paragraph 2"},
  ]}));
  assert.equal(value(a.listHolidays("2026-01-01","2026-12-31")).length,18);
  assert.equal(value(b.listHolidays("2027-01-01","2027-12-31")).length,17);
  assert.equal(value(a.getHoliday("2026-05-06"))?.kind,"substitute_holiday");
  assert.equal(value(a.getHoliday("2026-09-22"))?.kind,"citizens_holiday");
  assert.equal(value(b.getHoliday("2027-03-21"))?.nameOfficialJa,"春分の日");
  assert.equal(value(b.getHoliday("2027-03-22"))?.kind,"substitute_holiday");
  assert.equal(value(a.getHoliday("2026-01-01"))?.kind,"official-unclassified");
  assert.equal(a.datasetVersion().contentHash,createHash("sha256").update(raw).digest("hex"));
  assert.equal(a.datasetVersion().provenance,"fixture");
});
test("explicit Shift_JIS fixture and UTF-8 BOM/LF, historical known holiday only", async () => {
  // Python shift_jis encoding of contracted header + 1955/1/1,元日 CRLF; not original CSV.
  const raw = Uint8Array.from(Buffer.from("8d9196af82cc8f6a93fa81458b7893fa8c8e93fa2c8d9196af82cc8f6a93fa81458b7893fa96bc8fcc0d0a313935352f312f312c8cb393fa0d0a","hex"));
  const historic: HolidayCsvImportOptions = {...options("1955"),encoding:"shift_jis",version:{
    ...options("1955").version,coverageFrom:"1955-01-01",coverageTo:"1955-01-01",complete:true,
    verificationEvidence:"historical fixture: 元日 under holiday law; single-day scope, not original CSV",
  }};
  const p = value(await importJapanPublicHolidayCsv(raw,historic));
  assert.equal(value(p.getHoliday("1955-01-01"))?.nameOfficialJa,"元日");
  assert.equal(p.datasetVersion().contentHash,createHash("sha256").update(raw).digest("hex"));
  assert.equal(p.getHoliday("1955-01-02").ok,false);
  assert.equal((await importJapanPublicHolidayCsv(raw,{...historic,encoding:"utf-8"})).ok,false);
  const bom = encode("\ufeff"+HOLIDAY_CSV_HEADER+"\n2026/1/1,元日\n");
  const u = value(await importJapanPublicHolidayCsv(bom,{...options(),version:{...options().version,complete:false}}));
  assert.equal(value(u.getHoliday("2026-01-01"))?.nameOfficialJa,"元日");
  assert.equal(u.getHoliday("2026-01-02").ok,false);
});
test("V6/V7 malformed profile, missing/extra cells, invalid bytes/date, duplicate, bounds fail closed", async () => {
  for (const bytes of [encode("<html>error</html>"),encode("wrong,header\n2026/1/1,元日"),
    encode("国民の祝日・休日名称,国民の祝日・休日月日\n元日,2026/1/1"),
    source(["2026/1/1,元日,extra"]),source(["2026/1/1"]),source(["2026/1/1, "]),
    source(["2026/2/30,休日"]),source(["2026-01-01,元日"]),source(["2027/1/1,元日"]),
    source(["2026/1/1,元日","2026/01/01,元日"]),source(["2026/1/1,\"bad"]),
    source(["2026/1/1,\ufffd"]),encode(HOLIDAY_CSV_HEADER+"\r2026/1/1,元日"),
    new Uint8Array([0xff,0xff]),new Uint8Array(HOLIDAY_CSV_MAX_BYTES+1),
    source(Array<string>(HOLIDAY_CSV_MAX_ROWS+1).fill("2026/1/1,元日"))]) {
    assert.equal((await importJapanPublicHolidayCsv(bytes,options())).ok,false);
  }
  assert.equal((await importJapanPublicHolidayCsv(new Uint8Array([0x82]),{...options(),encoding:"shift_jis"})).ok,false);
  assert.equal((await importJapanPublicHolidayCsv(source(["2026/1/1,元日"]),{...options(),encoding:"auto" as "utf-8"})).ok,false);
});
test("classification requires exact matching row and evidence; no name-based inference", async () => {
  const raw = source(["2026/5/6,休日"]);
  const a = value(await importJapanPublicHolidayCsv(raw,{...options(),version:{...options().version,complete:false}}));
  assert.equal(value(a.getHoliday("2026-05-06"))?.kind,"official-unclassified");
  for (const c of [[{...classification[0],nameOfficialJa:"別名"}],[classification[1]],
    [classification[0],classification[0]],[{...classification[0],evidence:""}]]) {
    assert.equal((await importJapanPublicHolidayCsv(raw,{...options(),classification:c})).ok,false);
  }
});
