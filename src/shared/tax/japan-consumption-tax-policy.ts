import { err, ok, type Result } from "../errors/result";
import { parseLocalDate } from "../date/local-date";
import { exactRecord } from "../number/money";
import { isRoundingMethod, normalizeRate, type RationalRate, type RoundingMethod } from "../number/rational-rounding";

export type LegalStatus="draft"|"announced"|"enacted"|"effective"|"expired"|"superseded";
export type Treatment="taxable"|"zero_rated"|"exempt"|"non_taxable"|"out_of_scope";
export type RoundingScope="invoice_per_tax_rate"|"transaction_per_tax_rate";
export type PolicyMode="final"|"historical"|"preview";
export type TaxSource=Readonly<{authority:string;url:string;sourceRevision:string;retrievedAt:string;kind:"fixture"|"official_unverified"}>;
export type TaxCategory=Readonly<{key:string;rate:RationalRate;treatment:Treatment}>;
export type TaxRounding=Readonly<{key:string;version:string;method:RoundingMethod;scope:RoundingScope;precision:0}>;
export type TaxPolicy=Readonly<{
  key:string;version:string;jurisdiction:"JP";transactionType:string;legalStatus:LegalStatus;
  effectiveFrom:string;effectiveTo?:string;publishedAt?:string;enactedAt?:string;
  source:TaxSource;categories:readonly TaxCategory[];rounding:TaxRounding;
}>;
export type TaxContext=Readonly<{jurisdiction:"JP";transactionType:string;relevantDate:string;knowledgeDate:string;mode:PolicyMode;policyKey?:string;policyVersion?:string}>;
export type ResolvedTaxPolicy=Readonly<{policy:TaxPolicy;context:TaxContext;final:boolean}>;
export type TaxPolicyError="invalid_policy"|"invalid_catalog"|"invalid_context"|"policy_gap"|"policy_overlap"|"unverified_source"|"ineligible_policy";
const tokens=new WeakSet<ResolvedTaxPolicy>();
export const isResolvedTaxPolicy=(v:unknown):v is ResolvedTaxPolicy=>
  typeof v==="object"&&v!==null&&tokens.has(v as ResolvedTaxPolicy);
export const isTaxKey=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/u.test(v);
export const isTaxDate=(v:unknown):v is string=>parseLocalDate(v).ok;
export const isTaxTimestamp=(v:unknown):v is string=>{
  if(typeof v!=="string"||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z(?![\s\S])/u.test(v)||!isTaxDate(v.slice(0,10)))return false;
  const t=new Date(v);
  return Number.isFinite(t.getTime())&&t.toISOString()===(v.length===20?v.slice(0,-1)+".000Z":v);
};
const isStatus=(v:unknown):v is LegalStatus=>v==="draft"||v==="announced"||v==="enacted"||v==="effective"||v==="expired"||v==="superseded";
export const isTreatment=(v:unknown):v is Treatment=>v==="taxable"||v==="zero_rated"||v==="exempt"||v==="non_taxable"||v==="out_of_scope";
const isMode=(v:unknown):v is PolicyMode=>v==="final"||v==="historical"||v==="preview";
const isScope=(v:unknown):v is RoundingScope=>v==="invoice_per_tax_rate"||v==="transaction_per_tax_rate";
export function parseTaxSource(v:unknown):Result<TaxSource,TaxPolicyError>{
  if(!exactRecord(v,["authority","url","sourceRevision","retrievedAt","kind"])||
    !isTaxKey(v.authority)||!isTaxKey(v.sourceRevision)||!isTaxTimestamp(v.retrievedAt)||
    typeof v.url!=="string"||v.url.length>2048||(v.kind!=="fixture"&&v.kind!=="official_unverified"))return err("invalid_policy");
  if(v.kind==="fixture"){
    if(!/^fixture:[A-Za-z0-9._:-]{1,128}(?![\s\S])/u.test(v.url))return err("invalid_policy");
  }else{
    try{const u=new URL(v.url);if(u.protocol!=="https:"||!u.hostname||u.username||u.password||/\s/u.test(v.url))return err("invalid_policy");}
    catch{return err("invalid_policy");}
  }
  return ok(Object.freeze({authority:v.authority,url:v.url,sourceRevision:v.sourceRevision,retrievedAt:v.retrievedAt,kind:v.kind}));
}
export function parseTaxRounding(v:unknown):Result<TaxRounding,TaxPolicyError>{
  if(!exactRecord(v,["key","version","method","scope","precision"])||!isTaxKey(v.key)||!isTaxKey(v.version)||
    !isRoundingMethod(v.method)||!isScope(v.scope)||v.precision!==0)return err("invalid_policy");
  return ok(Object.freeze({key:v.key,version:v.version,method:v.method,scope:v.scope,precision:0}));
}
export function parseTaxCategory(v:unknown):Result<TaxCategory,TaxPolicyError>{
  if(!exactRecord(v,["key","rate","treatment"])||!isTaxKey(v.key)||!isTreatment(v.treatment))return err("invalid_policy");
  const rate=normalizeRate(v.rate);
  if(!rate.ok||(v.treatment==="taxable")!==(rate.value.numerator!=="0"))return err("invalid_policy");
  return ok(Object.freeze({key:v.key,rate:rate.value,treatment:v.treatment}));
}
export function parseTaxPolicy(v:unknown):Result<TaxPolicy,TaxPolicyError>{
  if(!exactRecord(v,["key","version","jurisdiction","transactionType","legalStatus","effectiveFrom","source","categories","rounding"],["effectiveTo","publishedAt","enactedAt"])||
    !isTaxKey(v.key)||!isTaxKey(v.version)||v.jurisdiction!=="JP"||!isTaxKey(v.transactionType)||!isStatus(v.legalStatus)||!isTaxDate(v.effectiveFrom)||
    ("effectiveTo" in v&&(!isTaxDate(v.effectiveTo)||v.effectiveTo<=v.effectiveFrom))||
    ("publishedAt" in v&&!isTaxDate(v.publishedAt))||("enactedAt" in v&&!isTaxDate(v.enactedAt))||
    (["enacted","effective","expired","superseded"].includes(v.legalStatus)&&!isTaxDate(v.enactedAt))||
    (["expired","superseded"].includes(v.legalStatus)&&!isTaxDate(v.effectiveTo))||
    !Array.isArray(v.categories)||v.categories.length<1||v.categories.length>64)return err("invalid_policy");
  const source=parseTaxSource(v.source),rounding=parseTaxRounding(v.rounding);
  if(!source.ok||!rounding.ok)return err("invalid_policy");
  const categories:TaxCategory[]=[],keys=new Set<string>();
  for(const raw of v.categories){
    const c=parseTaxCategory(raw);
    if(!c.ok||keys.has(c.value.key))return err("invalid_policy");
    categories.push(c.value);keys.add(c.value.key);
  }
  return ok(Object.freeze({
    key:v.key,version:v.version,jurisdiction:"JP",transactionType:v.transactionType,legalStatus:v.legalStatus,effectiveFrom:v.effectiveFrom,
    ...(isTaxDate(v.effectiveTo)?{effectiveTo:v.effectiveTo}:{}),...(isTaxDate(v.publishedAt)?{publishedAt:v.publishedAt}:{}),
    ...(isTaxDate(v.enactedAt)?{enactedAt:v.enactedAt}:{}),source:source.value,categories:Object.freeze(categories),rounding:rounding.value,
  }));
}
export function parseTaxContext(v:unknown):Result<TaxContext,TaxPolicyError>{
  if(!exactRecord(v,["jurisdiction","transactionType","relevantDate","knowledgeDate","mode"],["policyKey","policyVersion"])||
    v.jurisdiction!=="JP"||!isTaxKey(v.transactionType)||!isTaxDate(v.relevantDate)||!isTaxDate(v.knowledgeDate)||!isMode(v.mode)||
    ("policyKey" in v&&!isTaxKey(v.policyKey))||("policyVersion" in v&&!isTaxKey(v.policyVersion))||
    (v.mode==="preview"?(!isTaxKey(v.policyKey)||!isTaxKey(v.policyVersion)):("policyKey" in v||"policyVersion" in v))||
    (v.mode!=="preview"&&v.relevantDate>v.knowledgeDate))return err("invalid_context");
  return ok(Object.freeze({jurisdiction:"JP",transactionType:v.transactionType,relevantDate:v.relevantDate,knowledgeDate:v.knowledgeDate,mode:v.mode,
    ...(isTaxKey(v.policyKey)?{policyKey:v.policyKey,policyVersion:v.policyVersion as string}:{})}));
}
const covers=(p:TaxPolicy,d:string)=>p.effectiveFrom<=d&&(p.effectiveTo===undefined||d<p.effectiveTo);
const known=(p:TaxPolicy,c:TaxContext)=>p.enactedAt!==undefined&&p.enactedAt<=c.knowledgeDate;
const eligible=(p:TaxPolicy,c:TaxContext)=>known(p,c)&&(p.legalStatus==="enacted"||p.legalStatus==="effective"||
  ((c.mode==="historical"||c.mode==="preview")&&(p.legalStatus==="expired"||p.legalStatus==="superseded")));
export type TaxPolicyCatalog=Readonly<{resolve:(context:unknown)=>Result<ResolvedTaxPolicy,TaxPolicyError>}>;
export function createTaxPolicyCatalog(raw:unknown):Result<TaxPolicyCatalog,TaxPolicyError>{
  if(!Array.isArray(raw)||raw.length<1||raw.length>128)return err("invalid_catalog");
  const policies:TaxPolicy[]=[],ids=new Set<string>();
  for(const value of raw){
    const p=parseTaxPolicy(value);
    if(!p.ok)return p;
    const id=JSON.stringify([p.value.key,p.value.version]);
    if(ids.has(id))return err("invalid_catalog");
    ids.add(id);policies.push(p.value);
  }
  return ok(Object.freeze({resolve(input:unknown):Result<ResolvedTaxPolicy,TaxPolicyError>{
    const c=parseTaxContext(input);
    if(!c.ok)return c;
    const context=c.value;
    const matching=policies.filter(p=>p.transactionType===context.transactionType&&covers(p,context.relevantDate));
    const candidates=matching.filter(p=>eligible(p,context));
    if(candidates.length>1)return err("policy_overlap");
    let policy:TaxPolicy|undefined;
    if(context.mode==="preview"){
      policy=matching.find(p=>p.key===context.policyKey&&p.version===context.policyVersion);
      if(!policy)return err("policy_gap");
      if(policy.publishedAt!==undefined&&policy.publishedAt>context.knowledgeDate)return err("ineligible_policy");
    }else{
      policy=candidates[0];
      if(!policy)return err(matching.length?"ineligible_policy":"policy_gap");
      if(policy.source.kind!=="fixture")return err("unverified_source");
    }
    const token=Object.freeze({policy,context,final:context.mode!=="preview"});
    tokens.add(token);return ok(token);
  }}));
}
