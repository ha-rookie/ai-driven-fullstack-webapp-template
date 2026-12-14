import { err, ok, type Result } from "../errors/result";
import { parseLocalDate, type LocalDate } from "./local-date";

export type EraError = "invalid_japanese_era_date" | "unsupported_era_input" | "invalid_era_metadata" | "outside_era_coverage" | "unsupported_era_format";
export type FirstYearStyle = "numeric" | "gannen";
export const formatJapaneseEra = (date: unknown, firstYearStyle: FirstYearStyle): Result<string, EraError> => {
  const d = parseLocalDate(date);
  if (!d.ok) return err("invalid_japanese_era_date");
  if (firstYearStyle !== "numeric" && firstYearStyle !== "gannen") return err("unsupported_era_format");
  try {
    const instant = new Date(0);
    instant.setUTCFullYear(Number(d.value.slice(0,4)),Number(d.value.slice(5,7))-1,Number(d.value.slice(8)));
    const formatter = new Intl.DateTimeFormat("ja-JP-u-ca-japanese-nu-latn", { calendar:"japanese", numberingSystem:"latn", timeZone:"UTC", era:"long", year:"numeric", month:"numeric", day:"numeric" });
    if (formatter.resolvedOptions().calendar !== "japanese" || formatter.resolvedOptions().numberingSystem !== "latn") return err("unsupported_era_format");
    const parts = formatter.formatToParts(instant);
    const part = (name: string) => parts.find(p=>p.type===name)?.value;
    const era=part("era"), year=part("year"), month=part("month"), day=part("day");
    if (!era || !year || !month || !day || !/^(?:元|[1-9][0-9]*)$/u.test(year) || !/^[0-9]+$/u.test(month) || !/^[0-9]+$/u.test(day)) return err("unsupported_era_format");
    if (Number(month)!==Number(d.value.slice(5,7)) || Number(day)!==Number(d.value.slice(8))) return err("unsupported_era_format");
    const y = year==="元" || year==="1" ? (firstYearStyle==="gannen"?"元":"1") : year;
    return ok(era+y+"年"+month+"月"+day+"日");
  } catch { return err("unsupported_era_format"); }
};
export interface JapaneseEraDefinition {
  readonly key:string; readonly nameJa:string; readonly shortName?:string;
  readonly effectiveFrom:string; readonly effectiveTo:string;
}
export interface JapaneseEraDataset { readonly version:string; readonly eras:readonly JapaneseEraDefinition[]; }
export interface JapaneseEraInputProfile { readonly format:"longJapanese"|"shortSlash"; readonly allowGannen:boolean; }
export interface JapaneseEraParser { readonly version:string; parse(input:unknown,profile:JapaneseEraInputProfile):Result<LocalDate,EraError>; }
const clean = (s:unknown):s is string => typeof s==="string" && s.length>0 && !/[\s/0-9年月日元]/u.test(s);
export const createJapaneseEraParser = (dataset:JapaneseEraDataset):Result<JapaneseEraParser,EraError> => {
  if (!dataset || typeof dataset.version!=="string" || !dataset.version.trim() || !Array.isArray(dataset.eras) || !dataset.eras.length) return err("invalid_era_metadata");
  const aliases=new Map<string,JapaneseEraDefinition>(), keys=new Set<string>();
  const eras:JapaneseEraDefinition[]=[];
  for (const e of dataset.eras) {
    if (!e || typeof e.key!=="string" || !e.key.trim() || keys.has(e.key) || !clean(e.nameJa) || (e.shortName!==undefined && !clean(e.shortName)) || !parseLocalDate(e.effectiveFrom).ok || !parseLocalDate(e.effectiveTo).ok || e.effectiveFrom>e.effectiveTo) return err("invalid_era_metadata");
    const copy=Object.freeze({...e});
    for (const alias of [copy.nameJa,copy.shortName]) {
      if (alias===undefined) continue;
      if (aliases.has(alias)) return err("invalid_era_metadata");
      aliases.set(alias,copy);
    }
    keys.add(e.key); eras.push(copy);
  }
  eras.sort((a,b)=>a.effectiveFrom.localeCompare(b.effectiveFrom));
  if (eras.some((e,i)=>i>0 && eras[i-1].effectiveTo>=e.effectiveFrom)) return err("invalid_era_metadata");
  const version=dataset.version;
  return ok(Object.freeze({version,parse:(input:unknown,profile:JapaneseEraInputProfile):Result<LocalDate,EraError>=>{
    if (!profile || typeof profile.allowGannen!=="boolean" || (profile.format!=="longJapanese" && profile.format!=="shortSlash") || typeof input!=="string" || input.length>128) return err("unsupported_era_input");
    const m=profile.format==="longJapanese"
      ? /^([^\s/0-9年月日元]+)(元|[1-9][0-9]{0,3})年([0-9]{1,2})月([0-9]{1,2})日(?![\s\S])/u.exec(input)
      : /^([^\s/0-9年月日元]+)(元|[1-9][0-9]{0,3})\/([0-9]{1,2})\/([0-9]{1,2})(?![\s\S])/u.exec(input);
    if (!m || (m[2]==="元" && !profile.allowGannen)) return err("unsupported_era_input");
    const e=aliases.get(m[1]);
    if (!e || (profile.format==="shortSlash" && m[1]!==e.shortName)) return err("unsupported_era_input");
    const year=Number(e.effectiveFrom.slice(0,4))+(m[2]==="元"?1:Number(m[2]))-1;
    const d=parseLocalDate(String(year).padStart(4,"0")+"-"+m[3].padStart(2,"0")+"-"+m[4].padStart(2,"0"));
    if (!d.ok) return err("invalid_japanese_era_date");
    return d.value<e.effectiveFrom || d.value>e.effectiveTo ? err("outside_era_coverage") : d;
  }}));
};
