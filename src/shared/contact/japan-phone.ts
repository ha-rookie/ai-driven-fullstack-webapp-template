import { err, ok, type Result } from "../errors/result";
import { parseLocalDate, type LocalDate } from "../date/local-date";
import { normalizeForCodeInput } from "../text/japanese-normalization";

declare const domesticBrand: unique symbol;
declare const internationalBrand: unique symbol;
export type JapanDomesticPhone = string & { readonly [domesticBrand]: true };
export type JapanInternationalPhone = string & { readonly [internationalBrand]: true };
export interface JapanPhone {
  readonly original: string;
  readonly domestic: JapanDomesticPhone;
  readonly international: JapanInternationalPhone;
}
export const validateJapanDomesticPhoneShape = (v: unknown): v is JapanDomesticPhone =>
  typeof v === "string" && /^0[1-9][0-9]{8,12}(?![\s\S])/u.test(v);
export const validateJapanInternationalPhoneShape = (v: unknown): v is JapanInternationalPhone =>
  typeof v === "string" && /^\+81[1-9][0-9]{8,12}(?![\s\S])/u.test(v);
export const normalizeJapanPhone = (input: unknown): Result<JapanPhone, "invalid_phone_shape"> => {
  if (typeof input !== "string" || input.length > 64 || !/^[0-9０-９+＋()（）\-－ \u3000]+(?![\s\S])/u.test(input))
    return err("invalid_phone_shape");
  const width = input.replace(/[＋（）\u3000]/gu, c => c === "\u3000" ? " " : String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const runs = width.split(/([+() ])/u);
  const parts: string[] = [];
  for (const run of runs) {
    if (!run || /^[+() ]$/u.test(run)) { parts.push(run); continue; }
    const n = normalizeForCodeInput(run, {kind:"code-input",key:"japan-phone",version:"1"});
    if (!n.ok) return err("invalid_phone_shape");
    parts.push(n.value.value);
  }
  const v = parts.join("");
  const domestic = /^0[1-9][0-9]*(?:[ -][0-9]+)*(?![\s\S])/u.test(v) ||
    /^\(0[1-9][0-9]*\) ?[0-9]+(?:[ -][0-9]+)*(?![\s\S])/u.test(v);
  const international = /^\+81(?:[ -])?[1-9][0-9]*(?:[ -][0-9]+)*(?![\s\S])/u.test(v);
  if (!domestic && !international) return err("invalid_phone_shape");
  const digits = v.replace(/[+() -]/gu, "");
  const d = domestic ? digits : "0" + digits.slice(2);
  const i = "+81" + d.slice(1);
  return validateJapanDomesticPhoneShape(d) && validateJapanInternationalPhoneShape(i)
    ? ok(Object.freeze({original:input,domestic:d,international:i})) : err("invalid_phone_shape");
};

export interface ContactReferenceVersion {
  readonly id: string;
  readonly source: string;
  readonly sourceStatus: "fixture" | "unverified";
  readonly coverage: "fixture_scope" | "partial" | "nationwide";
  readonly contentHash: string;
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
  readonly retrievedAt: string;
  readonly schemaVersion: string;
}
export const contactKey = (s: unknown): s is string =>
  typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?![\s\S])/u.test(s);
export const contactText = (s: unknown, max: number): s is string =>
  typeof s === "string" && s.length > 0 && s.length <= max * 2 &&
  Array.from(s).length <= max && !/[\uD800-\uDFFF\uFFFD\uFEFF]/u.test(s) &&
  !Array.from(s).some(c => { const n=c.codePointAt(0)!; return n<32 || (n>=127 && n<=159); });
const utc = (s: unknown): s is string => {
  if (typeof s !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z(?![\s\S])/u.test(s)) return false;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) && d.toISOString() === (s.length===20 ? s.slice(0,-1)+".000Z" : s);
};
export const copyContactVersion = (v: ContactReferenceVersion): ContactReferenceVersion | null => {
  if (!v || !contactKey(v.id) || !contactKey(v.schemaVersion) ||
      typeof v.contentHash!=="string" || !/^[0-9a-f]{64}(?![\s\S])/u.test(v.contentHash) ||
      !parseLocalDate(v.effectiveFrom).ok || !utc(v.retrievedAt) ||
      (v.effectiveTo!==undefined && (!parseLocalDate(v.effectiveTo).ok || v.effectiveTo<=v.effectiveFrom)) ||
      !((v.sourceStatus==="fixture" && v.source==="fixture:synthetic" && v.coverage==="fixture_scope") ||
        (v.sourceStatus==="unverified" && contactText(v.source,256) && v.source.trim()===v.source &&
         v.source!=="fixture:synthetic" && (v.coverage==="partial" || v.coverage==="nationwide")))) return null;
  return Object.freeze({id:v.id,source:v.source,sourceStatus:v.sourceStatus,coverage:v.coverage,contentHash:v.contentHash,
    effectiveFrom:v.effectiveFrom,effectiveTo:v.effectiveTo,retrievedAt:v.retrievedAt,schemaVersion:v.schemaVersion});
};
export const contactVersionMatches = (a: ContactReferenceVersion, b: ContactReferenceVersion): boolean =>
  JSON.stringify(copyContactVersion(a))===JSON.stringify(b);
export const contactVersionCovers = (v: ContactReferenceVersion, date: LocalDate): boolean =>
  date>=v.effectiveFrom && (v.effectiveTo===undefined || date<v.effectiveTo);
export type ReferenceStatus = "found" | "not_found" | "unavailable" | "invalid_input";
export type PhoneClassification =
  | {readonly status:"found";readonly domestic:JapanDomesticPhone;readonly category:string;readonly datasetVersion:ContactReferenceVersion}
  | {readonly status:"not_found";readonly datasetVersion:ContactReferenceVersion}
  | {readonly status:"unavailable" | "invalid_input"};
export interface JapanNumberingPlanProvider {
  datasetVersion(): ContactReferenceVersion;
  classify(code: JapanDomesticPhone, asOf: LocalDate): PhoneClassification | Promise<PhoneClassification>;
}
export const classifyJapanPhone = async (code: unknown, asOf: unknown, provider: JapanNumberingPlanProvider): Promise<PhoneClassification> => {
  const date = parseLocalDate(asOf);
  if (!validateJapanDomesticPhoneShape(code) || !date.ok) return {status:"invalid_input"};
  try {
    const v = copyContactVersion(provider.datasetVersion());
    if (!v || !contactVersionCovers(v,date.value)) return {status:"unavailable"};
    const r = await provider.classify(code,date.value);
    if (!r || (r.status!=="found" && r.status!=="not_found") || !contactVersionMatches(r.datasetVersion,v) ||
        !contactVersionMatches(provider.datasetVersion(),v)) return {status:"unavailable"};
    if (r.status==="found" && r.domestic===code && contactKey(r.category))
      return Object.freeze({status:"found",domestic:code,category:r.category,datasetVersion:v});
    if (r.status==="not_found" && v.sourceStatus==="fixture") return Object.freeze({status:"not_found",datasetVersion:v});
  } catch { return {status:"unavailable"}; }
  return {status:"unavailable"};
};
export const createFixtureNumberingPlan = (version: ContactReferenceVersion,
  prefixes: readonly {readonly prefix:string;readonly category:string}[]): Result<JapanNumberingPlanProvider,"invalid_reference"> => {
  try {
    const v=copyContactVersion(version);
    if (!v || v.sourceStatus!=="fixture" || !Array.isArray(prefixes) || prefixes.length>512) return err("invalid_reference");
    const seen=new Set<string>();
    const rows=prefixes.map(p=>{
      if (!p || typeof p.prefix!=="string" || !/^0[1-9][0-9]{0,12}(?![\s\S])/u.test(p.prefix) ||
          !contactKey(p.category) || seen.has(p.prefix)) throw Error("invalid_reference");
      seen.add(p.prefix);
      return {prefix:p.prefix,category:p.category};
    }).sort((a,b)=>b.prefix.length-a.prefix.length);
    const provider: JapanNumberingPlanProvider = {
      datasetVersion:()=>v,
      classify:(code,date)=>{
        if (!validateJapanDomesticPhoneShape(code) || !parseLocalDate(date).ok) return {status:"invalid_input"};
        if (!contactVersionCovers(v,date)) return {status:"unavailable"};
        const row=rows.find(p=>code.startsWith(p.prefix));
        return row ? {status:"found",domestic:code,category:row.category,datasetVersion:v} : {status:"not_found",datasetVersion:v};
      },
    };
    return ok(Object.freeze(provider));
  } catch { return err("invalid_reference"); }
};
