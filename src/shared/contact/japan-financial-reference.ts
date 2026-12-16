import { err, ok, type Result } from "../errors/result";
import { parseLocalDate, type LocalDate } from "../date/local-date";
import { contactText, copyContactVersion, contactVersionMatches, contactVersionCovers, type ContactReferenceVersion } from "./japan-phone";
import { validateJapanBankCodeShape, validateJapanBranchCodeShape, type JapanBankCode, type JapanBranchCode } from "./japan-financial-code";

export interface JapanInstitution { readonly bankCode:JapanBankCode; readonly name:string }
export interface JapanBranch { readonly bankCode:JapanBankCode; readonly branchCode:JapanBranchCode; readonly name:string }
export type FinancialQuery =
  | {readonly kind:"institution"|"branches";readonly bankCode:JapanBankCode}
  | {readonly kind:"branch";readonly bankCode:JapanBankCode;readonly branchCode:JapanBranchCode}
  | {readonly kind:"search";readonly text:string;readonly match:"exact"|"prefix"};
export type FinancialReferenceResult =
  | {readonly status:"found";readonly institutions:readonly JapanInstitution[];readonly branches:readonly JapanBranch[];readonly datasetVersion:ContactReferenceVersion}
  | {readonly status:"not_found";readonly datasetVersion:ContactReferenceVersion}
  | {readonly status:"unavailable"|"invalid_input"};
export interface JapanFinancialInstitutionProvider {
  datasetVersion():ContactReferenceVersion;
  getInstitution(bankCode:JapanBankCode,asOf:LocalDate):FinancialReferenceResult|Promise<FinancialReferenceResult>;
  searchInstitutions(text:string,match:"exact"|"prefix",asOf:LocalDate):FinancialReferenceResult|Promise<FinancialReferenceResult>;
  getBranches(bankCode:JapanBankCode,asOf:LocalDate):FinancialReferenceResult|Promise<FinancialReferenceResult>;
  getBranch(bankCode:JapanBankCode,branchCode:JapanBranchCode,asOf:LocalDate):FinancialReferenceResult|Promise<FinancialReferenceResult>;
}
const validName=(n:unknown):n is string=>contactText(n,128) && !!n.trim();
const validInstitution=(i:JapanInstitution):boolean=>!!i && validateJapanBankCodeShape(i.bankCode) && validName(i.name);
const validBranch=(b:JapanBranch):boolean=>!!b && validateJapanBankCodeShape(b.bankCode) && validateJapanBranchCodeShape(b.branchCode) && validName(b.name);
const copyInstitution=(i:JapanInstitution):JapanInstitution=>Object.freeze({bankCode:i.bankCode,name:i.name});
const copyBranch=(b:JapanBranch):JapanBranch=>Object.freeze({bankCode:b.bankCode,branchCode:b.branchCode,name:b.name});
const branchKey=(b:JapanBranch):string=>b.bankCode+":"+b.branchCode;
const validSearch=(s:unknown):s is string=>contactText(s,128) && s.trim()===s && !!s.trim();
const matches=(i:JapanInstitution,s:string,mode:"exact"|"prefix"):boolean=>
  mode==="exact" ? i.bankCode===s || i.name===s : i.bankCode.startsWith(s) || i.name.startsWith(s);
const unavailable=():FinancialReferenceResult=>Object.freeze({status:"unavailable"});
const invalid=():FinancialReferenceResult=>Object.freeze({status:"invalid_input"});
const absence=(v:ContactReferenceVersion):FinancialReferenceResult=>v.sourceStatus==="fixture" ? Object.freeze({status:"not_found",datasetVersion:v}) : unavailable();
const found=(v:ContactReferenceVersion,i:readonly JapanInstitution[],b:readonly JapanBranch[]):FinancialReferenceResult=>
  Object.freeze({status:"found",institutions:Object.freeze(i.map(copyInstitution)),branches:Object.freeze(b.map(copyBranch)),datasetVersion:v});

export const lookupJapanFinancialReference=async(q:FinancialQuery,asOf:unknown,p:JapanFinancialInstitutionProvider):Promise<FinancialReferenceResult>=>{
  const date=parseLocalDate(asOf);
  if (!q || !date.ok) return invalid();
  if (q.kind==="search") {
    if (!validSearch(q.text) || (q.match!=="exact" && q.match!=="prefix")) return invalid();
  } else if (q.kind==="institution" || q.kind==="branches" || q.kind==="branch") {
    if (!validateJapanBankCodeShape(q.bankCode) || (q.kind==="branch" && !validateJapanBranchCodeShape(q.branchCode))) return invalid();
  } else return invalid();
  try {
    // Capture the query before the asynchronous adapter is invoked.
    const query={...q};
    const v=copyContactVersion(p.datasetVersion());
    if (!v || !contactVersionCovers(v,date.value)) return unavailable();
    let r:FinancialReferenceResult;
    switch(query.kind) {
      case "institution":r=await p.getInstitution(query.bankCode,date.value);break;
      case "branches":r=await p.getBranches(query.bankCode,date.value);break;
      case "branch":r=await p.getBranch(query.bankCode,query.branchCode,date.value);break;
      case "search":r=await p.searchInstitutions(query.text,query.match,date.value);break;
      default:return invalid();
    }
    if (!r || (r.status!=="found" && r.status!=="not_found") || !contactVersionMatches(r.datasetVersion,v) ||
        !contactVersionMatches(p.datasetVersion(),v)) return unavailable();
    if (r.status==="not_found") return absence(v);
    const i=r.institutions,b=r.branches;
    if (!Array.isArray(i) || !Array.isArray(b) || i.length>100 || b.length>100 ||
        !i.every(validInstitution) || !b.every(validBranch) ||
        new Set(i.map(x=>x.bankCode)).size!==i.length || new Set(b.map(branchKey)).size!==b.length) return unavailable();
    if (query.kind==="search") {
      if (!i.length || b.length || !i.every(x=>matches(x,query.text,query.match))) return unavailable();
    } else {
      if (i.length!==1 || i[0].bankCode!==query.bankCode || !b.every(x=>x.bankCode===query.bankCode)) return unavailable();
      if (query.kind==="institution" && b.length) return unavailable();
      if (query.kind==="branch" && (b.length!==1 || b[0].branchCode!==query.branchCode)) return unavailable();
      if (query.kind==="branches" && !b.length && v.sourceStatus!=="fixture") return unavailable();
    }
    return found(v,i,b);
  } catch {return unavailable();}
};

export const createJapanFinancialReferenceSnapshot=(version:ContactReferenceVersion,
  institutions:readonly JapanInstitution[],branches:readonly JapanBranch[]):Result<JapanFinancialInstitutionProvider,"invalid_reference">=>{
  try {
    const v=copyContactVersion(version);
    if (!v || !Array.isArray(institutions) || institutions.length>5000 || !Array.isArray(branches) || branches.length>50000) return err("invalid_reference");
    const banks=new Map<JapanBankCode,JapanInstitution>(),byBank=new Map<JapanBankCode,JapanBranch[]>();
    const allBranches=new Map<string,JapanBranch>();
    for (const i of institutions) {
      if (!validInstitution(i) || banks.has(i.bankCode)) return err("invalid_reference");
      banks.set(i.bankCode,copyInstitution(i));
    }
    for (const b of branches) {
      if (!validBranch(b) || !banks.has(b.bankCode) || allBranches.has(branchKey(b))) return err("invalid_reference");
      const copied=copyBranch(b);
      allBranches.set(branchKey(b),copied);
      const list=byBank.get(b.bankCode)??[];
      list.push(copied);byBank.set(b.bankCode,list);
    }
    const inDate=(date:LocalDate):boolean=>parseLocalDate(date).ok && contactVersionCovers(v,date);
    const get=(code:JapanBankCode,date:LocalDate,branch?:JapanBranchCode,all=false):FinancialReferenceResult=>{
      if (!validateJapanBankCodeShape(code) || (branch!==undefined && !validateJapanBranchCodeShape(branch))) return invalid();
      if (!inDate(date)) return unavailable();
      const i=banks.get(code);
      if (!i) return absence(v);
      if (all) {
        const rows=byBank.get(code)??[];
        return rows.length>100 || (!rows.length && v.sourceStatus!=="fixture") ? unavailable() : found(v,[i],rows);
      }
      if (branch!==undefined) {
        const b=allBranches.get(code+":"+branch);
        return b ? found(v,[i],[b]) : absence(v);
      }
      return found(v,[i],[]);
    };
    const p:JapanFinancialInstitutionProvider={
      datasetVersion:()=>v,
      getInstitution:(code,date)=>get(code,date),
      getBranches:(code,date)=>get(code,date,undefined,true),
      getBranch:(code,branch,date)=>validateJapanBranchCodeShape(branch) ? get(code,date,branch) : invalid(),
      searchInstitutions:(s,mode,date)=>{
        if (!validSearch(s) || (mode!=="exact" && mode!=="prefix")) return invalid();
        if (!inDate(date)) return unavailable();
        const result:JapanInstitution[]=[];
        for (const i of banks.values()) {
          if (matches(i,s,mode)) result.push(i);
          if (result.length>100) return unavailable();
        }
        return result.length ? found(v,result,[]) : absence(v);
      },
    };
    return ok(Object.freeze(p));
  } catch {return err("invalid_reference");}
};
