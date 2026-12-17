import { err, ok, type Result } from "../errors/result";
import { exactRecord, parseMoney, type Money } from "../number/money";
import { normalizeRate } from "../number/rational-rounding";
import { isTaxKey, isTaxTimestamp, isTreatment, parseTaxContext, parseTaxPolicy } from "./japan-consumption-tax-policy";
import { asciiCompare, groupKey, isJapanMoney, isTaxCalculation, parseTaxRequest, type TaxCalculation, type TaxGroup, type TaxTotals } from "./japan-consumption-tax-calculator";

export type TaxFact=Readonly<{resultId:string;version:string;calculatedAt:string;calculation:TaxCalculation}>;
export type TaxFactError="invalid_fact"|"nonfinal_calculation";
const records=new WeakSet<TaxFact>();
const totalsKeys=["taxExclusiveAmount","taxAmount","taxInclusiveAmount"] as const;
function totalsFrom(v:Record<string,unknown>):TaxTotals|undefined{
  const a=parseMoney(v.taxExclusiveAmount),b=parseMoney(v.taxAmount),c=parseMoney(v.taxInclusiveAmount);
  if(!a.ok||!b.ok||!c.ok||![a.value,b.value,c.value].every(isJapanMoney)||
    BigInt(a.value.amountMinor)+BigInt(b.value.amountMinor)!==BigInt(c.value.amountMinor))return undefined;
  return Object.freeze({taxExclusiveAmount:a.value,taxAmount:b.value,taxInclusiveAmount:c.value});
}
const amount=(m:Money)=>BigInt(m.amountMinor);
function keyList(value:unknown,max:number):readonly string[]|undefined{
  if(!Array.isArray(value)||value.length<1||value.length>max)return undefined;
  const keys:string[]=[];
  for(const k of value){if(!isTaxKey(k)||keys.includes(k))return undefined;keys.push(k);}
  if(keys.some((k,i)=>i>0&&asciiCompare(keys[i-1],k)>=0))return undefined;
  return Object.freeze(keys);
}
function parseCalculation(v:unknown):TaxCalculation|undefined{
  if(!exactRecord(v,["engineVersion","final","policy","context","input","groups","totals"])||
    !isTaxKey(v.engineVersion)||v.final!==true||!Array.isArray(v.groups)||v.groups.length<1||v.groups.length>64||
    !exactRecord(v.totals,totalsKeys))return undefined;
  const policy=parseTaxPolicy(v.policy),context=parseTaxContext(v.context),input=parseTaxRequest(v.input),totals=totalsFrom(v.totals);
  if(!policy.ok||!context.ok||!input.ok||!totals||context.value.mode==="preview"||policy.value.source.kind!=="fixture")return undefined;
  const p=policy.value,c=context.value,i=input.value;
  if(p.transactionType!==c.transactionType||i.transactionType!==c.transactionType||i.relevantDate!==c.relevantDate||
    c.relevantDate<p.effectiveFrom||(p.effectiveTo!==undefined&&c.relevantDate>=p.effectiveTo)||
    !p.enactedAt||p.enactedAt>c.knowledgeDate||p.legalStatus==="draft"||p.legalStatus==="announced"||
    ((p.legalStatus==="expired"||p.legalStatus==="superseded")&&c.mode!=="historical")||
    (i.transactionType==="qualified_invoice"&&p.rounding.scope!=="invoice_per_tax_rate"))return undefined;
  const byCategory=new Map(p.categories.map(x=>[x.key,x])),byLine=new Map(i.lines.map(x=>[x.id,x]));
  const seenLines=new Set<string>(),seenGroups=new Set<string>(),groups:TaxGroup[]=[];
  let net=0n,tax=0n,gross=0n,previous="";
  for(const raw of v.groups){
    if(!exactRecord(raw,[...totalsKeys,"treatment","rate","categoryKeys","lineIds"])||!isTreatment(raw.treatment)||
      !exactRecord(raw.rate,["numerator","denominator"]))return undefined;
    const rate=normalizeRate(raw.rate),categoryKeys=keyList(raw.categoryKeys,64),lineIds=keyList(raw.lineIds,1000),t=totalsFrom(raw);
    if(!rate.ok||rate.value.numerator!==raw.rate.numerator||rate.value.denominator!==raw.rate.denominator||!categoryKeys||!lineIds||!t)return undefined;
    const treatment=raw.treatment,key=groupKey({treatment,rate:rate.value});
    if(seenGroups.has(key)||(previous!==""&&asciiCompare(previous,key)>=0))return undefined;
    previous=key;seenGroups.add(key);
    const used=new Set<string>();
    let sum=0n;
    for(const id of lineIds){
      const line=byLine.get(id);
      if(!line||seenLines.has(id))return undefined;
      const category=byCategory.get(line.categoryKey);
      if(!category||groupKey(category)!==key)return undefined;
      seenLines.add(id);used.add(line.categoryKey);sum+=amount(line.amount);
    }
    if(categoryKeys.length!==used.size||!categoryKeys.every(k=>used.has(k)))return undefined;
    // Only source and accounting identities are checked. Never recompute tax using a rate.
    if(sum!==amount(i.sourceAmountBasis==="exclusive"?t.taxExclusiveAmount:t.taxInclusiveAmount)||
      (treatment!=="taxable"&&amount(t.taxAmount)!==0n))return undefined;
    net+=amount(t.taxExclusiveAmount);tax+=amount(t.taxAmount);gross+=amount(t.taxInclusiveAmount);
    groups.push(Object.freeze({...t,treatment,rate:rate.value,categoryKeys,lineIds}));
  }
  if(seenLines.size!==i.lines.length||net!==amount(totals.taxExclusiveAmount)||tax!==amount(totals.taxAmount)||gross!==amount(totals.taxInclusiveAmount))return undefined;
  return Object.freeze({engineVersion:v.engineVersion,final:true,policy:p,context:c,input:i,groups:Object.freeze(groups),totals});
}
// Only trusted historical storage should supply snapshots; structural validation is not authenticity.
export function deserializeTaxFact(v:unknown):Result<TaxFact,TaxFactError>{
  if(!exactRecord(v,["resultId","version","calculatedAt","calculation"])||!isTaxKey(v.resultId)||!isTaxKey(v.version)||!isTaxTimestamp(v.calculatedAt))return err("invalid_fact");
  const calculation=parseCalculation(v.calculation);
  if(!calculation)return err("invalid_fact");
  const fact=Object.freeze({resultId:v.resultId,version:v.version,calculatedAt:v.calculatedAt,calculation});
  records.add(fact);return ok(fact);
}
export function finalizeTaxFact(calculation:unknown,metadata:unknown):Result<TaxFact,TaxFactError>{
  if(!isTaxCalculation(calculation)||!calculation.final||calculation.policy.source.kind!=="fixture")return err("nonfinal_calculation");
  if(!exactRecord(metadata,["resultId","version","calculatedAt"]))return err("invalid_fact");
  return deserializeTaxFact({...metadata,calculation});
}
export type TaxReportData=Readonly<{resultId:string;version:string;policyKey:string;policyVersion:string;sourceAmountBasis:string;taxExclusiveAmount:string;taxAmount:string;taxInclusiveAmount:string}>;
export function projectTaxReportData(fact:unknown):Result<TaxReportData,TaxFactError>{
  if(typeof fact!=="object"||fact===null||!records.has(fact as TaxFact))return err("invalid_fact");
  const f=fact as TaxFact,t=f.calculation.totals;
  return ok(Object.freeze({resultId:f.resultId,version:f.version,policyKey:f.calculation.policy.key,policyVersion:f.calculation.policy.version,
    sourceAmountBasis:f.calculation.input.sourceAmountBasis,taxExclusiveAmount:t.taxExclusiveAmount.amountMinor,
    taxAmount:t.taxAmount.amountMinor,taxInclusiveAmount:t.taxInclusiveAmount.amountMinor}));
}
