import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value = <T,E>(r: Result<T,E>):T => { if (!r.ok) throw new Error(String(r.error)); return r.value; };
import { createHash } from "node:crypto";
import { importJapanPostalCsv, POSTAL_CSV_MAX_BYTES, type PostalImportOptions } from "../src/shared/postal/japan-postal-import";
import { lookupJapanPostalAddress, POSTAL_SOURCE_URL } from "../src/shared/postal/japan-postal-address";
const options:PostalImportOptions={id:"synthetic-v1",sourceUrl:"fixture:synthetic",sourceUpdatedAt:"2026-01-01",retrievedAt:"2026-01-02T00:00:00Z",
  sourceStatus:"fixture",coverage:"fixture_scope"};
const bytes=(s:string)=>new TextEncoder().encode(s);
const line=(code="0010001",town="合成町")=>'01101,"001  ","'+code+'","ゴウセイ","ゴウセイシ","ゴウセイチョウ","合成県","合成市","'+town+'",0,0,0,1,0,0\r\n';
const sha=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
test("315 V7 synthetic official-layout CSV preserves columns and source order",async()=>{
  const data=bytes(line()+line("0010001","別町域")+line());
  const p=value(await importJapanPostalCsv(data,options));
  const v=p.datasetVersion();
  assert.equal(v.rowCount,3); assert.equal(v.uniqueCount,2); assert.equal(v.duplicateCount,1);
  const result=await lookupJapanPostalAddress("0010001",p);
  assert.deepEqual(result.candidates.map(r=>r.town),["合成町","別町域"]);
  assert.equal(result.candidates[0].oldPostalCode,"001  ");
  assert.equal(result.candidates[0].multipleTowns,"1");
  assert.equal(v.contentHash,sha(data));
  assert.equal(v.sourceStatus,"fixture");
});
test("315 V8 strict layout rejects malformed or unsupported data",async()=>{
  for(const s of ["", "\ufeff"+line(),line().replace("\r\n","\n"),line().replace("\r\n","\r"),
    line().replace('"0010001"','"10001"'),line().replace('"0010001"',"0010001"),
    line().replace(",0,0\r\n",",2,6\r\n"),line().replace('"合成町"','"合成\n町"'),
    line().replace('"合成町"','"合成\u0000町"'),line().replace('"合成町"','"'+ "a".repeat(4097)+'"'),
    line().replace(",0,0\r\n",",0\r\n"),line().replace(",0,0\r\n",",0,0,0\r\n"),'<html>error</html>', 'header,header',
    line().replace('"合成町"','"unclosed'),
  ]) assert.equal((await importJapanPostalCsv(bytes(s),options)).ok,false);
  for(const b of [new Uint8Array([0xff]),new Uint8Array([0x50,0x4b,3,4]),new Uint8Array(POSTAL_CSV_MAX_BYTES+1)])
    assert.equal((await importJapanPostalCsv(b,options)).ok,false);
});
test("315 V9 hash/count/provenance guard and explicit verification evidence",async()=>{
  const b=bytes(line()),h=sha(b);
  assert.equal((await importJapanPostalCsv(b,{...options,expectedContentHash:"0".repeat(64)})).ok,false);
  assert.equal((await importJapanPostalCsv(b,{...options,expectedRowCount:2})).ok,false);
  assert.equal((await importJapanPostalCsv(b,{...options,retrievedAt:"2026-02-31T00:00:00Z"})).ok,false);
  const unverified={...options,sourceStatus:"official_unverified",coverage:"nationwide_general_address",sourceUrl:POSTAL_SOURCE_URL} as const;
  const p=value(await importJapanPostalCsv(b,unverified));
  assert.equal((await lookupJapanPostalAddress("9999999",p)).status,"unavailable");
  // Synthetic evidence tests the gate, not the truth of an official snapshot.
  const verified={...unverified,sourceStatus:"official_verified"} as const;
  assert.equal((await importJapanPostalCsv(b,verified)).ok,false);
  const evidence={expectedContentHash:h,expectedRowCount:1,evidenceRef:"synthetic gate fixture only",
    independentComparison:"all_rows_equal",sourceUrl:POSTAL_SOURCE_URL,sourceUpdatedAt:options.sourceUpdatedAt} as const;
  assert.equal((await importJapanPostalCsv(b,{...verified,verification:{...evidence,expectedRowCount:2}})).ok,false);
  assert.equal((await importJapanPostalCsv(bytes(line("0010002")),{...verified,verification:evidence})).ok,false);
  const accepted=value(await importJapanPostalCsv(b,{...verified,verification:evidence}));
  assert.equal((await lookupJapanPostalAddress("9999999",accepted)).status,"not_found");
  assert.equal(Object.isFrozen(accepted.datasetVersion().verification),true);
});
test("315 V12 synthetic national scale 125000 rows, indexed lookup, offline",async()=>{
  const count=125000;
  const data=bytes(Array.from({length:count},(_,i)=>line(String(i).padStart(7,"0"))).join(""));
  assert.ok(data.length < POSTAL_CSV_MAX_BYTES);
  const started=performance.now(),before=process.memoryUsage().rss;
  const p=value(await importJapanPostalCsv(data,options));
  const version=p.datasetVersion();
  assert.equal(version.rowCount,count);assert.equal(version.uniqueCount,count);
  assert.equal(version.duplicateCount,0);assert.equal(version.contentHash,sha(data));
  for(const i of [0,62500,124999]){
    const code=String(i).padStart(7,"0"),r=await lookupJapanPostalAddress(code,p);
    assert.equal(r.status,"found");assert.equal(r.candidates[0].postalCode,code);
  }
  assert.equal((await lookupJapanPostalAddress("9999999",p)).status,"not_found");
  // Measurement only, no fixed machine-performance guarantee.
  console.log("315 synthetic scale rows=%d bytes=%d elapsedMs=%d rssDeltaBytes=%d", count,data.length,Math.round(performance.now()-started),process.memoryUsage().rss-before);
});
