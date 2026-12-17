import assert from "node:assert/strict";
import test from "node:test";
import { createTaxPolicyCatalog } from "../src/shared/tax/japan-consumption-tax-policy";
import { calculateJapanConsumptionTax } from "../src/shared/tax/japan-consumption-tax-calculator";
import { deserializeTaxFact, finalizeTaxFact, projectTaxReportData, type TaxReportData } from "../src/shared/tax/tax-calculation-fact";
import { buildReportViewModel, type ReportDefinition } from "../src/shared/report";
import type { Result } from "../src/shared/errors/result";
const value=<T,E>(r:Result<T,E>):T=>{if(!r.ok)throw Error(String(r.error));return r.value;};
const policy={key:"jp",version:"1",jurisdiction:"JP",transactionType:"qualified_invoice",legalStatus:"effective",effectiveFrom:"2026-01-01",enactedAt:"2025-12-01",source:{authority:"synthetic",url:"fixture:tax",sourceRevision:"1",retrievedAt:"2026-01-01T00:00:00Z",kind:"fixture"},categories:[{key:"a",treatment:"taxable",rate:{numerator:"1",denominator:"10"}}],rounding:{key:"invoice",version:"1",method:"floor",scope:"invoice_per_tax_rate",precision:0}};
const context={jurisdiction:"JP",transactionType:"qualified_invoice",relevantDate:"2026-12-17",knowledgeDate:"2026-12-17",mode:"final"};
const request={invoiceId:"inv1",transactionType:"qualified_invoice",relevantDate:"2026-12-17",sourceAmountBasis:"exclusive",lines:[{id:"1",categoryKey:"a",amount:{amountMinor:"100",currency:"JPY",scale:0}}]};
const metadata={resultId:"fact-1",version:"1",calculatedAt:"2026-12-17T00:00:00Z"};
const calculation=(p=policy,c:Record<string,unknown>=context)=>value(calculateJapanConsumptionTax(value(value(createTaxPolicyCatalog([p])).resolve(c)),request));
test("317 V12/V13: strict detached historical fact, preview and forged calculations refused",()=>{
  const r=calculation(),f=value(finalizeTaxFact(r,metadata)),serialized=JSON.stringify(f);
  assert.equal(finalizeTaxFact({...r},metadata).ok,false);
  assert.equal(finalizeTaxFact(calculation(policy,{...context,mode:"preview",policyKey:"jp",policyVersion:"1"}),metadata).ok,false);
  assert.equal(finalizeTaxFact(r,{...metadata,calculatedAt:"2026-02-30T00:00:00Z"}).ok,false);
  const raw=JSON.parse(serialized),loaded=value(deserializeTaxFact(raw));
  assert.deepEqual(loaded,f);raw.calculation.totals.taxAmount.amountMinor="12";
  assert.equal(deserializeTaxFact(raw).ok,false);assert.equal(loaded.calculation.totals.taxAmount.amountMinor,"10");
  const duplicate=JSON.parse(serialized);duplicate.calculation.groups[0].lineIds.push("1");
  assert.equal(deserializeTaxFact(duplicate).ok,false);
  assert.equal(deserializeTaxFact({...JSON.parse(serialized),extra:true}).ok,false);
  assert.ok(Object.isFrozen(loaded.calculation.policy.categories[0].rate));assert.ok(Object.isFrozen(loaded.calculation.totals));
  assert.equal(projectTaxReportData({...f}).ok,false);
  // A new policy produces a new fact; it cannot change the earlier historical snapshot.
  const newer={...policy,version:"2",categories:[{...policy.categories[0],rate:{numerator:"1",denominator:"100"}}]};
  const newFact=value(finalizeTaxFact(calculation(newer),{...metadata,resultId:"fact-2",version:"2"}));
  assert.equal(value(projectTaxReportData(newFact)).taxAmount,"1");assert.equal(value(projectTaxReportData(loaded)).taxAmount,"10");
});
test("317 V14/C7: #306 report uses historical amounts across template versions, no tax recomputation",()=>{
  const f=value(finalizeTaxFact(calculation(),metadata)),data=value(projectTaxReportData(f));
  const definition:ReportDefinition<TaxReportData>={key:"tax-report",version:"1",templateKey:"tax-html",templateVersion:"1",outputTypes:["html"],validateData(raw){
    if(raw!==data)throw Error("expected projected historical data");return data;
  }};
  const common={resourceRef:{type:"invoice",id:"inv1"},sourceSnapshot:{id:f.resultId,sourceVersion:f.version,capturedAt:"2026-12-17T00:00:00.000Z",masterRevisionRefs:["jp:1"]},generatedBy:"user-1",generatedAt:"2026-12-17T00:01:00.000Z",locale:"ja-JP",timezone:"Asia/Tokyo",data};
  const original=buildReportViewModel({...common,definition,generationIntent:"original"});
  const newer={...policy,version:"2",categories:[{...policy.categories[0],rate:{numerator:"1",denominator:"100"}}]};
  assert.equal(calculation(newer).totals.taxAmount.amountMinor,"1");
  const copy=buildReportViewModel({...common,definition:{...definition,templateVersion:"2"},generationIntent:"regenerated_copy"});
  assert.equal(original.data.taxAmount,"10");assert.equal(copy.data.taxAmount,"10");assert.equal(original.templateVersion,"1");assert.equal(copy.templateVersion,"2");
});
