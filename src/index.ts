import { type BusinessContact, type Claim, correctText, type Product, verifyText } from "./claims.js";

export { correctText, verifyText } from "./claims.js";
export type {
  BusinessContact, Claim, ClaimStatus, ClaimType, HoursRow, Product, VerifyOptions, VerifyResult,
} from "./claims.js";

export interface SentinelOptions {
  /** Your ground-truth catalog. */
  products?: readonly Product[];
  /** Business name. Required for contact facts to be checked. */
  brandName?: string;
  /** Other names the business is known by. */
  aliases?: readonly string[];
  /** Ground-truth contact facts (phone, email, location, hours, founders). */
  contact?: BusinessContact;
}

export interface CheckResult {
  /** True when no false claim was found. Not proof that the text is correct: see claimsChecked. */
  safe: boolean;
  /** Input with false values replaced where that can be done exactly; otherwise unchanged. */
  text: string;
  /** False claims that could not be replaced and are still in `text`. */
  uncorrected: Claim[];
  /** Every claim found, with its verdict. */
  claims: Claim[];
  /** Claims with a verdict. 0 means nothing could be checked. */
  claimsChecked: number;
}

export interface Sentinel {
  check(text: string): CheckResult;
}

/** Create a checker for one catalog. Runs locally: no network, no AI calls. */
export function createSentinel(options: SentinelOptions): Sentinel {
  const { products = [], brandName, aliases, contact } = options;
  const verify = (text: string) => verifyText(text, products, { brandName, aliases, contact });
  return {
    check(text) {
      if (typeof text !== "string") throw new TypeError("text must be a string");
      const result = verify(text);
      const wrong = result.claims.filter((c) => c.status === "hallucinated");
      const corrected = wrong.length ? correctText(text, wrong) : text;
      const uncorrected = wrong.length ? verify(corrected).claims.filter((c) => c.status === "hallucinated") : [];
      return {
        safe: wrong.length === 0,
        text: corrected,
        uncorrected,
        claims: result.claims,
        claimsChecked: result.claims_checked,
      };
    },
  };
}
