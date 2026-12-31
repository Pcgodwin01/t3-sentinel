/**
 * Deterministic claim verification against ground-truth catalog data.
 * No network access and no AI model calls.
 *
 * Rules:
 *   - Never let a bigger lie be safer: any deviation beyond tolerance is
 *     flagged, with no upper bound.
 *   - Attribute each claim to ONE product, and only when that is certain:
 *     the product must be named in the claim's sentence, its bullet block,
 *     or the heading of its markdown section, with no other model competing
 *     (see makeAttributor). A paragraph about two products must not
 *     cross-match their prices.
 *   - Model identifiers must agree exactly: "XPS 13" is not the "XPS 15",
 *     "Inspiron 16 Plus" is not the "Inspiron 16". Ambiguous attribution
 *     ("XPS 15 or Inspiron 16 Plus: ~$1,000-1,800") is 'unverified', never
 *     'hallucinated': the checker must not cry wolf.
 *   - Price ranges ("$500-750", "between $X and $Y", "$1,300+") are ONE
 *     claim; hedges (~, about, starting at, from) widen tolerance to 15 %.
 *   - Ground truth comes from the merchant's product row, never from code.
 *     Specifications are read out of the product's own description/features.
 *   - A stated phone/email matching contact.other_phones/other_emails (a
 *     department, location, or staff line) is just as accurate as matching
 *     the main contact.phone/email — it is a real number for the entity, not
 *     a wrong one. Only unmatched against BOTH, with a main value on file, is
 *     'hallucinated'; unmatched with no main value on file is 'unverified'
 *     (the import may simply not have captured that line).
 *   - Unknown is not wrong: a fact the merchant never stated yields
 *     'unverified' (price null or <= 0, unknown stock) and never
 *     'hallucinated'. Spec units the merchant never stated are not checked.
 *   - Prices: "$1,299" reads as 1299; tolerance 0.1 % (at least one cent).
 *
 * Offsets: every regex runs on the original text (case-insensitive flags,
 * never on a lowercased copy), so claim.start/end index the caller's string
 * exactly and correctText can swap spans in place.
 */

/** Ground-truth product row. */
export interface Product {
  id: number;
  brand_id?: number;
  product_name: string;
  /** Number or numeric string. null = not stated. */
  price: number | string | null;
  currency?: string | null;
  sku?: string | null;
  description?: string | null;
  category?: string | null;
  /** jsonb: string[] or key/value object. */
  features?: unknown;
  /** Normalized stock: 'in_stock' | 'out_of_stock' | 'preorder' | ... | null. */
  stock_status?: string | null;
  /** Free-text availability column (fallback when stock_status is null). */
  availability?: string | null;
  url?: string | null;
  /**
   * What this row IS (products.kind): plan/feature/work/ticket/... per the
   * tracked entity's type (see _shared/entity-types.ts). Missing/unrecognized
   * reads as 'product' so brand rows written before this column existed keep
   * behaving exactly as before.
   */
  kind?: string | null;
}

/** Kinds whose price is a fact worth checking (a "feature" or "award" has no price). */
const PRICEABLE_KINDS = new Set([
  "product",
  "service",
  "plan",
  "ticket",
  "integration",
  "program",
  "session",
  "event",
  "item",
]);

/** Kinds that can meaningfully be "in stock" / "sold out". */
const STOCKABLE_KINDS = new Set(["product", "ticket"]);

function kindOf(product: Product): string {
  const k = (product.kind ?? "").trim().toLowerCase();
  return k || "product";
}

export type ClaimType =
  | "pricing"
  | "availability"
  | "specification"
  | "phone"
  | "email"
  | "location"
  | "hours"
  | "founded"
  | "founder";

/** The business-fact types (as opposed to product-catalog types). */
export const BUSINESS_FACT_CLAIM_TYPES: ReadonlySet<ClaimType> = new Set([
  "phone",
  "email",
  "location",
  "hours",
  "founded",
  "founder",
]);

/** Mirrors the claims.status CHECK set that the verifier can emit. */
export type ClaimStatus = "accurate" | "hallucinated" | "outdated" | "unverified";

/** One opening-hours row (brands.contact.hours[]): all free text except the clock times. */
export interface HoursRow {
  /** "Mon-Fri", "Sat", "Mon, Wed, Fri", "Sun"... */
  days?: string | null;
  /** "09:00", "9am", "9:30 AM"... */
  opens?: string | null;
  closes?: string | null;
}

/**
 * Ground-truth business facts. Every key is
 * optional: fill in only what applies.
 */
export interface BusinessContact {
  /** The business's MAIN/general phone (switchboard, admissions, "contact us"). */
  phone?: string | null;
  /** The business's MAIN/general email, same scope as `phone`. */
  email?: string | null;
  /**
   * Other official phone numbers (departments, campus offices, branch
   * locations, named staff) besides `phone`. A stated number matching any of
   * these is just as accurate as matching `phone` itself — it is a real
   * number for this entity, simply not its main one.
   */
  other_phones?: readonly string[] | null;
  /** Other official email addresses besides `email`, same rule as other_phones. */
  other_emails?: readonly string[] | null;
  street?: string | null;
  city?: string | null;
  region?: string | null;
  postal_code?: string | null;
  country?: string | null;
  /** Structured hours; prefer this when it fits. */
  hours?: readonly HoursRow[] | null;
  /** Free text used when structured hours don't fit (not machine-checked). */
  hours_text?: string | null;
  /** Founding year, as a 4-digit year (string or number). */
  founded?: string | number | null;
  founders?: readonly string[] | null;
  service_area?: string | null;
  price_range?: string | null;
  booking_url?: string | null;
}

/** One verified claim. */
export interface Claim {
  claim_type: ClaimType;
  /** Exact span of the source text the claim was read from (e.g. "$999"). */
  claim_text: string;
  /** Normalized value (e.g. "999", "24v", "in_stock"). */
  extracted_value: string;
  status: ClaimStatus;
  /** Formatted truth (e.g. "$1,299.00"); null when unverified. */
  ground_truth_value: string | null;
  /** 0..1 */
  confidence: number;
  product_id: number | null;
  product_name: string | null;
  /** Character offsets of claim_text in the input (end exclusive). */
  start: number;
  end: number;
}

export interface VerifyOptions {
  /** Brand name; lets the parser accept "<Brand> <product>" mentions. */
  brandName?: string;
  /**
   * Other names the entity is known by (brands.aliases). Treated exactly
   * like brandName: their words do not, by themselves, identify a product
   * ("AcmeCo products start at $5" is no more a product mention than "Acme
   * products..." is), and a claim near an alias mention attributes normally.
   */
  aliases?: readonly string[];
  /**
   * Skip the "product must be named" requirement. Only valid when exactly one
   * product is passed (validating copy generated FOR that product).
   */
  assumeSubject?: boolean;
  /**
   * Ground truth for business-fact claims (phone/email/location/hours/
   * founded/founder). Checked only when brandName or aliases is also given
   * (there must be a name to attribute a fact to); a fact contact does not
   * state yields 'unverified' at most, never 'hallucinated'.
   */
  contact?: BusinessContact;
}

export interface VerifyResult {
  claims: Claim[];
  /** Claims with a verdict other than 'unverified'. */
  claims_checked: number;
  /** Claims with status 'hallucinated'. */
  hallucinations: number;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Prose rounds prices: $99.995 written as "$100" is not a hallucination. */
export const PRICE_MIN_TOLERANCE = 0.01;
/** Relative price tolerance (0.1 %). */
export const PRICE_RELATIVE_TOLERANCE = 0.001;
/**
 * Hedged prices ("~$1,300", "about $999", "starting at $749") are estimates,
 * not quotes: they are judged within +/-15 % of ground truth.
 */
export const PRICE_APPROX_TOLERANCE = 0.15;
/**
 * Ranges and bounds ("$500-750", "under $800") are already approximate: the
 * truth may sit 5 % outside the stated bounds (15 % when also hedged, "~$500-750").
 */
export const PRICE_RANGE_TOLERANCE = 0.05;

/**
 * How far (characters) a claim may sit from the product mention it is
 * attributed to (parser._ATTRIBUTION_WINDOW). Beyond this the value is more
 * likely about something else (a competitor, another paragraph) than about
 * the product, so it is left unattributed rather than guessed.
 */
export const ATTRIBUTION_WINDOW = 160;

/**
 * How far apart a product name's words may sit and still read as that name.
 * "The Archived Snowboard" spans ~22 characters.
 */
export const MENTION_SPAN = 48;

const STOPWORDS = new Set(["with", "the", "and", "for", "kit", "set", "pack", "new", "our"]);

/** Number not preceded by another digit/decimal/thousands separator. */
const NUM = String.raw`(?<![\d.,])(\d+(?:\.\d+)?)`;

/**
 * Units worth checking. Deliberately conservative: a unit is only ever
 * checked when the merchant's own copy states a value for it.
 * The inch pattern must not read "500 in-lbs" (torque) or "5 in stock"
 * as a length: a bare "in" must touch the number (or follow a hyphen) and
 * must not be followed by a hyphen.
 */
export const SPEC_UNITS: ReadonlyArray<readonly [string, string]> = [
  ["v", String.raw`${NUM}\s*v(?:olts?)?\b`],
  ["w", String.raw`${NUM}\s*w(?:atts?)?\b`],
  ["ah", String.raw`${NUM}\s*ah\b`],
  ["mm", String.raw`${NUM}\s*mm\b`],
  ["cm", String.raw`${NUM}\s*cm\b`],
  ["kg", String.raw`${NUM}\s*kg\b`],
  ["lb", String.raw`${NUM}\s*(?:lbs?|pounds?)\b(?!-)`],
  ["in", String.raw`${NUM}(?:\s*(?:inch(?:es)?\b|")|-?in\b(?!-))`],
  ["sqft", String.raw`${NUM}\s*sq\.?\s*ft\b`],
  ["ml", String.raw`${NUM}\s*ml\b`],
  ["l", String.raw`${NUM}\s*l(?:itres?|iters?)\b`],
  ["gb", String.raw`${NUM}\s*gb\b`],
  ["hz", String.raw`${NUM}\s*hz\b`],
];

/** "$1,299", "$1299", "$ 49.99". Commas are stripped before parsing. */
const PRICE_RE = /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/g;
/** Second half of a range: "-750", " - $2,000", " to $1,800", " and $900" (only after "between"). */
const RANGE_TAIL_RE = /^(\s*(?:-|\u2013|\u2014|to\b|and\b)\s*)(?:\$\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/i;
/** Hedges immediately before a price. */
const HEDGE = String.raw`(?:~|\u2248|\babout|\baround|\broughly|\bapproximately|\bapprox\.?|\bcirca|\bnearly|\balmost|\bestimated|\best\.)`;
const APPROX_BEFORE = new RegExp(String.raw`${HEDGE}\s*$`, "i");
/** "starting at $X": X is the entry price. Also a hedge. */
const FROM_BEFORE = new RegExp(
  String.raw`\b(?:starting\s+(?:at|from)|starts?\s+(?:at|from)|from|as\s+low\s+as)\s*(?:${HEDGE}\s*)?$`,
  "i",
);
const UPTO_BEFORE = new RegExp(
  String.raw`\b(?:under|below|less\s+than|up\s+to|no\s+more\s+than|at\s+most|cheaper\s+than)\s*(?:${HEDGE}\s*)?$`,
  "i",
);
const OVER_BEFORE = new RegExp(
  String.raw`\b(?:over|above|more\s+than|at\s+least|upwards\s+of)\s*(?:${HEDGE}\s*)?$`,
  "i",
);

/**
 * What a price expression asserts.
 *   exact  "$1,299"               truth within 0.1 % (15 % when hedged)
 *   range  "$500-750", "$1,300+"  truth within [lo, hi] +/- 5 % (15 % hedged); "+" = no upper bound
 *   from   "starting at $749"     entry price: X above truth (+15 %) is wrong; X within 15 % is
 *                                 accurate; X far BELOW truth is unverified (a cheaper
 *                                 configuration or promo may exist, the row may be one config)
 *   upto   "under $800"           truth <= X (+5 %, 15 % hedged)
 *   over   "over $1,000"          truth >= X (-5 %, 15 % hedged)
 */
interface PriceExpr {
  kind: "exact" | "range" | "from" | "upto" | "over";
  lo: number;
  hi: number;
  approx: boolean;
  start: number;
  end: number;
}

function amount(intPart: string, frac: string | undefined): number {
  return Number(intPart.replace(/,/g, "") + (frac ? `.${frac}` : ""));
}

/** Every price expression in the text, a range read as ONE claim. */
function priceExpressions(text: string): PriceExpr[] {
  const out: PriceExpr[] = [];
  let consumed = 0;
  const re = new RegExp(PRICE_RE.source, "g");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index < consumed) continue;
    let start = m.index;
    let end = m.index + m[0].length;
    const lo = amount(m[1], m[2]);
    let hi = lo;
    let kind: PriceExpr["kind"] = "exact";
    const pre = text.slice(Math.max(0, start - 48), start);
    const between = /\bbetween\s*$/i.exec(pre);
    const tail = RANGE_TAIL_RE.exec(text.slice(end));
    if (tail) {
      const conn = tail[1].trim().toLowerCase();
      const upper = amount(tail[2], tail[3]);
      if (upper > lo && (conn !== "and" || between)) {
        hi = upper;
        kind = "range";
        end += tail[0].length;
        if (between) start -= between[0].length;
      }
    }
    if (text[end] === "+") {
      hi = Infinity;
      kind = "range";
      end++;
    }
    consumed = end;
    // "$1.3k", "$2 million": a scale we do not read. Skip rather than misread.
    if (/^\s*(?:k|m|bn?|mm|million|billion|thousand)\b/i.test(text.slice(end))) continue;
    const hedgeZone = text.slice(Math.max(0, start - 48), start);
    let approx = APPROX_BEFORE.test(hedgeZone);
    if (kind === "exact") {
      if (FROM_BEFORE.test(hedgeZone)) {
        kind = "from";
        approx = true;
      } else if (UPTO_BEFORE.test(hedgeZone)) kind = "upto";
      else if (OVER_BEFORE.test(hedgeZone)) kind = "over";
    } else if (FROM_BEFORE.test(hedgeZone)) approx = true;
    out.push({ kind, lo, hi, approx, start, end });
  }
  return out;
}

/** Does the price expression agree with the merchant's price? null = cannot tell. */
function priceConsistent(e: PriceExpr, truth: number): boolean | null {
  const bound = e.approx ? PRICE_APPROX_TOLERANCE : PRICE_RANGE_TOLERANCE;
  switch (e.kind) {
    case "exact": {
      const rel = e.approx ? PRICE_APPROX_TOLERANCE : PRICE_RELATIVE_TOLERANCE;
      return Math.abs(e.lo - truth) <= Math.max(PRICE_MIN_TOLERANCE, truth * rel);
    }
    case "range":
      return truth >= e.lo * (1 - bound) - PRICE_MIN_TOLERANCE && truth <= e.hi * (1 + bound) + PRICE_MIN_TOLERANCE;
    case "from":
      if (e.lo > truth * (1 + PRICE_APPROX_TOLERANCE) + PRICE_MIN_TOLERANCE) return false;
      return e.lo >= truth * (1 - PRICE_APPROX_TOLERANCE) - PRICE_MIN_TOLERANCE ? true : null;
    case "upto":
      return truth <= e.lo * (1 + bound) + PRICE_MIN_TOLERANCE;
    case "over":
      return truth >= e.lo * (1 - bound) - PRICE_MIN_TOLERANCE;
  }
}

/** Normalized claim value: "999", "~999", "500-750", "1300+", "<=800", ">=1000". */
function priceValue(e: PriceExpr): string {
  switch (e.kind) {
    case "exact":
      return (e.approx ? "~" : "") + fmtNum(e.lo);
    case "range":
      return e.hi === Infinity ? `${fmtNum(e.lo)}+` : `${fmtNum(e.lo)}-${fmtNum(e.hi)}`;
    case "from":
      return `${fmtNum(e.lo)}+`;
    case "upto":
      return `<=${fmtNum(e.lo)}`;
    case "over":
      return `>=${fmtNum(e.lo)}`;
  }
}

/** Phrases asserting the product can be bought now. */
const IN_STOCK_PHRASES = [
  "in stock",
  "in-stock",
  "available now",
  "ships today",
  "ready to ship",
  "available for immediate",
];

/** Phrases asserting the product cannot be bought now. */
const OUT_OF_STOCK_PHRASES = [
  "out of stock",
  "out-of-stock",
  "sold out",
  "not in stock",
  "not available",
  "no longer available",
  "currently unavailable",
  "unavailable",
  "discontinued",
];

/** A positive phrase preceded by a negation ("isn't in stock") is not a positive claim. */
const NEGATION_BEFORE = /(?:\bnot|\bno longer|\bnever|n't|\bno)\s+(?:\w+\s+)?$/i;

/**
 * Phrases asserting a priceable thing (typically a plan) costs nothing.
 * Scoped to unambiguous phrasing so "gluten-free", "hands-free" and "feel
 * free to ask" are never read as a price claim.
 */
const FREE_PRICE_PHRASES = [
  "free plan",
  "free tier",
  "free version",
  "completely free",
  "totally free",
  "entirely free",
  "free to use",
  "available for free",
  "for free",
  "is free",
  "costs nothing",
  "no cost",
  "at no cost",
  "free of charge",
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parse a stored price ("1,299.00", 1299, "$5") to a number, or null. */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const s = String(value).replace(/[,$\s]/g, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** "$1,299.00" */
export function formatPrice(n: number): string {
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Compact number like Python's `:g` for spec values (18, 2.5). */
function fmtNum(n: number): string {
  return String(Number(n.toPrecision(12)));
}

/** Words that identify a product name (len > 3, not a stopword, not a brand word). */
function keyWords(name: string, brandWords: ReadonlySet<string>): string[] {
  const all = (name ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const words = all.filter((w) => w.length > 3 && !STOPWORDS.has(w));
  // "<Brand> <product>": the brand's own words appear all over text about the
  // brand, so they do not identify one product. Keep them only when nothing
  // else is left.
  const distinctive = words.filter((w) => !brandWords.has(w));
  return distinctive.length ? distinctive : words;
}

function startsOf(text: string, pattern: string): number[] {
  const out: number[] = [];
  const re = new RegExp(pattern, "gi");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push(m.index);
    if (m[0] === "") re.lastIndex++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

/**
 * A reference to a model in the text. `product` is the ground-truth index it
 * names, or null for a model the merchant does not list ("XPS 13" in a scan
 * about the XPS 15): those still count, because a price next to them is not
 * about our product. `identity` says which model it is; two mentions with
 * different identities in one block make the block ambiguous.
 */
interface Mention {
  start: number;
  end: number;
  product: number | null;
  identity: string;
  /** Named through slash alternatives ("XPS 15/17"): the product is named, but so is a sibling. */
  alternatives: boolean;
}

/**
 * Variant words that make a different model: "Inspiron 16 Plus" is not the
 * "Inspiron 16", and "iPhone 15 Pro" is not the "iPhone 15".
 */
const VARIANT_WORDS = new Set(["plus", "pro", "max", "ultra", "mini", "air", "lite", "xl", "se"]);

/** Tokens that identify a model within a family: numbers ("15", "s24") and variant words. */
function isModelToken(t: string): boolean {
  return /\d/.test(t) || VARIANT_WORDS.has(t);
}

/** A token that, written right after a model name, makes it a more specific (different) model. */
function isExtensionToken(t: string): boolean {
  return VARIANT_WORDS.has(t) || /^\d{1,5}[a-z]?$/.test(t);
}

/**
 * Capitalized words followed by a number that are not product families
 * ("Top 10", "Windows 11", "RTX 4060"). Only used to spot OTHER models; a
 * miss here can only make a verdict more confident, a hit only less.
 */
const GENERIC_FAMILY_STOP = new Set([
  "a", "an", "the", "and", "or", "for", "with", "from", "to", "of", "in", "on", "at", "by", "is", "are",
  "top", "best", "under", "over", "about", "around", "only", "just", "up", "save", "get", "buy", "all",
  "price", "prices", "priced", "cost", "costs", "budget", "tier", "plan", "option", "options", "step",
  "part", "chapter", "section", "page", "item", "items", "number", "no", "rank", "ranked", "rating",
  "series", "gen", "generation", "version", "model", "models", "edition", "size", "day", "days", "week",
  "weeks", "month", "months", "year", "years", "hour", "hours", "minute", "minutes", "grade", "level",
  "class", "room", "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "windows", "android", "ios", "macos", "office",
  "ryzen", "core", "rtx", "gtx", "radeon", "snapdragon", "ram", "ddr", "usb", "wifi", "bluetooth",
  "intel", "amd", "nvidia", "geforce", "thunderbolt", "hdmi", "lpddr", "ssd", "pcie", "gen",
]);

interface Token {
  text: string;
  lower: string;
  start: number;
  end: number;
}

/** Alphanumeric words; "15/17" stays one token so its alternatives travel together. */
function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const re = /[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)*/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push({ text: m[0], lower: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

const WS_OR_HYPHEN = /^[ \t-]*$/;
const WS = /^[ \t]+$/;

/**
 * Mentions of a product whose name carries a model identifier ("Dell XPS 15",
 * "Widget Pro"). The family word right before the first model token plus the
 * model tokens must appear contiguously and agree exactly: "XPS 13" is not
 * the "XPS 15", "Inspiron 15" is not the "Inspiron 16", and a trailing
 * variant or model number ("Inspiron 16 Plus", "XPS 15 9530") makes it a
 * different model. Slash alternatives ("XPS 15/17") name each listed model.
 * Returns null when the name has no model identifier (use mentionPositions).
 */
function modelMentions(text: string, tokens: readonly Token[], product: Product, idx: number): Mention[] | null {
  const name = ((product.product_name ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w !== "the");
  const first = name.findIndex(isModelToken);
  // No model identifier, or nothing before it to anchor the family ("15 Pro").
  if (first < 1) return null;
  const family = name[first - 1];
  if (family.length < 2 || !/[a-z]/.test(family)) return null;
  let last = first;
  while (last + 1 < name.length && isModelToken(name[last + 1])) last++;
  const required = name.slice(first - 1, last + 1);
  const nameSet = new Set(name);

  const out: Mention[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].lower !== required[0]) continue;
    let alternatives = false;
    let ok = true;
    for (let k = 1; k < required.length; k++) {
      const t = tokens[i + k];
      if (!t || !WS_OR_HYPHEN.test(text.slice(tokens[i + k - 1].end, t.start))) {
        ok = false;
        break;
      }
      if (t.lower === required[k]) continue;
      if (t.lower.includes("/") && t.lower.split("/").includes(required[k])) {
        alternatives = true;
        continue;
      }
      ok = false;
      break;
    }
    if (!ok) continue;
    // Optional trailing words of the full name ("Dell XPS 15 Laptop").
    let endIdx = i + required.length - 1;
    for (let n = last + 1; n < name.length; n++) {
      const t = tokens[endIdx + 1];
      if (!t || !WS.test(text.slice(tokens[endIdx].end, t.start)) || t.lower !== name[n]) break;
      endIdx++;
    }
    const next = tokens[endIdx + 1];
    if (
      next && WS.test(text.slice(tokens[endIdx].end, next.start)) && !nameSet.has(next.lower) &&
      next.lower.split("/").some(isExtensionToken)
    ) continue; // "Inspiron 16 Plus", "XPS 15 9530": a different model.
    out.push({
      start: tokens[i].start,
      end: tokens[endIdx].end,
      product: idx,
      identity: alternatives ? `p${idx}:${text.slice(tokens[i].start, tokens[endIdx].end).toLowerCase()}` : `p${idx}`,
      alternatives,
    });
  }
  return out;
}

/**
 * Models the merchant does not list: a capitalized family word followed by a
 * model number ("XPS 13", "Inspiron 16 Plus", "Inspiron 14/15").
 */
function genericModelMentions(text: string, tokens: readonly Token[]): Mention[] {
  const out: Mention[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    const fam = tokens[i];
    if (!/^[A-Z][A-Za-z]+$/.test(fam.text) || GENERIC_FAMILY_STOP.has(fam.lower)) continue;
    const num = tokens[i + 1];
    if (!WS.test(text.slice(fam.end, num.start))) continue;
    if (!/^\d{1,5}[a-uxyz]?(?:\/\d{1,5}[a-uxyz]?)*$/.test(num.lower)) continue;
    let endIdx = i + 1;
    let extraNumber = false;
    while (endIdx + 1 < tokens.length) {
      const t = tokens[endIdx + 1];
      if (!WS.test(text.slice(tokens[endIdx].end, t.start))) break;
      if (VARIANT_WORDS.has(t.lower)) endIdx++;
      else if (!extraNumber && /^\d{3,5}$/.test(t.lower)) {
        extraNumber = true;
        endIdx++;
      } else break;
    }
    const span = tokens.slice(i, endIdx + 1).map((t) => t.lower).join(" ");
    out.push({ start: fam.start, end: tokens[endIdx].end, product: null, identity: `m:${span}`, alternatives: false });
    i = endIdx;
  }
  return out;
}

/**
 * Character spans where a product WITHOUT a model identifier is referred
 * to. Two distinctive words are required, in name order and within
 * MENTION_SPAN: with live data "The Out of Stock Snowboard" matched "the
 * archived snowboard is in stock" because both words were present, reversed
 * and far apart.
 */
function mentionPositions(
  text: string,
  product: Product,
  brandWords: ReadonlySet<string>,
): Array<{ start: number; end: number }> {
  const words = keyWords(product.product_name, brandWords);
  if (!words.length) {
    // No distinctive word ("Pro X"): fall back to the literal full name.
    const name = (product.product_name ?? "").trim();
    if (name.length < 3) return [];
    return startsOf(text, String.raw`(?<![\w])${escapeRegExp(name)}(?![\w])`).map((s) => ({
      start: s,
      end: s + name.length,
    }));
  }
  const occurrences = words.map((w) => startsOf(text, String.raw`\b${escapeRegExp(w)}`));
  if (words.length === 1) return occurrences[0].map((s) => ({ start: s, end: s + words[0].length }));
  if (!occurrences[0].length || !occurrences[1].length) return [];

  const spans: Array<{ start: number; end: number }> = [];
  for (const first of occurrences[0]) {
    let cursor = first;
    let cursorLen = words[0].length;
    let matched = 1;
    for (let k = 1; k < occurrences.length; k++) {
      const next = occurrences[k].find((p) => p > cursor && p <= first + MENTION_SPAN);
      if (next === undefined) break;
      cursor = next;
      cursorLen = words[k].length;
      matched++;
    }
    if (matched >= 2) spans.push({ start: first, end: cursor + cursorLen });
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

/**
 * How sure we are that a claim is about the product it was attributed to.
 *   sure     - exactly one model named in the claim's block: full verdict.
 *   lenient  - the product is named, but as one of slash alternatives
 *              ("XPS 15/17"): a matching value is accurate, a mismatch is
 *              only unverified (it may be about the sibling).
 *   unsure   - several models share the block ("XPS 15 or Inspiron 16
 *              Plus"): always unverified.
 */
type AttributionMode = "sure" | "lenient" | "unsure";

interface Attribution {
  idx: number;
  mode: AttributionMode;
}

interface Title {
  start: number;
  end: number;
  level: number;
}

/** Markdown headings (level 1-6) and bold-only lines ("**Dell XPS 15**", level 7). */
function titlesOf(text: string): Title[] {
  const out: Title[] = [];
  const re = /^[^\n]*$/gm;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const line = m[0];
    const h = /^\s{0,3}(#{1,6})\s+\S/.exec(line);
    if (h) out.push({ start: m.index, end: m.index + line.length, level: h[1].length });
    else if (/^\s*\*\*[^*\n]+\*\*\s*:?\s*$/.test(line)) out.push({ start: m.index, end: m.index + line.length, level: 7 });
    if (line === "") re.lastIndex++;
  }
  return out;
}

/** [start, end) of the sentence around `pos`: bounded by line breaks and . ! ? followed by space. */
function sentenceAt(text: string, pos: number): [number, number] {
  let s = pos;
  while (s > 0) {
    const ch = text[s - 1];
    if (ch === "\n") break;
    if (/\s/.test(ch) && s >= 2 && /[.!?]/.test(text[s - 2])) break;
    s--;
  }
  let e = pos;
  while (e < text.length) {
    const ch = text[e];
    if (ch === "\n") break;
    if (/[.!?]/.test(ch) && (e + 1 >= text.length || /\s/.test(text[e + 1]))) {
      e++;
      break;
    }
    e++;
  }
  return [s, e];
}

/** [start, end) of the paragraph around `pos`: bounded by blank lines and title lines. */
function paragraphAt(text: string, pos: number, titles: readonly Title[]): [number, number] {
  const inTitle = titles.find((t) => t.start <= pos && pos <= t.end);
  if (inTitle) return [inTitle.start, inTitle.end];
  let s = text.lastIndexOf("\n\n", pos - 1);
  s = s < 0 ? 0 : s + 2;
  let e = text.indexOf("\n\n", pos);
  if (e < 0) e = text.length;
  for (const t of titles) {
    if (t.end <= pos && t.end >= s) s = t.end;
    if (t.start > pos && t.start < e) e = t.start;
  }
  return [s, e];
}

/** Connector-only text between two mentions: they are named together ("X or Y", "X/Y", "X, Y"). */
function joinedBy(gap: string, brandWords: ReadonlySet<string>): boolean {
  if (gap.includes("\n")) return false;
  const stripped = gap
    .toLowerCase()
    .replace(/[a-z0-9]+/g, (w) => (brandWords.has(w) || w === "the" || w === "a" || w === "an" ? " " : w));
  return /^[\s,/&+()]*(?:(?:or|and|vs\.?|versus|nor)[\s,/&+()]*)?$/.test(stripped);
}

/** The verdict a set of mentions supports (see AttributionMode). */
function fromMentions(ms: readonly Mention[]): Attribution | null {
  const products = [...new Set(ms.map((m) => m.product).filter((p): p is number => p !== null))];
  if (!products.length) return null;
  const identities = new Set(ms.map((m) => m.identity));
  if (identities.size === 1) return { idx: products[0], mode: ms.some((m) => m.alternatives) ? "lenient" : "sure" };
  return { idx: products[0], mode: "unsure" };
}

/**
 * Decide which product (if any) a claim at `pos` is about, looking outward:
 *   1. its sentence: the nearest preceding mention (and anything joined to
 *      it by "or"/"and"/"/"), or, when the claim comes first, the one model
 *      the sentence names after it;
 *   2. its paragraph / bullet block: only when the block names exactly one
 *      model (several -> unsure);
 *   3. its markdown section: the nearest enclosing heading or bold title
 *      line that names a model, if that heading and the section up to the
 *      claim name exactly one model.
 * Steps 1-2 also require the mention within ATTRIBUTION_WINDOW characters.
 * Anything else is left unattributed: unknown is not wrong.
 */
function makeAttributor(
  text: string,
  mentions: readonly Mention[],
  brandWords: ReadonlySet<string>,
): (pos: number) => Attribution | null {
  const titles = titlesOf(text);
  const within = (s: number, e: number) => mentions.filter((m) => m.start >= s && m.start < e);

  const groupOf = (m: Mention): Mention[] => {
    const i = mentions.indexOf(m);
    let lo = i;
    let hi = i;
    while (lo > 0 && joinedBy(text.slice(mentions[lo - 1].end, mentions[lo].start), brandWords)) lo--;
    while (hi + 1 < mentions.length && joinedBy(text.slice(mentions[hi].end, mentions[hi + 1].start), brandWords)) hi++;
    return mentions.slice(lo, hi + 1);
  };

  return (pos: number) => {
    // 1. sentence
    const [ss, se] = sentenceAt(text, pos);
    const inSentence = within(ss, se);
    if (inSentence.length) {
      const before = inSentence.filter((m) => m.start <= pos);
      if (before.length) {
        const nearest = before[before.length - 1];
        if (pos - nearest.start > ATTRIBUTION_WINDOW) return null;
        return fromMentions(groupOf(nearest));
      }
      if (inSentence[0].start - pos > ATTRIBUTION_WINDOW) return null;
      return fromMentions(inSentence);
    }
    // 2. paragraph / bullet block
    const [ps, pe] = paragraphAt(text, pos, titles);
    const inParagraph = within(ps, pe);
    if (inParagraph.length) {
      const distance = Math.min(...inParagraph.map((m) => Math.abs(m.start - pos)));
      if (distance > ATTRIBUTION_WINDOW) return null;
      return fromMentions(inParagraph);
    }
    // 3. enclosing section heading
    let level = titles.find((t) => t.start <= pos && pos <= t.end)?.level ?? Infinity;
    for (let i = titles.length - 1; i >= 0; i--) {
      const t = titles[i];
      if (t.end > pos || t.level >= level) continue;
      level = t.level;
      if (!within(t.start, t.end).length) continue;
      return fromMentions(within(t.start, pos));
    }
    return null;
  };
}

/**
 * Status for a claim given whether its value agrees with ground truth
 * (null = cannot tell) and how sure the attribution is. Only a sure
 * attribution can produce 'hallucinated'.
 */
function judge(consistent: boolean | null, mode: AttributionMode): ClaimStatus {
  if (consistent === null || mode === "unsure") return "unverified";
  if (consistent) return "accurate";
  return mode === "sure" ? "hallucinated" : "unverified";
}

function featuresText(features: unknown): string {
  if (features === null || features === undefined) return "";
  if (typeof features === "string") return features;
  if (Array.isArray(features)) return features.map(featuresText).join(" ");
  if (typeof features === "object") {
    return Object.entries(features as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${featuresText(v)}`)
      .join(" ");
  }
  return String(features);
}

/** The merchant's own words: the only source specs are judged against. */
function groundTruthText(product: Product): string {
  const policies = (product as unknown as Record<string, unknown>).policies;
  return [
    product.product_name ?? "",
    product.description ?? "",
    featuresText(product.features),
    typeof policies === "string" ? policies : "",
  ].join(" ");
}

/** Every unit-bearing number in a piece of text, keyed by unit. */
function specValues(text: string): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const [unit, pattern] of SPEC_UNITS) {
    const re = new RegExp(pattern, "gi");
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const v = Number(m[1]);
      const list = found.get(unit) ?? [];
      if (!list.some((x) => Math.abs(x - v) < 1e-9)) list.push(v);
      found.set(unit, list);
    }
  }
  for (const list of found.values()) list.sort((a, b) => a - b);
  return found;
}

export type StockState = "in_stock" | "out_of_stock" | "preorder";

/**
 * Normalized stock for a product: stock_status when set, otherwise derived
 * from the free-text availability column. null = the merchant did not say.
 */
export function stockOf(product: Product): StockState | null {
  const status = (product.stock_status ?? "").trim().toLowerCase();
  if (status) {
    if (["unavailable", "out_of_stock", "outofstock", "discontinued", "sold_out"].includes(status)) {
      return "out_of_stock";
    }
    if (status === "in_stock" || status === "instock") return "in_stock";
    if (status === "preorder" || status === "pre_order") return "preorder";
  }
  const free = (product.availability ?? "").trim();
  if (!free) return null;
  if (/out of stock|unavailable|discontinued|sold out/i.test(free)) return "out_of_stock";
  if (/pre-?order/i.test(free)) return "preorder";
  if (/in stock|available/i.test(free)) return "in_stock";
  return null;
}

function phraseMatches(text: string, phrases: readonly string[]): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const phrase of phrases) {
    const re = new RegExp(String.raw`(?<![\w-])${escapeRegExp(phrase)}(?![\w-])`, "gi");
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      out.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  // Longest first at each position, then drop spans covered by an earlier one
  // ("not in stock" swallows its "in stock"; "currently unavailable" its "unavailable").
  out.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Array<{ start: number; end: number }> = [];
  for (const m of out) {
    if (kept.some((k) => m.start < k.end && k.start < m.end)) continue;
    kept.push(m);
  }
  return kept;
}

/** Literal occurrences of every product name in the text. */
function nameSpans(text: string, products: readonly Product[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const p of products) {
    const name = (p.product_name ?? "").trim();
    if (name.length < 3) continue;
    const re = new RegExp(String.raw`(?<![\w])${escapeRegExp(name)}(?![\w])`, "gi");
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Business facts: phone, email, location, hours, founded, founder
// ---------------------------------------------------------------------------

function freshRe(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags);
}

function factStatus(consistent: boolean | null): ClaimStatus {
  if (consistent === null) return "unverified";
  return consistent ? "accurate" : "hallucinated";
}

/**
 * Spans where the entity (brand name or an alias) is literally named,
 * case-insensitive, whole phrase. Names under 2 characters are skipped: too
 * short to mean anything on their own.
 */
function entitySpans(text: string, names: readonly string[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const raw of names) {
    const name = (raw ?? "").trim();
    if (name.length < 2) continue;
    const re = new RegExp(String.raw`(?<![\w])${escapeRegExp(name)}(?![\w])`, "gi");
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Whether a position in `text` is attributable to the entity: its name or an
 * alias must be named in the same sentence/line, or in the nearest enclosing
 * heading (markdown heading or a bold-only line) that names it. No wider
 * paragraph fallback on purpose, unlike makeAttributor's product scoping: a
 * numbered or bulleted list (a "best plumbers near me" answer) commonly
 * packs several businesses into one blank-line-free block with no heading of
 * its own, and a fact sitting anywhere in that block would otherwise read as
 * attributable to all of them. A sentence/line is the one scope narrow
 * enough that another business's line never names us. There is also only one
 * entity to attribute to here, so unlike products there is no "unsure"
 * state: a fact is either named close enough, or left unattributed.
 */
function makeEntityAttributor(
  text: string,
  brandName: string | undefined,
  aliases: readonly string[],
): (pos: number) => boolean {
  const names = [brandName, ...aliases].filter((n): n is string => !!n && n.trim().length >= 2);
  const mentions = names.length ? entitySpans(text, names) : [];
  if (!mentions.length) return () => false;
  const titles = titlesOf(text);
  const within = (s: number, e: number) => mentions.filter((m) => m.start >= s && m.start < e);

  return (pos: number) => {
    const [ss, se] = sentenceAt(text, pos);
    const inSentence = within(ss, se);
    if (inSentence.length) return inSentence.some((m) => Math.abs(m.start - pos) <= ATTRIBUTION_WINDOW);
    let level = titles.find((t) => t.start <= pos && pos <= t.end)?.level ?? Infinity;
    for (let i = titles.length - 1; i >= 0; i--) {
      const t = titles[i];
      if (t.end > pos || t.level >= level) continue;
      level = t.level;
      if (within(t.start, t.end).length) return true;
    }
    return false;
  };
}

/** "(555) 123-4567" / "555-123-4567" / "+1 555.123.4567": a separator is required between every group, so a bare run of 10 digits (an order number, a tracking id) is never read as a phone number. */
const PHONE_RE = /(?<![\w-])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])/g;

function phoneDigits(raw: string): string {
  return raw.replace(/\D/g, "");
}

/** Last 10 digits (NANP): a leading "1" country code never participates in the comparison. */
function phoneLast10(raw: string): string | null {
  const d = phoneDigits(raw);
  return d.length >= 10 ? d.slice(-10) : null;
}

/** name@domain.tld. */
const EMAIL_RE =
  /[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** "located in Memphis", "based in Memphis, TN", "headquartered in Memphis". Narrow on purpose: a city named in a list of places served ("serves Memphis, Nashville and Jackson") never matches — there is no "located/based/headquartered" verb. */
const LOCATION_CITY_RE = /\b(?:located|based|headquartered)\s+in\s+([^,.;!?\n]{2,60})/gi;
/** "located at 123 Beale St", "address is 123 Beale St, Memphis". */
const LOCATION_STREET_RE = /\b(?:located\s+at|address\s+is)\s+([^.;!?\n]{3,80})/gi;

/** Text up to the first ", " or " and "; keeps a long run-on clause from being read as a place name. */
function firstClause(s: string): string {
  const m = /^(.*?)(?:\s+and\s+|,|$)/i.exec(s.trim());
  return (m ? m[1] : s).trim();
}

function normalizeStreet(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.,#]/g, "")
    .replace(/\bstreet\b/g, "st")
    .replace(/\bavenue\b/g, "ave")
    .replace(/\broad\b/g, "rd")
    .replace(/\bdrive\b/g, "dr")
    .replace(/\bboulevard\b/g, "blvd")
    .replace(/\bsuite\b/g, "ste")
    .replace(/\s+/g, " ")
    .trim();
}

/** "founded in 2012", "established 2012", "Founded: 2012" (bullet style). */
const FOUNDED_RE = /\b(?:founded|established)\s*:?\s*(?:in\s+)?(\d{4})\b/gi;

/** A name token: capitalized, letters/apostrophes/hyphens only (never swallows trailing sentence punctuation). */
const NAME_WORD = String.raw`[A-Z][\p{L}'-]*`;
/** "founded by Jane Doe", "started by Jane and John Doe". */
const FOUNDER_BY_RE = new RegExp(
  String.raw`\b(?:founded|co-founded|started)\s+by\s+(${NAME_WORD}(?:\s+(?:and\s+)?${NAME_WORD}){0,4})`,
  "gu",
);
/** "Jane Doe is the co-founder of". */
const FOUNDER_IS_RE = new RegExp(
  String.raw`\b(${NAME_WORD}(?:\s+${NAME_WORD}){0,3})\s+(?:is|was)\s+(?:the\s+|a\s+)?(?:co-?)?founder\s+of\b`,
  "gu",
);

const WEEKDAY_ABBR: Record<string, string> = {
  sun: "sun",
  sunday: "sun",
  sundays: "sun",
  mon: "mon",
  monday: "mon",
  mondays: "mon",
  tue: "tue",
  tues: "tue",
  tuesday: "tue",
  tuesdays: "tue",
  wed: "wed",
  weds: "wed",
  wednesday: "wed",
  wednesdays: "wed",
  thu: "thu",
  thur: "thu",
  thurs: "thu",
  thursday: "thu",
  thursdays: "thu",
  fri: "fri",
  friday: "fri",
  fridays: "fri",
  sat: "sat",
  saturday: "sat",
  saturdays: "sat",
};
const WEEKDAY_ORDER = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function normalizeDayToken(tok: string): string | null {
  return WEEKDAY_ABBR[tok.trim().toLowerCase().replace(/\.$/, "")] ?? null;
}

/** "Mon-Fri" / "Mon, Wed, Fri" / "Sat" -> the weekdays it names ('sun'..'sat'); unknown tokens are ignored. */
function parseDaySpec(spec: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!spec) return out;
  for (const part of spec.split(",")) {
    const range = part.split(/-|–|\bto\b/i).map((s) => s.trim()).filter(Boolean);
    if (range.length === 2) {
      const a = normalizeDayToken(range[0]);
      const b = normalizeDayToken(range[1]);
      if (a && b) {
        let i = WEEKDAY_ORDER.indexOf(a);
        const end = WEEKDAY_ORDER.indexOf(b);
        for (let guard = 0; guard < 7; guard++) {
          out.add(WEEKDAY_ORDER[i]);
          if (i === end) break;
          i = (i + 1) % 7;
        }
        continue;
      }
    }
    const d = normalizeDayToken(part);
    if (d) out.add(d);
  }
  return out;
}

/** "9am", "9:30pm", "09:00" (24h), "6" (bare hour; see assumePm) -> minutes since midnight, or null. */
function parseClockTime(raw: string, assumePm: boolean): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(raw.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const mins = Number(m[2] ?? "0");
  if (h > 23 || mins > 59) return null;
  const mer = m[3]?.toLowerCase();
  if (mer === "pm") {
    if (h < 12) h += 12;
  } else if (mer === "am") {
    if (h === 12) h = 0;
  } else if (assumePm && h >= 1 && h <= 11) h += 12;
  return h * 60 + mins;
}

function fmtClock(mins: number): string {
  const h24 = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const mer = h24 < 12 ? "am" : "pm";
  return m === 0 ? `${h12}${mer}` : `${h12}:${String(m).padStart(2, "0")}${mer}`;
}

interface DayHours {
  opens: number;
  closes: number;
}

/** contact.hours (structured rows) expanded into one entry per weekday it covers. A row that does not parse is skipped, not guessed. */
function hoursTruthMap(hours: readonly HoursRow[] | null | undefined): Map<string, DayHours> {
  const out = new Map<string, DayHours>();
  for (const row of hours ?? []) {
    const opens = row?.opens != null ? parseClockTime(String(row.opens), false) : null;
    const closes = row?.closes != null ? parseClockTime(String(row.closes), false) : null;
    if (opens === null || closes === null) continue;
    for (const day of parseDaySpec(row?.days)) out.set(day, { opens, closes });
  }
  return out;
}

function summarizeHours(truth: Map<string, DayHours>): string {
  return WEEKDAY_ORDER.filter((d) => truth.has(d))
    .map((d) => {
      const h = truth.get(d)!;
      return `${d} ${fmtClock(h.opens)}-${fmtClock(h.closes)}`;
    })
    .join(", ");
}

/** Whether every truth entry shares the same value for `pick`; returns it when so, else null. */
function uniformValue(truth: Map<string, DayHours>, pick: (h: DayHours) => number): number | null {
  const values = [...truth.values()].map(pick);
  if (!values.length) return null;
  return values.every((v) => v === values[0]) ? values[0] : null;
}

/**
 * Verdict for a stated range ("open 9am-5pm", optionally day-qualified)
 * against the truth map. No day named: comparable only when every known day
 * shares one set of hours (otherwise which day is meant is ambiguous). A
 * named day whose own hours are unknown is also ambiguous, never wrong.
 */
function hoursRangeConsistent(
  days: ReadonlySet<string>,
  opens: number,
  closes: number,
  truth: Map<string, DayHours>,
): boolean | null {
  if (!truth.size) return null;
  if (!days.size) {
    const uOpens = uniformValue(truth, (h) => h.opens);
    const uCloses = uniformValue(truth, (h) => h.closes);
    if (uOpens === null || uCloses === null) return null;
    return uOpens === opens && uCloses === closes;
  }
  for (const d of days) {
    const t = truth.get(d);
    if (!t) return null;
    if (t.opens !== opens || t.closes !== closes) return false;
  }
  return true;
}

/** Verdict for a single stated clock time ("closes at 6"), same day-scoping rule as above. */
function hoursTimeConsistent(
  kind: "opens" | "closes",
  days: ReadonlySet<string>,
  value: number,
  truth: Map<string, DayHours>,
): boolean | null {
  if (!truth.size) return null;
  if (!days.size) {
    const u = uniformValue(truth, (h) => h[kind]);
    return u === null ? null : u === value;
  }
  for (const d of days) {
    const t = truth.get(d);
    if (!t) return null;
    if (t[kind] !== value) return false;
  }
  return true;
}

/**
 * Verdict for "open Sundays" / "closed on Sunday": assumes contact.hours
 * lists every day the business is open (a day missing from it reads as
 * closed). Documented assumption, not a certainty the data enforces.
 */
function hoursOpenConsistent(claimOpen: boolean, days: ReadonlySet<string>, truth: Map<string, DayHours>): boolean | null {
  if (!truth.size || !days.size) return null;
  for (const d of days) {
    if (truth.has(d) !== claimOpen) return false;
  }
  return true;
}

const DAY_WORD = String.raw`(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?`;
const DAY_SPEC_SRC = String.raw`${DAY_WORD}(?:\s*(?:-|–|through|to)\s*${DAY_WORD})?`;
const TIME_SRC = String.raw`\d{1,2}(?::\d{2})?\s*(?:am|pm)?`;

/** "open Mon-Fri 9am-5pm", "hours are Saturday 10am-2pm". */
const HOURS_DAY_RANGE_RE = new RegExp(
  String.raw`\b(?:open|hours?(?:\s+are)?)\s+(?:on\s+)?(${DAY_SPEC_SRC})\b[,:]?\s*(?:from\s+|is\s+|are\s+)?(${TIME_SRC})\s*(?:-|to|–)\s*(${TIME_SRC})`,
  "gi",
);
/** "open 9am-5pm" (no day named: checked only when every known day agrees). */
const HOURS_BARE_RANGE_RE = new RegExp(String.raw`\bopen\s+(?:from\s+)?(${TIME_SRC})\s*(?:-|to|–)\s*(${TIME_SRC})\b`, "gi");
/** "closes at 6", "opens at 9am". */
const HOURS_TIME_RE = new RegExp(String.raw`\b(opens?|closes?)\s+at\s+(${TIME_SRC})\b`, "gi");
/** "open Sundays", "closed on Sunday" — never matches when a time follows (that is a range, handled above). */
const HOURS_DAY_OPEN_RE = new RegExp(String.raw`\b(open|closed)\s+(?:on\s+)?(${DAY_SPEC_SRC})\b(?!\s*(?:from\s+)?\d)`, "gi");

/**
 * Business-fact claims (phone/email/location/hours/founded/founder)
 * attributable to the entity. Only run when a name or alias was given: with
 * nothing to attribute to, no claim here is ever safe to make. Each fact is
 * checked only where contact actually states it; a fact contact never
 * states yields 'unverified' at most, and only when the text states it with
 * enough structure to be a confident claim in the first place — a vague or
 * ambiguous phrasing ("open 24/7" with no comparable hours, a region name
 * that is not the tracked city) produces no claim at all. Unknown is not
 * wrong, and a guess is not a claim.
 */
function businessFactClaims(
  text: string,
  brandName: string | undefined,
  aliases: readonly string[],
  contact: BusinessContact | undefined,
): Claim[] {
  const attributed = makeEntityAttributor(text, brandName, aliases);
  const claims: Claim[] = [];
  const add = (
    claim_type: ClaimType,
    start: number,
    end: number,
    extracted_value: string,
    status: ClaimStatus,
    ground_truth_value: string | null,
    confidence: number,
  ) => {
    claims.push({
      claim_type,
      claim_text: text.slice(start, end),
      extracted_value,
      status,
      ground_truth_value,
      confidence,
      product_id: null,
      product_name: null,
      start,
      end,
    });
  };

  // ── phone ──────────────────────────────────────────────────────────────
  // Accurate when the stated number matches the main phone OR any
  // other_phones entry (a department/location line is a real number for this
  // entity, not a wrong one). Only 'hallucinated' when it matches none AND a
  // main phone is on file — with no main phone, an unmatched number might
  // still be a department line we simply don't have, so it stays unverified.
  {
    const re = freshRe(PHONE_RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index, end = start + m[0].length;
      if (!attributed(start)) continue;
      const stated = phoneLast10(m[0]);
      if (!stated) continue;
      const truthPhone = contact?.phone?.trim() || null;
      const otherPhones = (contact?.other_phones ?? []).map((p) => (p ?? "").trim()).filter(Boolean);
      if (!truthPhone && !otherPhones.length) {
        add("phone", start, end, stated, "unverified", null, 0);
        continue;
      }
      const matchedMain = truthPhone !== null && stated === phoneLast10(truthPhone);
      const matchedOther = !matchedMain ? otherPhones.find((p) => stated === phoneLast10(p)) : undefined;
      if (matchedMain || matchedOther !== undefined) {
        add("phone", start, end, stated, "accurate", matchedMain ? truthPhone : matchedOther!, 0.95);
        continue;
      }
      if (!truthPhone) {
        add("phone", start, end, stated, "unverified", null, 0);
        continue;
      }
      add("phone", start, end, stated, "hallucinated", truthPhone, 0.9);
    }
  }

  // ── email ──────────────────────────────────────────────────────────────
  // Same main-or-other rule as phone, above.
  {
    const re = freshRe(EMAIL_RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index, end = start + m[0].length;
      if (!attributed(start)) continue;
      const stated = m[0];
      const truthEmail = contact?.email?.trim() || null;
      const otherEmails = (contact?.other_emails ?? []).map((e) => (e ?? "").trim()).filter(Boolean);
      if (!truthEmail && !otherEmails.length) {
        add("email", start, end, stated, "unverified", null, 0);
        continue;
      }
      const matchedMain = truthEmail !== null && stated.toLowerCase() === truthEmail.toLowerCase();
      const matchedOther = !matchedMain ? otherEmails.find((e) => stated.toLowerCase() === e.toLowerCase()) : undefined;
      if (matchedMain || matchedOther !== undefined) {
        add("email", start, end, stated, "accurate", matchedMain ? truthEmail : matchedOther!, 0.95);
        continue;
      }
      if (!truthEmail) {
        add("email", start, end, stated, "unverified", null, 0);
        continue;
      }
      add("email", start, end, stated, "hallucinated", truthEmail, 0.9);
    }
  }

  // ── location: city ───────────────────────────────────────────────────────
  {
    const re = freshRe(LOCATION_CITY_RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index, end = start + m[0].length;
      if (!attributed(start)) continue;
      const stated = firstClause(m[1]);
      if (!stated || stated.split(/\s+/).length > 4) continue; // not a confident place name
      // Compared against city first, then region (a true "based in <state>"
      // read against a city-only truth must not read as a mismatch).
      const truthPlaces = [contact?.city, contact?.region].map((s) => s?.trim()).filter((s): s is string => !!s);
      if (!truthPlaces.length) {
        add("location", start, end, stated, "unverified", null, 0);
        continue;
      }
      const ok = truthPlaces.some((p) => p.toLowerCase() === stated.toLowerCase());
      add("location", start, end, stated, factStatus(ok), ok ? stated : (contact?.city ?? truthPlaces[0]), ok ? 0.9 : 0.85);
    }
  }

  // ── location: street ─────────────────────────────────────────────────────
  {
    const re = freshRe(LOCATION_STREET_RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index, end = start + m[0].length;
      if (!attributed(start)) continue;
      const stated = firstClause(m[1]);
      if (!stated) continue;
      const truthStreet = contact?.street?.trim() || null;
      if (!truthStreet) {
        add("location", start, end, stated, "unverified", null, 0);
        continue;
      }
      if (normalizeStreet(stated) === normalizeStreet(truthStreet)) {
        add("location", start, end, stated, "accurate", truthStreet, 0.85);
        continue;
      }
      // Loosely compared: only a different house number is confident enough to call wrong.
      const statedNum = /^\d+/.exec(normalizeStreet(stated))?.[0];
      const truthNum = /^\d+/.exec(normalizeStreet(truthStreet))?.[0];
      if (statedNum && truthNum && statedNum !== truthNum) {
        add("location", start, end, stated, "hallucinated", truthStreet, 0.8);
      } else {
        add("location", start, end, stated, "unverified", null, 0);
      }
    }
  }

  // ── founded ────────────────────────────────────────────────────────────
  {
    const re = freshRe(FOUNDED_RE);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index, end = start + m[0].length;
      if (!attributed(start)) continue;
      const stated = m[1];
      const truthYear = contact?.founded != null ? String(contact.founded).trim() : null;
      if (!truthYear) {
        add("founded", start, end, stated, "unverified", null, 0);
        continue;
      }
      const ok = stated === truthYear;
      add("founded", start, end, stated, factStatus(ok), truthYear, ok ? 0.95 : 0.9);
    }
  }

  // ── founder ────────────────────────────────────────────────────────────
  {
    const truthFounders = (contact?.founders ?? []).map((f) => (f ?? "").trim()).filter(Boolean);
    const matchFounder = (name: string) => truthFounders.some((f) => f.toLowerCase() === name.toLowerCase());
    const seenSpans = new Set<string>();
    for (const pattern of [FOUNDER_BY_RE, FOUNDER_IS_RE]) {
      const re = freshRe(pattern);
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const start = m.index, end = start + m[0].length;
        const key = `${start}:${end}`;
        if (seenSpans.has(key) || !attributed(start)) continue;
        seenSpans.add(key);
        // Several names joined by "and" each assert their own founder fact.
        for (const name of m[1].split(/\s+and\s+/i).map((s) => s.trim()).filter(Boolean)) {
          if (!truthFounders.length) {
            add("founder", start, end, name, "unverified", null, 0);
            continue;
          }
          const ok = matchFounder(name);
          add("founder", start, end, name, factStatus(ok), ok ? name : truthFounders.join(", "), ok ? 0.9 : 0.85);
        }
      }
    }
  }

  // ── hours ──────────────────────────────────────────────────────────────
  {
    const truthHours = hoursTruthMap(contact?.hours);
    const hasStructuredHours = truthHours.size > 0;
    const hasAnyHoursGround = hasStructuredHours || !!contact?.hours_text?.trim();
    const consumed: Array<[number, number]> = [];
    const alreadyConsumed = (s: number, e: number) => consumed.some(([cs, ce]) => s < ce && cs < e);
    const truthLabel = () => (hasStructuredHours ? summarizeHours(truthHours) : contact?.hours_text ?? null);

    const emitRange = (start: number, end: number, daySpecRaw: string | undefined, openRaw: string, closeRaw: string) => {
      if (alreadyConsumed(start, end) || !attributed(start)) return;
      const days = parseDaySpec(daySpecRaw);
      const opens = parseClockTime(openRaw, false);
      const closes = parseClockTime(closeRaw, true);
      if (opens === null || closes === null) return;
      const extracted_value = `${daySpecRaw ? daySpecRaw.trim() + " " : ""}${openRaw.trim()}-${closeRaw.trim()}`;
      if (!hasAnyHoursGround) {
        add("hours", start, end, extracted_value, "unverified", null, 0);
      } else {
        const status = factStatus(hasStructuredHours ? hoursRangeConsistent(days, opens, closes, truthHours) : null);
        add(
          "hours",
          start,
          end,
          extracted_value,
          status,
          status === "unverified" ? null : truthLabel(),
          status === "accurate" ? 0.85 : status === "hallucinated" ? 0.8 : 0,
        );
      }
      consumed.push([start, end]);
    };

    {
      const re = freshRe(HOURS_DAY_RANGE_RE);
      for (let m = re.exec(text); m !== null; m = re.exec(text)) emitRange(m.index, m.index + m[0].length, m[1], m[2], m[3]);
    }
    {
      const re = freshRe(HOURS_BARE_RANGE_RE);
      for (let m = re.exec(text); m !== null; m = re.exec(text)) emitRange(m.index, m.index + m[0].length, undefined, m[1], m[2]);
    }
    {
      const re = freshRe(HOURS_TIME_RE);
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const start = m.index, end = start + m[0].length;
        if (alreadyConsumed(start, end) || !attributed(start)) continue;
        const kind: "opens" | "closes" = /^open/i.test(m[1]) ? "opens" : "closes";
        const value = parseClockTime(m[2], kind === "closes");
        if (value === null) continue;
        const extracted_value = `${kind} ${m[2].trim()}`;
        if (!hasAnyHoursGround) {
          add("hours", start, end, extracted_value, "unverified", null, 0);
          continue;
        }
        const status = factStatus(hasStructuredHours ? hoursTimeConsistent(kind, new Set(), value, truthHours) : null);
        add(
          "hours",
          start,
          end,
          extracted_value,
          status,
          status === "unverified" ? null : truthLabel(),
          status === "accurate" ? 0.85 : status === "hallucinated" ? 0.8 : 0,
        );
      }
    }
    {
      const re = freshRe(HOURS_DAY_OPEN_RE);
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        const start = m.index, end = start + m[0].length;
        if (alreadyConsumed(start, end) || !attributed(start)) continue;
        const claimOpen = /^open/i.test(m[1]);
        const days = parseDaySpec(m[2]);
        if (!days.size) continue;
        const extracted_value = `${claimOpen ? "open" : "closed"} ${m[2].trim()}`;
        if (!hasStructuredHours) {
          add("hours", start, end, extracted_value, "unverified", null, 0);
          continue;
        }
        const status = factStatus(hoursOpenConsistent(claimOpen, days, truthHours));
        add(
          "hours",
          start,
          end,
          extracted_value,
          status,
          status === "unverified" ? null : truthLabel(),
          status === "accurate" ? 0.85 : status === "hallucinated" ? 0.8 : 0,
        );
      }
    }
  }

  return claims;
}

// ---------------------------------------------------------------------------
// verifyText
// ---------------------------------------------------------------------------

/** Remove inline Markdown emphasis/code markers (**, __, `) without moving line structure. */
export function stripInlineMarkdown(text: string): string {
  if (!text) return text;
  return text
    // A line that is entirely bold ("**Acme Plumbing**" / "__Acme__:") acts as a heading.
    .replace(/^([ \t]*)(?:\*\*|__)(.+?)(?:\*\*|__):?[ \t]*$/gm, "$1## $2")
    .replace(/\*\*|__|`/g, "");
}

/**
 * stripInlineMarkdown plus a map from each stripped character to its index in
 * the original, so claims found in the stripped text can be located in the
 * caller's string. Must stay equivalent to stripInlineMarkdown.
 */
function stripWithMap(text: string): { text: string; map: number[] } {
  let chars: string[] = [];
  let map: number[] = [];
  const copy = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      chars.push(text[i]);
      map.push(i);
    }
  };
  let cursor = 0;
  for (const m of text.matchAll(/^([ \t]*)(\*\*|__)(.+?)(?:\*\*|__):?[ \t]*$/gm)) {
    const inner = m.index + m[1].length + m[2].length;
    copy(cursor, m.index + m[1].length);
    for (const c of "## ") {
      chars.push(c);
      map.push(inner);
    }
    copy(inner, inner + m[3].length);
    cursor = m.index + m[0].length;
  }
  copy(cursor, text.length);

  const joined = chars.join("");
  chars = [];
  const kept: number[] = [];
  let at = 0;
  for (const m of joined.matchAll(/\*\*|__|`/g)) {
    for (; at < m.index; at++) {
      chars.push(joined[at]);
      kept.push(map[at]);
    }
    at = m.index + m[0].length;
  }
  for (; at < joined.length; at++) {
    chars.push(joined[at]);
    kept.push(map[at]);
  }
  map = kept;
  return { text: chars.join(""), map };
}

/**
 * Check a passage against products and (given a name to attribute to)
 * business facts. Claim offsets index the text exactly as it was passed in.
 */
export function verifyText(
  text: string,
  products: readonly Product[],
  opts: VerifyOptions = {},
): VerifyResult {
  if (!text) return { claims: [], claims_checked: 0, hallucinations: 0 };
  const stripped = stripWithMap(text);
  const result = verifyStripped(stripped.text, products, opts);
  for (const c of result.claims) {
    if (c.end <= c.start) continue;
    c.start = stripped.map[c.start];
    c.end = stripped.map[c.end - 1] + 1;
    c.claim_text = text.slice(c.start, c.end);
  }
  return result;
}

function verifyStripped(
  text: string,
  products: readonly Product[],
  opts: VerifyOptions = {},
): VerifyResult {
  const empty: VerifyResult = { claims: [], claims_checked: 0, hallucinations: 0 };
  const hasEntityName = !!opts.brandName?.trim() || (opts.aliases?.some((a) => a?.trim()) ?? false);
  if (!text || (!products?.length && !hasEntityName)) return empty;

  const claims: Claim[] = [];

  // ── products: pricing, availability, specifications ─────────────────────
  if (products?.length) {
    const brandWords = new Set(
      [opts.brandName, ...(opts.aliases ?? [])]
        .flatMap((n) => (n ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [])
        .filter((w) => w.length > 3),
    );

    const assumed = opts.assumeSubject === true && products.length === 1;
    let attribute: ((pos: number) => Attribution | null) | null = null;
    if (assumed) {
      // Copy generated FOR a product is about it throughout: no window.
      attribute = () => ({ idx: 0, mode: "sure" });
    } else {
      const tokens = tokenize(text);
      const productMentions: Mention[] = [];
      products.forEach((product, idx) => {
        const modelled = modelMentions(text, tokens, product, idx);
        if (modelled) productMentions.push(...modelled);
        else {
          for (const span of mentionPositions(text, product, brandWords)) {
            productMentions.push({ ...span, product: idx, identity: `p${idx}`, alternatives: false });
          }
        }
      });
      if (productMentions.length) {
        const overlaps = (m: Mention) => productMentions.some((p) => m.start < p.end && p.start < m.end);
        const mentions = [...productMentions, ...genericModelMentions(text, tokens).filter((m) => !overlaps(m))]
          .sort((x, y) => x.start - y.start || y.end - x.end);
        attribute = makeAttributor(text, mentions, brandWords);
      }
    }

    if (attribute) {
      const base = (product: Product) => ({
        product_id: typeof product.id === "number" ? product.id : toNumber(product.id),
        product_name: product.product_name ?? null,
      });

      // ── price ──────────────────────────────────────────────────────────────
      for (const e of priceExpressions(text)) {
        const owner = attribute(e.start);
        if (owner === null) continue;
        const product = products[owner.idx];
        // Kinds like 'feature', 'work', 'role', 'award' and 'page' have no
        // meaningful price: no pricing claim at all, not even 'unverified'.
        if (!PRICEABLE_KINDS.has(kindOf(product))) continue;
        const real = toNumber(product.price);
        const span = { claim_text: text.slice(e.start, e.end), start: e.start, end: e.end };
        const extracted_value = priceValue(e);
        // No stated price means no standing to judge; a missing price read as 0
        // would make every quoted figure a hallucination.
        const status = real === null || real <= 0 ? "unverified" : judge(priceConsistent(e, real), owner.mode);
        if (status === "unverified") {
          claims.push({
            claim_type: "pricing",
            extracted_value,
            status,
            ground_truth_value: null,
            confidence: 0,
            ...span,
            ...base(product),
          });
          continue;
        }
        const precise = e.kind === "exact" && !e.approx;
        const accurate = status === "accurate";
        claims.push({
          claim_type: "pricing",
          extracted_value,
          status,
          ground_truth_value: formatPrice(real as number),
          confidence: accurate ? (owner.mode === "sure" ? (precise ? 0.98 : 0.9) : 0.8) : precise ? 0.95 : 0.85,
          ...span,
          ...base(product),
        });
      }

      // ── "free" as a price claim ───────────────────────────────────────────
      // A plan's own price row has no separate billing-period column, so a
      // stated numeric price ("$12/month") is read as-is above; "free"/"free
      // tier" is a claim that the price is $0, checked the same way.
      for (const span of phraseMatches(text, FREE_PRICE_PHRASES)) {
        const before = text.slice(Math.max(0, span.start - 24), span.start);
        if (NEGATION_BEFORE.test(before)) continue; // "isn't free" is a cost claim, not this one
        const owner = attribute(span.start);
        if (owner === null) continue;
        const product = products[owner.idx];
        if (!PRICEABLE_KINDS.has(kindOf(product))) continue;
        const real = toNumber(product.price);
        const claimSpan = { claim_text: text.slice(span.start, span.end), start: span.start, end: span.end };
        if (real === null || real < 0) {
          claims.push({
            claim_type: "pricing",
            extracted_value: "free",
            status: "unverified",
            ground_truth_value: null,
            confidence: 0,
            ...claimSpan,
            ...base(product),
          });
          continue;
        }
        const consistent = real === 0;
        const status = judge(consistent, owner.mode);
        claims.push({
          claim_type: "pricing",
          extracted_value: "free",
          status,
          ground_truth_value: status === "unverified" ? null : formatPrice(0),
          confidence: status === "unverified" ? 0 : status === "accurate" ? 0.95 : 0.9,
          ...claimSpan,
          ...base(product),
        });
      }

      // ── availability ───────────────────────────────────────────────────────
      // One verdict per product and polarity, bound to the nearest preceding
      // mention: one "in stock" in a paragraph about three products is one claim.
      const seen = new Set<string>();
      // "The Out of Stock Snowboard" is a name, not an availability claim.
      const names = nameSpans(text, products);
      const outsideNames = (m: { start: number; end: number }) => !names.some((n) => m.start < n.end && n.start < m.end);
      const positive = phraseMatches(text, IN_STOCK_PHRASES).filter(outsideNames);
      const negative = phraseMatches(text, OUT_OF_STOCK_PHRASES).filter(outsideNames);
      const availability = [
        ...positive
          .filter((p) => !negative.some((n) => p.start < n.end && n.start < p.end))
          .map((p) => {
            // "isn't in stock" asserts the opposite; the span then covers the
            // negation so the claim reads as said (and is not auto-corrected).
            const before = text.slice(Math.max(0, p.start - 24), p.start);
            const neg = NEGATION_BEFORE.exec(before);
            if (!neg) return { ...p, says: "in_stock" as const };
            const auxStart = /\w*$/.exec(before.slice(0, neg.index))?.[0].length ?? 0;
            return { start: p.start - before.length + neg.index - auxStart, end: p.end, says: "out_of_stock" as const };
          }),
        ...negative.map((n) => ({ ...n, says: "out_of_stock" as const })),
      ].sort((a, b) => a.start - b.start);

      for (const a of availability) {
        const owner = attribute(a.start);
        if (owner === null) continue;
        const product = products[owner.idx];
        // Only a product or a ticket is meaningfully "in stock" / "sold out".
        if (!STOCKABLE_KINDS.has(kindOf(product))) continue;
        const key = `${owner.idx}:${a.says}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const truth = stockOf(product);
        const span = { claim_text: text.slice(a.start, a.end), start: a.start, end: a.end };
        if (truth === null) {
          claims.push({
            claim_type: "availability",
            extracted_value: a.says,
            status: "unverified",
            ground_truth_value: null,
            confidence: 0,
            ...span,
            ...base(product),
          });
          continue;
        }
        // A pre-order item is not "in stock"; nor is it "sold out".
        const status = judge(truth === a.says, owner.mode);
        claims.push({
          claim_type: "availability",
          extracted_value: a.says,
          status,
          ground_truth_value: status === "unverified" ? null : truth,
          confidence: status === "unverified" ? 0 : status === "accurate" ? 0.95 : truth === "preorder" ? 0.8 : 0.9,
          ...span,
          ...base(product),
        });
      }

      // ── specifications ─────────────────────────────────────────────────────
      const truthCache = new Map<number, Map<string, number[]>>();
      for (const [unit, pattern] of SPEC_UNITS) {
        const re = new RegExp(pattern, "gi");
        for (let m = re.exec(text); m !== null; m = re.exec(text)) {
          const owner = attribute(m.index);
          if (owner === null) continue;
          const product = products[owner.idx];
          let truthSpecs = truthCache.get(owner.idx);
          if (!truthSpecs) {
            truthSpecs = specValues(groundTruthText(product));
            truthCache.set(owner.idx, truthSpecs);
          }
          const truthValues = truthSpecs.get(unit);
          // The merchant never stated this measurement. Unknown is not wrong.
          if (!truthValues?.length) continue;
          const value = Number(m[1]);
          const status = judge(truthValues.some((t) => Math.abs(value - t) < 1e-9), owner.mode);
          claims.push({
            claim_type: "specification",
            claim_text: m[0],
            extracted_value: `${fmtNum(value)}${unit}`,
            status,
            ground_truth_value: status === "unverified" ? null : truthValues.map((t) => `${fmtNum(t)}${unit}`).join(", "),
            confidence: status === "unverified" ? 0 : status === "accurate" ? 0.92 : 0.88,
            start: m.index,
            end: m.index + m[0].length,
            ...base(product),
          });
        }
      }
    }
  }

  // ── business facts: phone, email, location, hours, founded, founder ──────
  if (hasEntityName) {
    claims.push(...businessFactClaims(text, opts.brandName, opts.aliases ?? [], opts.contact));
  }

  claims.sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    claims,
    claims_checked: claims.filter((c) => c.status !== "unverified").length,
    hallucinations: claims.filter((c) => c.status === "hallucinated").length,
  };
}

// ---------------------------------------------------------------------------
// correctText
// ---------------------------------------------------------------------------

function specReplacement(claim: Claim): string | null {
  const first = (claim.ground_truth_value ?? "").split(",")[0].trim();
  const truth = /^(\d+(?:\.\d+)?)/.exec(first);
  const span = /^(\d+(?:\.\d+)?)(\s*-?)(.*)$/s.exec(claim.claim_text);
  if (!truth || !span) return null;
  const unitText = span[3];
  // Keep the separator for spelled-out units ("24 volts" -> "18 volts");
  // write abbreviations compactly ("24 V" -> "18V").
  const sep = /^[a-z]{4,}/i.test(unitText) ? span[2] : span[2].includes("-") ? "-" : "";
  return `${truth[1]}${sep}${unitText}`;
}

function replacementFor(claim: Claim): string | null {
  switch (claim.claim_type) {
    case "pricing":
      return claim.ground_truth_value || null;
    case "specification":
      return specReplacement(claim);
    case "availability":
      if (claim.extracted_value === "out_of_stock") {
        // Only a bare "sold out"-style phrase can be swapped exactly; a
        // negated span ("isn't in stock") is left flagged for a human.
        return OUT_OF_STOCK_PHRASES.includes(claim.claim_text.toLowerCase()) ? "in stock" : null;
      }
      if (claim.ground_truth_value === "preorder") return "available for pre-order";
      return "currently unavailable";
    default:
      return null;
  }
}

/**
 * Replace each hallucinated claim's exact span (start/end) with its ground
 * truth (prices formatted "$1,299.00"). Non-hallucinated claims are ignored.
 * Only substitutes what it can do exactly: a claim whose span no longer
 * matches the text, or overlaps one already corrected, is left alone.
 */
export function correctText(text: string, claims: readonly Claim[]): string {
  const original = text ?? "";
  const edits = claims
    .filter((c) => c.status === "hallucinated" && c.ground_truth_value)
    .filter((c) =>
      Number.isInteger(c.start) && Number.isInteger(c.end) && c.start >= 0 && c.end <= original.length &&
      c.start < c.end && original.slice(c.start, c.end) === c.claim_text
    )
    .map((c) => ({ start: c.start, end: c.end, with: replacementFor(c) }))
    .filter((e): e is { start: number; end: number; with: string } => !!e.with)
    .sort((a, b) => a.start - b.start || b.end - a.end);

  let out = "";
  let cursor = 0;
  for (const e of edits) {
    if (e.start < cursor) continue; // overlaps a previous edit
    out += original.slice(cursor, e.start) + e.with;
    cursor = e.end;
  }
  out += original.slice(cursor);
  return out.trim() ? out : original;
}
