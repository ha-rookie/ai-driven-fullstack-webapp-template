import assert from "node:assert/strict";
import test from "node:test";
import type {Result} from "../src/shared/errors/result";
import {normalizeJapanPhone,validateJapanDomesticPhoneShape,validateJapanInternationalPhoneShape,createFixtureNumberingPlan,
  classifyJapanPhone,type ContactReferenceVersion,type JapanNumberingPlanProvider} from "../src/shared/contact/japan-phone";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
const v:ContactReferenceVersion={id:"phone-fixture",source:"fixture:synthetic",sourceStatus:"fixture",coverage:"fixture_scope",contentHash:"a".repeat(64),
  effectiveFrom:"2026-01-01",effectiveTo:"2027-01-01",retrievedAt:"2026-01-01T00:00:00Z",schemaVersion:"1"};
test("316 V1/V2/V3 strict width phone normalization and shape separation",()=>{
  for(const s of ["０９０－１２３４－５６７８","09012345678","＋８１　９０－１２３４－５６７８","(090) 1234-5678","（０９０）１２３４－５６７８"]){
    assert.deepEqual(value(normalizeJapanPhone(s)),{original:s,domestic:"09012345678",international:"+819012345678"});
  }
  for(const s of [null,9012345678," 09012345678","09012345678 ","090--1234-5678","090  1234-5678","09012345678\n","+8109012345678","+1 9012345678","00819012345678","09012345678x1","090−1234−5678","(090-1234)5678","0901234567①","09012345678/1"]){
    assert.equal(normalizeJapanPhone(s).ok,false);
  }
  assert.equal(validateJapanDomesticPhoneShape("090-1234-5678"),false);
  assert.equal(validateJapanInternationalPhoneShape("09012345678"),false);
  assert.equal(validateJapanDomesticPhoneShape("09012345678"),true);
  assert.equal(validateJapanInternationalPhoneShape("+819012345678"),true);
});
test("316 V4/V5/V13/V15 numbering plan fixture, date, failures, immutable history",async()=>{
  const code=value(normalizeJapanPhone("02001234567890")).domestic;
  assert.equal(value(normalizeJapanPhone("02001234567890")).international,"+812001234567890");
  assert.equal(normalizeJapanPhone("020012345678901").ok,false);
  const rows=[{prefix:"0200",category:"synthetic-m2m"}];
  const p=value(createFixtureNumberingPlan(v,rows));
  const date="2026-06-01";
  const first=await classifyJapanPhone(code,date,p);
  assert.equal(first.status,"found");
  if(first.status!=="found")throw Error("fixture");
  rows[0].category="other";
  const next=value(createFixtureNumberingPlan({...v,id:"v2"},rows));
  assert.equal(first.category,"synthetic-m2m");assert.equal(Object.isFrozen(first.datasetVersion),true);
  assert.equal((await classifyJapanPhone(code,date,next)).status,"found");
  assert.equal((await classifyJapanPhone("09012345678",date,p)).status,"not_found");
  assert.equal((await classifyJapanPhone(code,"2027-01-01",p)).status,"unavailable");
  let calls=0;
  const throwing:JapanNumberingPlanProvider={datasetVersion:()=>{calls++;return v;},classify:()=>{calls++;throw Error("private fixture");}};
  assert.equal((await classifyJapanPhone("bad",date,throwing)).status,"invalid_input");
  assert.equal(calls,0);
  assert.equal((await classifyJapanPhone(code,date,throwing)).status,"unavailable");
  const u:ContactReferenceVersion={...v,source:"project-source",sourceStatus:"unverified",coverage:"partial"};
  assert.equal((await classifyJapanPhone(code,date,{datasetVersion:()=>u,classify:()=>({status:"not_found",datasetVersion:u})})).status,"unavailable");
  assert.equal((await classifyJapanPhone(code,date,{datasetVersion:()=>v,classify:()=>({...first,domestic:"09012345678" as typeof code})})).status,"unavailable");
  assert.deepEqual(await classifyJapanPhone(code,date,{datasetVersion:()=>p.datasetVersion(),classify:(c,d)=>Promise.resolve(p.classify(c,d))}),first);
});
