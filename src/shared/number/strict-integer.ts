import { err, ok, type Result } from "../errors/result";

export interface StrictIntegerPolicy {
  readonly allowSign?: boolean;
  readonly allowGrouping?: boolean;
}

export type StrictIntegerError = "invalid_integer_policy" | "invalid_integer" | "unsafe_integer";

/** ASCII integer only. No coercion, partial parsing, locale inference or rounding. */
export const parseStrictInteger = (
  input: string,
  policy: StrictIntegerPolicy = {},
): Result<number, StrictIntegerError> => {
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).some(key => key !== "allowSign" && key !== "allowGrouping") ||
      (policy.allowSign !== undefined && typeof policy.allowSign !== "boolean") ||
      (policy.allowGrouping !== undefined && typeof policy.allowGrouping !== "boolean")) {
    return err("invalid_integer_policy");
  }
  if (typeof input !== "string" || input.length === 0 || input.length > 4096) {
    return err("invalid_integer");
  }
  const sign = policy.allowSign === true ? "[+-]?" : "";
  const digits = policy.allowGrouping === true ? "(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)" : "[0-9]+";
  // A negative lookahead of any character is a strict end assertion, unlike $ before a final newline.
  if (!new RegExp("^" + sign + digits + "(?![\\s\\S])").test(input)) {
    return err("invalid_integer");
  }
  const value = Number(input.replace(/,/g, ""));
  return Number.isSafeInteger(value) ? ok(value === 0 ? 0 : value) : err("unsafe_integer");
};
