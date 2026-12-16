import assert from "node:assert/strict";
import test from "node:test";
import type {Result} from "../src/shared/errors/result";
import {createFinancialNamePolicy,normalizeFinancialName,prepareFinancialNetworkName,type FinancialNameCharacterPolicy} from "../src/shared/contact/japan-financial-name";
import {maskPhone,presentSensitiveString} from "../src/shared/data-masking";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
const policy:FinancialNameCharacterPolicy={key:"fixture",version:"1",targetNetwork:"fixture",allowedCharacters:["ｶ","ﾞ","ﾅ"," "],conversionRules:[["ガ","ｶﾞ"],["ナ","ﾅ"]],maxLength:8};
const types={key:"types",version:"1",entries:[{key:"ordinary",label:"合成",networkCodes:{fixture:"1"}}]};
test("316 V10/V11/V12 explicit name mapping, original, loss policy and version",()=>{
  const p=value(createFinancialNamePolicy(policy));
  assert.equal(normalizeFinancialName("ガナ",p).ok,false);
  assert.deepEqual(value(normalizeFinancialName("ガナ",p,true)),{original:"ガナ",normalized:"ｶﾞﾅ",changed:true,lossy:true,policyKey:"fixture",policyVersion:"1",targetNetwork:"fixture"});
  for(const s of ["ガ名","ガ\n","?"," ","ガ".repeat(5)])assert.equal(normalizeFinancialName(s,p,true).ok,false);
  assert.equal(createFinancialNamePolicy({...policy,conversionRules:[["ガ",""]]}).ok,false);
  assert.equal(createFinancialNamePolicy({...policy,conversionRules:[["ガ","ｶ"],["ｶ","ﾅ"]]}).ok,false);
  assert.equal(createFinancialNamePolicy({...policy,allowedCharacters:["?"]}).ok,false);
  assert.equal(Object.isFrozen(p.conversionRules[0]),true);
  const next=value(createFinancialNamePolicy({...policy,version:"2"}));
  assert.equal(value(normalizeFinancialName("ガナ",p,true)).policyVersion,"1");
  assert.equal(value(normalizeFinancialName("ガナ",next,true)).policyVersion,"2");
});
test("316 V11/V14/V15 network guard and existing masking boundary",()=>{
  assert.equal(prepareFinancialNetworkName("ガナ",policy,types,"ordinary",{canEncode:()=>false},true).ok,false);
  assert.equal(prepareFinancialNetworkName("ガナ",policy,types,"ordinary",{canEncode:()=>{throw Error("private fixture");}},true).ok,false);
  assert.equal(value(prepareFinancialNetworkName("ガナ",policy,types,"ordinary",{canEncode:s=>s==="ｶﾞﾅ"},true)).networkCode,"1");
  assert.equal(prepareFinancialNetworkName("ガナ",policy,types,"unknown",{canEncode:()=>true},true).ok,false);
  assert.equal(maskPhone("09012345678").endsWith("5678"),true);
  // Account/name values must be omitted unless a project authorizes exposure.
  for(const s of ["0001234","合成名義"]) assert.deepEqual(presentSensitiveString(s,{}, {policy:{decide:()=>"omit"},mask:()=> "***"}),{decision:"omit"});
});
