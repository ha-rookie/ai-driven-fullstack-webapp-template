import assert from "node:assert/strict";
import test from "node:test";
import type { Result } from "../src/shared/errors/result";
const value = <T,E>(r: Result<T,E>):T => { if (!r.ok) throw new Error(String(r.error)); return r.value; };
import { normalizeJapanPostalCode } from "../src/shared/postal/postal-code";
import { createJapanPostalAddressProvider, lookupJapanPostalAddress, POSTAL_FORMAT_VERSION, POSTAL_SOURCE_URL,
  type PostalDatasetVersion, type PostalAddressRecord, type JapanPostalAddressProvider } from "../src/shared/postal/japan-postal-address";
const code=value(normalizeJapanPostalCode("0010001"));
const row: PostalAddressRecord={recordType:"general_address",municipalityCode:"01101",oldPostalCode:"001  ",postalCode:code,
  prefectureKana:"テスト",municipalityKana:"テストシ",townKana:"テストチョウ",prefecture:"合成県",municipality:"合成市",town:"以下に掲載がない場合",
  multiplePostalCodes:"0",koazaNumbering:"0",hasChome:"0",multipleTowns:"1",updated:"0",changeReason:"0"};
const v:PostalDatasetVersion={id:"fixture-v1",sourceUrl:"fixture:synthetic",sourceUpdatedAt:"2026-01-01",retrievedAt:"2026-01-02T00:00:00Z",
  formatVersion:POSTAL_FORMAT_VERSION,contentHash:"a".repeat(64),rowCount:1,uniqueCount:1,duplicateCount:0,sourceStatus:"fixture",coverage:"fixture_scope"};
test("315 V3 invalid shape never calls provider", async()=>{
  let calls=0;
  const p:JapanPostalAddressProvider={datasetVersion:()=>{calls++;return v;},lookupByPostalCode:()=>{calls++;throw Error("unexpected");}};
  assert.equal((await lookupJapanPostalAddress("bad",p)).status,"invalid_input");
  assert.equal(calls,0);
});
test("315 V4/V6 distinct postal candidates and exact duplicate evidence",async()=>{
  const p=value(createJapanPostalAddressProvider({...v,rowCount:4,uniqueCount:3,duplicateCount:1},[row,row,{...row,town:"別町"},{...row,hasChome:"1"}]));
  const found=await lookupJapanPostalAddress("001-0001",p);
  assert.equal(found.status,"found");
  assert.deepEqual(found.candidates.map(c=>[c.town,c.hasChome]),[[row.town,"0"],["別町","0"],[row.town,"1"]]);
  assert.equal((await lookupJapanPostalAddress("9999999",p)).status,"not_found");
  assert.equal((await lookupJapanPostalAddress("0010001",p,"business_office")).status,"unavailable");
  assert.equal(p.datasetVersion().duplicateCount,1);
  const single=value(createJapanPostalAddressProvider(v,[row]));
  assert.equal((await lookupJapanPostalAddress("0010001",single)).candidates.length,1);
});
test("315 V5 unverified absence, error, malformed results and coverage fail closed",async()=>{
  const u=value(createJapanPostalAddressProvider({...v,sourceStatus:"official_unverified",coverage:"nationwide_general_address",sourceUrl:POSTAL_SOURCE_URL},[row]));
  assert.equal((await lookupJapanPostalAddress("9999999",u)).status,"unavailable");
  const p=value(createJapanPostalAddressProvider(v,[row]));
  const found=await p.lookupByPostalCode(code,"general_address");
  assert.equal(found.status,"found");
  if(found.status!=="found") return;
  const invalidResults=[
    {...found,candidates:[]},{...found,candidates:[{...found.candidates[0],postalCode:"9999999"}]},
    {...found,datasetVersion:{...v,id:"different"}},{...found,candidates:[{...found.candidates[0],sourceDatasetVersion:"different"}]},
    {...found,candidates:[found.candidates[0],found.candidates[0]]},
    {...found,candidates:[{...found.candidates[0],recordType:"business_office"}]},
    {status:"not_found",candidates:found.candidates,datasetVersion:v},
  ];
  for(const result of invalidResults){
    const bad:JapanPostalAddressProvider={datasetVersion:()=>v,lookupByPostalCode:()=>result as never};
    assert.equal((await lookupJapanPostalAddress(code,bad)).status,"unavailable");
  }
  const throwing:JapanPostalAddressProvider={datasetVersion:()=>v,lookupByPostalCode:async()=>{throw Error("private postal address");}};
  assert.deepEqual(await lookupJapanPostalAddress(code,throwing),{status:"unavailable",candidates:[]});
});
test("315 V10 immutable past decision and dataset version",async()=>{
  const mutable={...row};
  const old=value(createJapanPostalAddressProvider(v,[mutable]));
  const first=await lookupJapanPostalAddress(code,old);
  mutable.town="変更後";
  const next=value(createJapanPostalAddressProvider({...v,id:"fixture-v2"},[mutable]));
  const second=await lookupJapanPostalAddress(code,next);
  assert.equal(first.candidates[0].town,row.town);
  assert.equal(first.candidates[0].sourceDatasetVersion,"fixture-v1");
  assert.equal(second.candidates[0].town,"変更後");
  assert.equal(Object.isFrozen(first.candidates),true);
  assert.equal(Object.isFrozen(first.candidates[0]),true);
});
test("315 V11/V13 provider replacement and safe diagnostics do not emit raw addresses",async()=>{
  const p=value(createJapanPostalAddressProvider(v,[row]));
  const adapter:JapanPostalAddressProvider={datasetVersion:()=>p.datasetVersion(),lookupByPostalCode:async(c,t)=>p.lookupByPostalCode(c,t)};
  assert.deepEqual(await lookupJapanPostalAddress(code,p),await lookupJapanPostalAddress(code,adapter));
  const logged:unknown[]=[];
  const oldLog=console.log,oldError=console.error,oldWarn=console.warn;
  try {
    console.log=(...args:unknown[])=>{logged.push(args);};
    console.error=console.warn=console.log;
    const bad:JapanPostalAddressProvider={datasetVersion:()=>v,lookupByPostalCode:()=>{throw Error("private postal address");}};
    assert.deepEqual(await lookupJapanPostalAddress(code,bad),{status:"unavailable",candidates:[]});
    assert.deepEqual(logged,[]);
  } finally { console.log=oldLog;console.error=oldError;console.warn=oldWarn; }
});
