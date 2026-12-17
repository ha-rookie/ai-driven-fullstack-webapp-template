import { err, ok, type Result } from "../errors/result";
import { exactRecord, MAX_MINOR, moneyFromMinor, parseMoney, type Money } from "../number/money";
import { roundRational, type RationalRate } from "../number/rational-rounding";
import { isResolvedTaxPolicy, isTaxDate, isTaxKey, type ResolvedTaxPolicy, type TaxCategory, type TaxContext, type TaxPolicy, type Treatment } from "./japan-consumption-tax-policy";

export type AmountBasis="exclusive"|"inclusive";
export type TaxLine=Readonly<{id:string;categoryKey:string;amount:Money}>;
export type TaxRequest=Readonly<{invoiceId:string;transactionType:string;relevantDate:string;sourceAmountBasis:AmountBasis;lines:readonly TaxLine[]}>;
export type TaxTotals=Readonly<{taxExclusiveAmount:Money;taxAmount:Money;taxInclusiveAmount:Money}>;
export type TaxGroup=TaxTotals&Readonly<{treatment:Treatment;rate:RationalRate;categoryKeys:readonly string[];lineIds:readonly string[]}>;
export const TAX_ENGINE_VERSION="1";
export type TaxCalculation=Readonly<{engineVersion:string;final:boolean;policy:TaxPolicy;context:TaxContext;input:TaxRequest;groups:readonly TaxGroup[];totals:TaxTotals}>;
export type TaxCalculationError="invalid_request"|"invalid_resolved_policy"|"invalid_scope"|"unknown_category"|"signed_adjustment_disabled"|"calculation_overflow";
const results=new WeakSet<TaxCalculation>();
export const isTaxCalculation=(v:unknown):v is TaxCalculation=>typeof v==="object"&&v!==null&&results.has(v as TaxCalculation);
export const asciiCompare=(a:string,b:string)=>a<b?-1:a>b?1:0;
export const groupKey=(c:Pick<TaxCategory,"treatment"|"rate">)=>c.treatment+":"+c.rate.numerator+"/"+c.rate.denominator;
export const isJapanMoney=(v:Money)=>v.currency==="JPY"&&v.scale===0;
export function parseTaxRequest(v:unknown):Result<TaxRequest,TaxCalculationError>{
  if(!exactRecord(v,["invoiceId","transactionType","relevantDate","sourceAmountBasis","lines"])||
    !isTaxKey(v.invoiceId)||!isTaxKey(v.transactionType)||!isTaxDate(v.relevantDate)||
    (v.sourceAmountBasis!=="inclusive"&&v.sourceAmountBasis!=="exclusive")||!Array.isArray(v.lines)||v.lines.length<1||v.lines.length>1000)return err("invalid_request");
  const lines:TaxLine[]=[],ids=new Set<string>();
  for(const raw of v.lines){
    if(!exactRecord(raw,["id","categoryKey","amount"])||!isTaxKey(raw.id)||!isTaxKey(raw.categoryKey)||ids.has(raw.id))return err("invalid_request");
    const amount=parseMoney(raw.amount);
    if(!amount.ok||!isJapanMoney(amount.value))return err("invalid_request");
    ids.add(raw.id);lines.push(Object.freeze({id:raw.id,categoryKey:raw.categoryKey,amount:amount.value}));
  }
  return ok(Object.freeze({invoiceId:v.invoiceId,transactionType:v.transactionType,relevantDate:v.relevantDate,sourceAmountBasis:v.sourceAmountBasis,
    lines:Object.freeze(lines.sort((a,b)=>asciiCompare(a.id,b.id)))}));
}
export function makeTaxTotals(net:bigint,tax:bigint,gross:bigint):Result<TaxTotals,TaxCalculationError>{
  const a=moneyFromMinor(net,"JPY",0),b=moneyFromMinor(tax,"JPY",0),c=moneyFromMinor(gross,"JPY",0);
  if(!a.ok||!b.ok||!c.ok||net+tax!==gross)return err("calculation_overflow");
  return ok(Object.freeze({taxExclusiveAmount:a.value,taxAmount:b.value,taxInclusiveAmount:c.value}));
}
type Bucket={category:TaxCategory;categories:Set<string>;lines:string[];sum:bigint};
// No per-line rounding; accumulate exact signed amounts before rounding once.
export function calculateJapanConsumptionTax(token:unknown,raw:unknown,options:Readonly<{allowSignedAdjustment:boolean}>={allowSignedAdjustment:false}):Result<TaxCalculation,TaxCalculationError>{
  if(!isResolvedTaxPolicy(token))return err("invalid_resolved_policy");
  const request=parseTaxRequest(raw);
  if(!request.ok)return request;
  const input=request.value,{policy,context}=token;
  if(context.transactionType!==input.transactionType||context.relevantDate!==input.relevantDate||
    !exactRecord(options,["allowSignedAdjustment"])||typeof options.allowSignedAdjustment!=="boolean")return err("invalid_request");
  // qualified_invoice is the reserved template transaction type; other types are Project-defined.
  if(input.transactionType==="qualified_invoice"&&policy.rounding.scope!=="invoice_per_tax_rate")return err("invalid_scope");
  const catalog=new Map(policy.categories.map(c=>[c.key,c])),buckets=new Map<string,Bucket>();
  for(const line of input.lines){
    const amount=BigInt(line.amount.amountMinor);
    if(amount<0n&&!options.allowSignedAdjustment)return err("signed_adjustment_disabled");
    const c=catalog.get(line.categoryKey);
    if(!c)return err("unknown_category");
    const key=groupKey(c);
    let bucket=buckets.get(key);
    if(!bucket){bucket={category:c,categories:new Set(),lines:[],sum:0n};buckets.set(key,bucket);}
    bucket.categories.add(c.key);bucket.lines.push(line.id);bucket.sum+=amount;
  }
  const groups:TaxGroup[]=[];
  let netTotal=0n,taxTotal=0n,grossTotal=0n;
  for(const key of [...buckets.keys()].sort(asciiCompare)){
    const b=buckets.get(key);
    if(!b||b.sum>MAX_MINOR||b.sum< -MAX_MINOR)return err("calculation_overflow");
    const {rate,treatment}=b.category;
    const n=BigInt(rate.numerator),d=BigInt(rate.denominator);
    const tax=roundRational(b.sum*n,input.sourceAmountBasis==="exclusive"?d:d+n,policy.rounding.method);
    if(!tax.ok)return err("calculation_overflow");
    const net=input.sourceAmountBasis==="exclusive"?b.sum:b.sum-tax.value;
    const gross=input.sourceAmountBasis==="inclusive"?b.sum:b.sum+tax.value;
    const totals=makeTaxTotals(net,tax.value,gross);
    if(!totals.ok)return totals;
    netTotal+=net;taxTotal+=tax.value;grossTotal+=gross;
    groups.push(Object.freeze({...totals.value,rate,treatment,categoryKeys:Object.freeze([...b.categories].sort(asciiCompare)),lineIds:Object.freeze([...b.lines])}));
  }
  const totals=makeTaxTotals(netTotal,taxTotal,grossTotal);
  if(!totals.ok)return totals;
  const result=Object.freeze({engineVersion:TAX_ENGINE_VERSION,final:token.final,policy,context,input,groups:Object.freeze(groups),totals:totals.value});
  results.add(result);return ok(result);
}
