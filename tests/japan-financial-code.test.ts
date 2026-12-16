import assert from "node:assert/strict";
import test from "node:test";
import type {Result} from "../src/shared/errors/result";
import {normalizeJapanBankCode,normalizeJapanBranchCode,validateJapanBankCodeShape,normalizeAccountNumber,validateAccountNumberShape,
  createAccountTypeVocabulary,mapAccountType} from "../src/shared/contact/japan-financial-code";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
test("316 V6/V8 financial codes and variable account lengths preserve zeros",()=>{
  assert.equal(value(normalizeJapanBankCode("００１２")),"0012");assert.equal(value(normalizeJapanBranchCode("０１２")),"012");
  assert.equal(validateJapanBankCodeShape("００１２"),false);
  for(const x of [12,"12","00-12","0012 ","①001","0012\n"])assert.equal(normalizeJapanBankCode(x).ok,false);
  for(const x of [12,"12","0-12","012 ","①01"])assert.equal(normalizeJapanBranchCode(x).ok,false);
  const p={key:"fixture",version:"1",minLength:5,maxLength:8};
  assert.equal(value(normalizeAccountNumber("００１２３",p)),"00123");
  assert.equal(value(normalizeAccountNumber("00012345",p)),"00012345");
  assert.equal(validateAccountNumberShape("００１２３",p),false);
  for(const x of [12345,"1234","123456789","001-23"," 00123"])assert.equal(normalizeAccountNumber(x,p).ok,false);
  assert.equal(normalizeAccountNumber("00123",{...p,maxLength:33}).ok,false);
});
test("316 V9 account vocabulary separates labels and network codes without fallback",()=>{
  const mappings={fixture:"01"};
  const p=value(createAccountTypeVocabulary({key:"type",version:"v1",entries:[{key:"ordinary",label:"合成普通",networkCodes:mappings},{key:"other",label:"合成別種"}]}));
  mappings.fixture="99";
  assert.deepEqual(value(mapAccountType(p,"ordinary","fixture")),{domainKey:"ordinary",networkCode:"01",policyVersion:"v1"});
  assert.equal(mapAccountType(p,"other","fixture").ok,false);
  assert.equal(mapAccountType(p,"missing","fixture").ok,false);
  assert.equal(mapAccountType(p,"ordinary","missing").ok,false);
  assert.equal(createAccountTypeVocabulary({...p,entries:[p.entries[0],p.entries[0]]}).ok,false);
  assert.equal(Object.isFrozen(p.entries[0].networkCodes),true);
});
