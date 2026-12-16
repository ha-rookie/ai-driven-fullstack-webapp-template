import { err, ok, type Result } from "../errors/result";
import { normalizeForCodeInput } from "../text/japanese-normalization";
import { contactKey, contactText } from "./japan-phone";

declare const bankBrand: unique symbol;
declare const branchBrand: unique symbol;
export type JapanBankCode = string & {readonly [bankBrand]:true};
export type JapanBranchCode = string & {readonly [branchBrand]:true};
export const validateJapanBankCodeShape = (v:unknown): v is JapanBankCode =>
  typeof v==="string" && /^[0-9]{4}(?![\s\S])/u.test(v);
export const validateJapanBranchCodeShape = (v:unknown): v is JapanBranchCode =>
  typeof v==="string" && /^[0-9]{3}(?![\s\S])/u.test(v);
const digits = (v:unknown): string | null => {
  if (typeof v!=="string" || v.length>32 || !/^[0-9０-９]+(?![\s\S])/u.test(v)) return null;
  const n=normalizeForCodeInput(v,{kind:"code-input",key:"japan-financial-code",version:"1"});
  return n.ok ? n.value.value : null;
};
export const normalizeJapanBankCode = (v:unknown): Result<JapanBankCode,"invalid_financial_institution_code"> => {
  const s=digits(v); return validateJapanBankCodeShape(s) ? ok(s) : err("invalid_financial_institution_code");
};
export const normalizeJapanBranchCode = (v:unknown): Result<JapanBranchCode,"invalid_branch_code"> => {
  const s=digits(v); return validateJapanBranchCodeShape(s) ? ok(s) : err("invalid_branch_code");
};
export interface AccountNumberPolicy {
  readonly key:string; readonly version:string; readonly minLength:number; readonly maxLength:number;
}
const validPolicy = (p:AccountNumberPolicy): boolean => !!p && contactKey(p.key) && contactKey(p.version) &&
  Number.isInteger(p.minLength) && Number.isInteger(p.maxLength) && p.minLength>=1 && p.maxLength<=32 && p.minLength<=p.maxLength;
export const validateAccountNumberShape = (v:unknown,p:AccountNumberPolicy): v is string =>
  validPolicy(p) && typeof v==="string" && v.length>=p.minLength && v.length<=p.maxLength && /^[0-9]+(?![\s\S])/u.test(v);
export const normalizeAccountNumber = (v:unknown,p:AccountNumberPolicy): Result<string,"invalid_policy"|"invalid_account_number_shape"> => {
  if (!validPolicy(p)) return err("invalid_policy");
  const s=digits(v);return validateAccountNumberShape(s,p) ? ok(s) : err("invalid_account_number_shape");
};
export interface AccountTypeEntry {
  readonly key:string; readonly label:string; readonly networkCodes?: Readonly<Record<string,string>>;
}
export interface AccountTypeVocabulary {
  readonly key:string; readonly version:string; readonly entries:readonly AccountTypeEntry[];
}
export const createAccountTypeVocabulary = (p:AccountTypeVocabulary): Result<AccountTypeVocabulary,"invalid_policy"> => {
  try {
    if (!p || !contactKey(p.key) || !contactKey(p.version) || !Array.isArray(p.entries) || !p.entries.length || p.entries.length>128)
      return err("invalid_policy");
    const seen=new Set<string>();
    const entries=p.entries.map((e:AccountTypeEntry)=>{
      if (!e || !contactKey(e.key) || seen.has(e.key) || !contactText(e.label,128) || !e.label.trim()) throw Error("invalid_policy");
      seen.add(e.key);
      const mappings:Record<string,string>=Object.create(null) as Record<string,string>;
      if (e.networkCodes!==undefined) {
        if (!e.networkCodes || typeof e.networkCodes!=="object" || Array.isArray(e.networkCodes) || Object.keys(e.networkCodes).length>32) throw Error("invalid_policy");
        for (const [k,v] of Object.entries(e.networkCodes)) {
          if (!contactKey(k) || !contactKey(v)) throw Error("invalid_policy");
          mappings[k]=v;
        }
      }
      return Object.freeze({key:e.key,label:e.label,networkCodes:Object.freeze(mappings)});
    });
    return ok(Object.freeze({key:p.key,version:p.version,entries:Object.freeze(entries)}));
  } catch {return err("invalid_policy");}
};
export const mapAccountType = (v:AccountTypeVocabulary,domainKey:unknown,network:unknown):
  Result<{readonly domainKey:string;readonly networkCode:string;readonly policyVersion:string},"invalid_policy"|"unsupported_account_type"> => {
  const p=createAccountTypeVocabulary(v);
  if (!p.ok) return p;
  if (!contactKey(domainKey) || !contactKey(network)) return err("unsupported_account_type");
  const code=p.value.entries.find(e=>e.key===domainKey)?.networkCodes?.[network];
  return code===undefined ? err("unsupported_account_type") : ok(Object.freeze({domainKey,networkCode:code,policyVersion:p.value.version}));
};
