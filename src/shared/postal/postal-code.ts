import { err, ok, type Result } from "../errors/result";
import { normalizeForCodeInput } from "../text/japanese-normalization";

declare const postalBrand: unique symbol;
export type PostalCode = string & { readonly [postalBrand]: true };
export type PostalCodeError = "invalid_postal_code";
export const validateJapanPostalCodeShape = (input: unknown): input is PostalCode =>
  typeof input === "string" && /^[0-9]{7}(?![\s\S])/u.test(input);
export const normalizeJapanPostalCode = (input: unknown): Result<PostalCode, PostalCodeError> => {
  if (typeof input !== "string" || input.length < 7 || input.length > 8) return err("invalid_postal_code");
  const normalized = normalizeForCodeInput(input, { kind: "code-input", key: "japan-postal-code", version: "1" });
  if (!normalized.ok) return err("invalid_postal_code");
  const value = normalized.value.value;
  if (!/^(?:[0-9]{7}|[0-9]{3}-[0-9]{4})(?![\s\S])/u.test(value)) return err("invalid_postal_code");
  const canonical = value.replace("-", "");
  return validateJapanPostalCodeShape(canonical) ? ok(canonical) : err("invalid_postal_code");
};
export const formatJapanPostalCode = (input: unknown): Result<string, PostalCodeError> =>
  validateJapanPostalCodeShape(input) ? ok(input.slice(0, 3) + "-" + input.slice(3)) : err("invalid_postal_code");
