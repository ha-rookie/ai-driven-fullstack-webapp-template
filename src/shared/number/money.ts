import { err, ok, type Result } from "../errors/result";

export type Money = Readonly<{amountMinor:string; currency:string; scale:number}>;
export type MoneyError = "invalid_money" | "money_mismatch" | "money_overflow" | "unsafe_display";
export const MAX_MINOR = 10n ** 24n - 1n;
export const canonicalMinor = (v:unknown): v is string =>
  typeof v === "string" && v.length <= 25 && /^(?:0|-?[1-9][0-9]{0,23})(?![\s\S])/u.test(v);

// Accept only plain JSON records, with exact own enumerable data properties.
export function exactRecord(value:unknown, required:readonly string[], optional:readonly string[]=[]): value is Record<string,unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto:unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  return required.every(k=>keys.includes(k)) && keys.every(k=>{
    if(typeof k!=="string" || (!required.includes(k) && !optional.includes(k))) return false;
    const descriptor=Object.getOwnPropertyDescriptor(value,k);
    return descriptor!==undefined && descriptor.enumerable===true && "value" in descriptor;
  });
}
export function parseMoney(input:unknown): Result<Money,MoneyError> {
  if (!exactRecord(input,["amountMinor","currency","scale"]) || !canonicalMinor(input.amountMinor) ||
      typeof input.currency !== "string" || !/^[A-Z]{3}(?![\s\S])/u.test(input.currency) ||
      typeof input.scale !== "number" || !Number.isInteger(input.scale) || input.scale < 0 || input.scale > 6)
    return err("invalid_money");
  return ok(Object.freeze({amountMinor:input.amountMinor,currency:input.currency,scale:input.scale}));
}
export function moneyFromMinor(value:bigint,currency:string,scale:number):Result<Money,MoneyError> {
  if (typeof value!=="bigint" || value>MAX_MINOR || value< -MAX_MINOR) return err("money_overflow");
  return parseMoney({amountMinor:value.toString(),currency,scale});
}
function combine(a:unknown,b:unknown,subtract:boolean):Result<Money,MoneyError>{
  const x=parseMoney(a),y=parseMoney(b);
  if(!x.ok)return x;
  if(!y.ok)return y;
  if(x.value.currency!==y.value.currency || x.value.scale!==y.value.scale)return err("money_mismatch");
  return moneyFromMinor(BigInt(x.value.amountMinor)+(subtract?-1n:1n)*BigInt(y.value.amountMinor),x.value.currency,x.value.scale);
}
export const addMoney=(a:unknown,b:unknown)=>combine(a,b,false);
export const subtractMoney=(a:unknown,b:unknown)=>combine(a,b,true);
export function exactMoneyText(input:unknown):Result<string,MoneyError>{
  const m=parseMoney(input);
  if(!m.ok)return m;
  const {amountMinor,scale}=m.value;
  if(scale===0)return ok(amountMinor);
  const negative=amountMinor.startsWith("-");
  const digits=(negative?amountMinor.slice(1):amountMinor).padStart(scale+1,"0");
  return ok((negative?"-":"")+digits.slice(0,-scale)+"."+digits.slice(-scale));
}
// Presentation only, conservative: only integer-valued, safe minor amounts.
// Fractional presentation should use exactMoneyText, not binary floats.
export function safeDisplayNumber(input:unknown):Result<number,MoneyError>{
  const m=parseMoney(input);
  if(!m.ok)return m;
  const n=BigInt(m.value.amountMinor);
  if(m.value.scale!==0 || n>BigInt(Number.MAX_SAFE_INTEGER) || n< -BigInt(Number.MAX_SAFE_INTEGER))return err("unsafe_display");
  return ok(Number(n));
}
