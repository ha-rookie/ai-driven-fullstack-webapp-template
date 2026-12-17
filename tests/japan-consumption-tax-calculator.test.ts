import assert from "node:assert/strict";
import test from "node:test";
import { createTaxPolicyCatalog } from "../src/shared/tax/japan-consumption-tax-policy";
import { calculateJapanConsumptionTax } from "../src/shared/tax/japan-consumption-tax-calculator";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
const policy={key:"jp",version:"1",jurisdiction:"JP",transactionType:"qualified_invoice",legalStatus:"effective",effectiveFrom:"2026-01-01",enactedAt:"2025-12-01",source:{authority:"synthetic",url:"fixture:tax",sourceRevision:"1",retrievedAt:"2026-01-01T00:00:00Z",kind:"fixture"},
 categories:[{key:"a",treatment:"taxable",rate:{numerator:"10",denominator:"100"}},{key:"b",treatment:"taxable",rate:{numerator:"1",denominator:"10"}},{key:"r",treatment:"taxable",rate:{numerator:"8",denominator:"100"}},...["zero_rated","exempt","non_taxable","out_of_scope"].map(treatment=>({key:treatment,treatment,rate:{numerator:"0",denominator:"1"}}))],
 rounding:{key:"invoice",version:"1",method:"floor",scope:"invoice_per_tax_rate",precision:0}};
const context={jurisdiction:"JP",transactionType:"qualified_invoice",relevantDate:"2026-12-17",knowledgeDate:"2026-12-17",mode:"final"};
const token=(p=policy,c=context)=>value(value(createTaxPolicyCatalog([p])).resolve(c));
const line=(id:string,categoryKey:string,amountMinor:string)=>({id,categoryKey,amount:{amountMinor,currency:"JPY",scale:0}});
const req=(lines:ReturnType<typeof line>[],basis="exclusive")=>({invoiceId:"inv1",transactionType:"qualified_invoice",relevantDate:"2026-12-17",sourceAmountBasis:basis,lines});
const calc=(lines:ReturnType<typeof line>[],basis="exclusive")=>value(calculateJapanConsumptionTax(token(),req(lines,basis)));
test("317 V6/V7/V9/V10: one rounding per canonical rate; separate zero treatments",()=>{
  const lines=[line("1","a","15"),line("2","b","15"),line("3","r","7"),line("4","r","7"),...["zero_rated","exempt","non_taxable","out_of_scope"].map((k,i)=>line(String(i+5),k,"1"))];
  const r=calc(lines);
  assert.equal(r.groups.length,6);assert.equal(r.totals.taxAmount.amountMinor,"4");
  assert.equal(r.totals.taxExclusiveAmount.amountMinor,"48");assert.equal(r.totals.taxInclusiveAmount.amountMinor,"52");
  const a=r.groups.find(g=>g.rate.numerator==="1"&&g.rate.denominator==="10");
  assert.equal(a?.taxAmount.amountMinor,"3");assert.deepEqual(a?.categoryKeys,["a","b"]);assert.equal(r.groups.find(g=>g.rate.numerator==="2")?.taxAmount.amountMinor,"1");
  assert.deepEqual(calc([...lines].reverse()),r);
  assert.equal(calc([line("1","a","110")],"inclusive").totals.taxExclusiveAmount.amountMinor,"100");
  assert.equal(calc([line("1","r","108")],"inclusive").totals.taxAmount.amountMinor,"8");
  assert.equal(calc([line("1","a","105")],"inclusive").totals.taxExclusiveAmount.amountMinor,"96");
});
test("317 V2/V8/V11/V12: large integers, signed adjustment, forged token, strict requests",()=>{
  const t=token(),base=req([line("1","a","15")]);
  assert.equal(calc([line("1","a","90071992547409930")]).totals.taxAmount.amountMinor,"9007199254740993");
  assert.equal(calculateJapanConsumptionTax({...t},base).ok,false);
  for(const bad of [{...base,taxRate:"10"},{...base,lines:[{...base.lines[0],rate:"10"}]},{...base,lines:[{...base.lines[0],sourceAmountBasis:"inclusive"}]},{...base,lines:[{...base.lines[0],amount:{...base.lines[0].amount,currency:"USD"}}]},{...base,lines:[base.lines[0],base.lines[0]]},{...base,lines:[]},{...base,relevantDate:"2026-12-18"},{...base,lines:[line("1","unknown","1")]}])assert.equal(calculateJapanConsumptionTax(t,bad).ok,false);
  const signed=req([line("1","a","-15"),line("2","a","15")]);
  assert.equal(calculateJapanConsumptionTax(t,signed).ok,false);
  assert.equal(value(calculateJapanConsumptionTax(t,signed,{allowSignedAdjustment:true})).totals.taxAmount.amountMinor,"0");
  const half=token({...policy,rounding:{...policy.rounding,method:"half_up"}});
  assert.equal(value(calculateJapanConsumptionTax(half,req([line("1","a","15")]))).totals.taxAmount.amountMinor,"2");
  assert.equal(value(calculateJapanConsumptionTax(half,req([line("1","a","-15")]),{allowSignedAdjustment:true})).totals.taxAmount.amountMinor,"-2");
  const wrongScope=token({...policy,rounding:{...policy.rounding,scope:"transaction_per_tax_rate"}});
  assert.equal(calculateJapanConsumptionTax(wrongScope,base).ok,false);
  assert.equal(calculateJapanConsumptionTax(t,req([line("1","a","999999999999999999999999")])).ok,false);
  assert.equal(calculateJapanConsumptionTax(t,req(Array.from({length:1001},(_,i)=>line(String(i),"a","0")))).ok,false);
  const r=value(calculateJapanConsumptionTax(t,base));base.lines[0].amount.amountMinor="1";
  assert.equal(r.input.lines[0].amount.amountMinor,"15");assert.ok(Object.isFrozen(r.groups[0].lineIds));assert.equal(r.engineVersion,"1");
});
