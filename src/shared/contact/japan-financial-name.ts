import { err, ok, type Result } from "../errors/result";
import { validateLegacyRepresentation, type LegacyRepresentabilityAdapter } from "../text/japanese-normalization";
import { contactKey, contactText } from "./japan-phone";
import { mapAccountType, type AccountTypeVocabulary } from "./japan-financial-code";

export interface FinancialNameCharacterPolicy {
  readonly key:string; readonly version:string; readonly targetNetwork:string;
  readonly allowedCharacters:readonly string[];
  readonly conversionRules:readonly (readonly [string,string])[];
  readonly maxLength:number;
}
export type FinancialNameError = "invalid_policy" | "invalid_name" | "unsupported_financial_name_character" |
  "name_too_long" | "lossy_conversion" | "legacy_encoding_unrepresentable" | "unsupported_account_type";
export interface FinancialNameNormalization {
  readonly original:string; readonly normalized:string; readonly changed:boolean; readonly lossy:boolean;
  readonly policyKey:string; readonly policyVersion:string; readonly targetNetwork:string;
}
export const createFinancialNamePolicy = (p:FinancialNameCharacterPolicy): Result<FinancialNameCharacterPolicy,"invalid_policy"> => {
  try {
    if (!p || !contactKey(p.key) || !contactKey(p.version) || !contactKey(p.targetNetwork) ||
        !Number.isInteger(p.maxLength) || p.maxLength<1 || p.maxLength>128 ||
        !Array.isArray(p.allowedCharacters) || !p.allowedCharacters.length || p.allowedCharacters.length>512 ||
        !Array.isArray(p.conversionRules) || p.conversionRules.length>512) return err("invalid_policy");
    const chars=new Set<string>();
    for (const c of p.allowedCharacters) {
      if (!contactText(c,1) || c==="?" || chars.has(c)) return err("invalid_policy");
      chars.add(c);
    }
    const keys=new Set<string>();
    const rules:(readonly [string,string])[]=[];
    for (const r of p.conversionRules) {
      if (!Array.isArray(r) || r.length!==2 || !contactText(r[0],1) || !contactText(r[1],4) ||
          keys.has(r[0]) || !Array.from(r[1]).every(c=>chars.has(c))) return err("invalid_policy");
      keys.add(r[0]);rules.push(Object.freeze([r[0],r[1]] as const));
    }
    if (rules.some(r=>Array.from(r[1]).some(c=>keys.has(c)))) return err("invalid_policy");
    return ok(Object.freeze({key:p.key,version:p.version,targetNetwork:p.targetNetwork,maxLength:p.maxLength,
      allowedCharacters:Object.freeze([...chars]),conversionRules:Object.freeze(rules)}));
  } catch {return err("invalid_policy");}
};
export const normalizeFinancialName = (input:unknown,policy:FinancialNameCharacterPolicy,
  allowLossy=false): Result<FinancialNameNormalization,FinancialNameError> => {
  const p=createFinancialNamePolicy(policy);
  if (!p.ok) return p;
  if (!contactText(input,128) || !input.trim() || typeof allowLossy!=="boolean") return err("invalid_name");
  const allowed=new Set(p.value.allowedCharacters),rules=new Map(p.value.conversionRules);
  const output:string[]=[];
  for (const c of input) {
    const mapped=rules.get(c)??c;
    if (!Array.from(mapped).every(k=>allowed.has(k))) return err("unsupported_financial_name_character");
    output.push(mapped);
  }
  const normalized=output.join("");
  if (!normalized.trim()) return err("invalid_name");
  if (Array.from(normalized).length>p.value.maxLength) return err("name_too_long");
  const changed=normalized!==input;
  if (changed && !allowLossy) return err("lossy_conversion");
  return ok(Object.freeze({original:input,normalized,changed,lossy:changed,policyKey:p.value.key,
    policyVersion:p.value.version,targetNetwork:p.value.targetNetwork}));
};
export const prepareFinancialNetworkName = (input:unknown,policy:FinancialNameCharacterPolicy,
  vocabulary:AccountTypeVocabulary,domainKey:unknown,codec:LegacyRepresentabilityAdapter,allowLossy=false):
  Result<{readonly name:FinancialNameNormalization;readonly networkCode:string;readonly accountTypePolicyVersion:string},FinancialNameError> => {
  const n=normalizeFinancialName(input,policy,allowLossy);
  if (!n.ok) return n;
  const m=mapAccountType(vocabulary,domainKey,n.value.targetNetwork);
  if (!m.ok) return m;
  if (!validateLegacyRepresentation(n.value.normalized,codec).ok) return err("legacy_encoding_unrepresentable");
  return ok(Object.freeze({name:n.value,networkCode:m.value.networkCode,accountTypePolicyVersion:m.value.policyVersion}));
};
