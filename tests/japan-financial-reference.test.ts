import assert from "node:assert/strict";
import test from "node:test";
import type {Result} from "../src/shared/errors/result";
import {normalizeJapanBankCode,normalizeJapanBranchCode} from "../src/shared/contact/japan-financial-code";
import {createJapanFinancialReferenceSnapshot,lookupJapanFinancialReference,type JapanFinancialInstitutionProvider} from "../src/shared/contact/japan-financial-reference";
import type {ContactReferenceVersion} from "../src/shared/contact/japan-phone";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
const bank=value(normalizeJapanBankCode("0001")), other=value(normalizeJapanBankCode("0002")), missing=value(normalizeJapanBankCode("9999"));
const branch=value(normalizeJapanBranchCode("001"));
const date="2026-06-01";
const v:ContactReferenceVersion={id:"financial-fixture",source:"fixture:synthetic",sourceStatus:"fixture",coverage:"fixture_scope",
  contentHash:"b".repeat(64),effectiveFrom:"2026-01-01",effectiveTo:"2027-01-01",retrievedAt:"2026-01-01T00:00:00Z",schemaVersion:"1"};
test("316 V7/V13/V15 reference lookup, scope, empty branch set, immutable history and adapter",async()=>{
  const banks=[{bankCode:bank,name:"合成銀行A"},{bankCode:other,name:"合成銀行B"}];
  const branches=[{bankCode:bank,branchCode:branch,name:"合成支店"}];
  const p=value(createJapanFinancialReferenceSnapshot(v,banks,branches));
  const q={kind:"branch",bankCode:bank,branchCode:branch} as const;
  const r=await lookupJapanFinancialReference(q,date,p);
  assert.equal(r.status,"found");if(r.status!=="found")throw Error("fixture");
  assert.equal(r.branches[0].name,"合成支店");
  const empty=await lookupJapanFinancialReference({kind:"branches",bankCode:other},date,p);
  assert.equal(empty.status,"found");if(empty.status==="found")assert.equal(empty.branches.length,0);
  assert.equal((await lookupJapanFinancialReference({kind:"branches",bankCode:missing},date,p)).status,"not_found");
  const search=await lookupJapanFinancialReference({kind:"search",text:"合成",match:"prefix"},date,p);
  assert.equal(search.status,"found");if(search.status==="found")assert.equal(search.institutions.length,2);
  assert.equal((await lookupJapanFinancialReference({kind:"search",text:"合成",match:"exact"},date,p)).status,"not_found");
  assert.equal((await lookupJapanFinancialReference(q,"2027-01-01",p)).status,"unavailable");
  branches[0].name="合成改名";banks[0].name="合成更新";
  const next=value(createJapanFinancialReferenceSnapshot({...v,id:"v2"},banks,branches));
  assert.equal(r.branches[0].name,"合成支店");assert.equal(r.datasetVersion.id,v.id);assert.equal(Object.isFrozen(r.branches[0]),true);
  assert.equal((await lookupJapanFinancialReference(q,date,next)).status,"found");
  const adapter:JapanFinancialInstitutionProvider={...p,getBranch:(b,s,d)=>Promise.resolve(p.getBranch(b,s,d))};
  assert.deepEqual(await lookupJapanFinancialReference(q,date,adapter),r);
  assert.equal(createJapanFinancialReferenceSnapshot(v,[banks[0],banks[0]],branches).ok,false);
  assert.equal(createJapanFinancialReferenceSnapshot(v,[],branches).ok,false);
  assert.equal(createJapanFinancialReferenceSnapshot(v,banks,[branches[0],branches[0]]).ok,false);
});
test("316 V7/V14 malformed provider, unverified absence and bounds fail closed",async()=>{
  const banks=[{bankCode:bank,name:"合成銀行"}];
  const p=value(createJapanFinancialReferenceSnapshot(v,banks,[]));
  let calls=0;
  const bad:JapanFinancialInstitutionProvider={...p,datasetVersion:()=>{calls++;return v;},getInstitution:()=>{calls++;throw Error("private account fixture");}};
  const q={kind:"institution",bankCode:bank} as const;
  const logs:unknown[]=[];const old=console.error,oldLog=console.log,oldWarn=console.warn;
  try{
    console.log=console.error=console.warn=(...args:unknown[])=>{logs.push(args);};
    assert.equal((await lookupJapanFinancialReference({...q,bankCode:"1" as typeof bank},date,bad)).status,"invalid_input");assert.equal(calls,0);
    assert.equal((await lookupJapanFinancialReference(q,date,bad)).status,"unavailable");assert.deepEqual(logs,[]);
  }finally{console.error=old;console.log=oldLog;console.warn=oldWarn;}
  const unverified=value(createJapanFinancialReferenceSnapshot({...v,source:"project-source",sourceStatus:"unverified",coverage:"partial"},banks,[]));
  assert.equal((await lookupJapanFinancialReference({kind:"institution",bankCode:missing},date,unverified)).status,"unavailable");
  assert.equal((await lookupJapanFinancialReference({kind:"branches",bankCode:bank},date,unverified)).status,"unavailable");
  const malformed:JapanFinancialInstitutionProvider={...p,getInstitution:()=>({status:"found",institutions:[{bankCode:other,name:"合成"}],branches:[],datasetVersion:v})};
  assert.equal((await lookupJapanFinancialReference(q,date,malformed)).status,"unavailable");
  const many=Array.from({length:101},(_,i)=>({bankCode:bank,branchCode:value(normalizeJapanBranchCode(String(i).padStart(3,"0"))),name:"合成"}));
  const bounded=value(createJapanFinancialReferenceSnapshot(v,banks,many));
  assert.equal((await lookupJapanFinancialReference({kind:"branches",bankCode:bank},date,bounded)).status,"unavailable");
  assert.equal((await lookupJapanFinancialReference({kind:"search",text:"x".repeat(129),match:"prefix"},date,p)).status,"invalid_input");
});
