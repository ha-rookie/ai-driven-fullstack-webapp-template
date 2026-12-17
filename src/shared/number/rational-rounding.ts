import { err, ok, type Result } from "../errors/result";
import { exactRecord } from "./money";

export type RationalRate=Readonly<{numerator:string;denominator:string}>;
export type RoundingMethod="floor"|"ceil"|"half_up"|"truncate";
export type RationalError="invalid_rate"|"invalid_rounding"|"rounding_overflow";
const LIMIT=10n**36n-1n;
const DIGITS=/^(?:0|[1-9][0-9]{0,6})(?![\s\S])/u;
export function isRoundingMethod(value:unknown):value is RoundingMethod{
  return value==="floor"||value==="ceil"||value==="half_up"||value==="truncate";
}
export function normalizeRate(input:unknown):Result<RationalRate,RationalError>{
  if(!exactRecord(input,["numerator","denominator"])||typeof input.numerator!=="string"||
      typeof input.denominator!=="string"||!DIGITS.test(input.numerator)||!DIGITS.test(input.denominator))return err("invalid_rate");
  const n=BigInt(input.numerator),d=BigInt(input.denominator);
  if(d<1n||d>1000000n||n>d)return err("invalid_rate");
  let a=n,b=d;
  while(b!==0n){const rem=a%b;a=b;b=rem;}
  return ok(Object.freeze({numerator:(n/a).toString(),denominator:(d/a).toString()}));
}
export function roundRational(numerator:bigint,denominator:bigint,method:unknown):Result<bigint,RationalError>{
  if(typeof numerator!=="bigint"||typeof denominator!=="bigint"||denominator<=0n||!isRoundingMethod(method))return err("invalid_rounding");
  if(numerator>LIMIT||numerator< -LIMIT||denominator>LIMIT)return err("rounding_overflow");
  const q=numerator/denominator,r=numerator%denominator;
  if(r===0n||method==="truncate")return ok(q);
  if(method==="floor")return ok(q-(r<0n?1n:0n));
  if(method==="ceil")return ok(q+(r>0n?1n:0n));
  const magnitude=r<0n?-r:r;
  return ok(magnitude*2n>=denominator?q+(r<0n?-1n:1n):q);
}
