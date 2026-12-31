import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "./assert.js";
import { type BusinessContact, type Claim, correctText, type Product, stockOf, verifyText } from "../src/claims.js";

let nextId = 1;
function product(over: Partial<Product> & Record<string, unknown> = {}): Product {
  return {
    id: nextId++,
    product_name: "Cordless Drill Kit",
    price: 100.0,
    description: "18V cordless drill with two batteries. Ships in 3 days.",
    stock_status: "in_stock",
    availability: "",
    features: {},
    ...over,
  } as Product;
}

function statuses(claims: Claim[], type?: Claim["claim_type"]): string[] {
  return claims.filter((c) => !type || c.claim_type === type).map((c) => c.status);
}

const verify = (...args: Parameters<typeof verifyText>) => verifyText(...args).claims;
const bad = (claims: Claim[]) => claims.filter((c) => c.status === "hallucinated" || c.status === "outdated");

// ── price ────────────────────────────────────────────────────────────────────

test("correct price is verified", () => {
  const claims = verify("The Cordless Drill Kit costs $100.", [product()]);
  assert(statuses(claims, "pricing").includes("accurate"));
});

test("slightly wrong price is caught", () => {
  const claims = verify("The Cordless Drill Kit is $129.", [product()]);
  assert(statuses(claims, "pricing").includes("hallucinated"));
});

test("wildly wrong price is caught (no upper band)", () => {
  const claims = verify("The Cordless Drill Kit is only $2,000.", [product()]);
  assert(statuses(claims, "pricing").includes("hallucinated"));
});

test("absurdly low price is caught", () => {
  const claims = verify("Get the Cordless Drill Kit for $3.", [product()]);
  assert(statuses(claims, "pricing").includes("hallucinated"));
});

test("prices are not cross-matched between products", () => {
  const products = [
    product({ product_name: "Cordless Drill Kit", price: 100 }),
    product({ product_name: "Impact Driver Set", price: 250 }),
  ];
  const claims = verify("The Cordless Drill Kit is $100 and the Impact Driver Set is $250.", products);
  assertEquals(statuses(claims, "pricing"), ["accurate", "accurate"]);
});

test("unmentioned product is not checked", () => {
  assertEquals(verify("Our lawnmowers start at $499.", [product()]), []);
});

test("price within a cent is not flagged", () => {
  const claims = verify("The Cordless Drill Kit is $100.", [product({ price: 99.995 })]);
  assert(!statuses(claims, "pricing").includes("hallucinated"));
});

// ── availability ─────────────────────────────────────────────────────────────

test("claiming an out-of-stock product is available is caught", () => {
  const claims = verify("The Cordless Drill Kit is in stock and ships today.", [
    product({ stock_status: "unavailable" }),
  ]);
  assert(statuses(claims, "availability").includes("hallucinated"));
});

test("in-stock product described as available is fine", () => {
  const claims = verify("The Cordless Drill Kit is in stock.", [product()]);
  assert(!statuses(claims, "availability").includes("hallucinated"));
});

// ── specifications drawn from the product's own text ─────────────────────────

test("wrong spec value is caught from the description", () => {
  const claims = verify("It's a 24V cordless drill.", [product()]);
  assert(statuses(claims, "specification").includes("hallucinated"));
});

test("matching spec value is verified", () => {
  const claims = verify("It's an 18V cordless drill.", [product()]);
  assert(statuses(claims, "specification").includes("accurate"));
});

test("spec units absent from ground truth are not invented", () => {
  const claims = verify("The Cordless Drill Kit weighs 5 lbs.", [product()]);
  assertEquals(statuses(claims, "specification"), []);
});

// ── general safety properties ────────────────────────────────────────────────

test("empty text produces no claims", () => {
  assertEquals(verifyText("", [product()]), { claims: [], claims_checked: 0, hallucinations: 0 });
});

test("no products produces no claims", () => {
  assertEquals(verify("Everything is $5.", []), []);
});

test("every claim carries ground truth and a product", () => {
  const p = product();
  const claims = verify("The Cordless Drill Kit is $129.", [p]);
  assert(claims.length > 0);
  for (const c of claims) {
    assert(c.ground_truth_value);
    assertEquals(c.product_name, "Cordless Drill Kit");
    assertEquals(c.product_id, p.id);
    assert(c.confidence > 0 && c.confidence <= 1);
    assert(["accurate", "hallucinated", "outdated"].includes(c.status));
  }
});

test("missing price is not treated as zero", () => {
  const r = verifyText("The Cordless Drill Kit is $129.", [product({ price: null })]);
  assert(!statuses(r.claims, "pricing").includes("hallucinated"));
  assert(!statuses(r.claims, "pricing").includes("accurate"));
  assertEquals(statuses(r.claims, "pricing"), ["unverified"]);
  assertEquals(r.claims_checked, 0);
  assertEquals(r.claims[0].ground_truth_value, null);
});

test("product name words scattered out of order are not a mention", () => {
  const products = [
    product({ product_name: "The Archived Snowboard", stock_status: "unavailable" }),
    product({ product_name: "The Out of Stock Snowboard", stock_status: "in_stock" }),
  ];
  const claims = verify("The Archived Snowboard is in stock and ships today.", products);
  assertEquals(new Set(claims.map((c) => c.product_name)), new Set(["The Archived Snowboard"]));
  assertEquals(statuses(claims, "availability"), ["hallucinated"]);
});

test("two genuinely mentioned products each get their own verdict", () => {
  const products = [
    product({ product_name: "Cordless Drill Kit", stock_status: "unavailable" }),
    product({ product_name: "Impact Driver Set", stock_status: "in_stock" }),
  ];
  const claims = verify(
    "The Cordless Drill Kit is in stock. The Impact Driver Set is in stock too.",
    products,
  );
  const byProduct = Object.fromEntries(
    claims.filter((c) => c.claim_type === "availability").map((c) => [c.product_name, c.status]),
  );
  assertEquals(byProduct["Cordless Drill Kit"], "hallucinated");
  assertEquals(byProduct["Impact Driver Set"], "accurate");
});

test("assumeSubject checks text that never names the product", () => {
  const claims = verify("This 24V drill is powerful.", [product()], { assumeSubject: true });
  assert(statuses(claims, "specification").includes("hallucinated"));
});

test("assumeSubject is off by default", () => {
  assertEquals(verify("This 24V drill is powerful.", [product()]), []);
});

test("assumeSubject is ignored when several products are supplied", () => {
  const products = [product(), product({ product_name: "Impact Driver Set" })];
  assertEquals(verify("This 24V tool.", products, { assumeSubject: true }), []);
});

// ── correction ───────────────────────────────────────────────────────────────

test("corrected price keeps the cents", () => {
  const text = "The Cordless Drill Kit is $999.";
  const out = correctText(text, bad(verify(text, [product({ price: 1234.56 })])));
  assertStringIncludes(out, "$1,234.56");
  assert(!out.includes("$999"));
});

test("corrected spec matches ground truth regardless of casing", () => {
  const text = "It's a 24 V cordless drill.";
  const out = correctText(text, bad(verify(text, [product()])));
  assertStringIncludes(out.toLowerCase(), "18v");
  assert(!out.includes("24"));
});

test("availability correction does not claim stock that is gone", () => {
  const text = "The Cordless Drill Kit is in stock.";
  const out = correctText(text, bad(verify(text, [product({ stock_status: "unavailable" })])));
  assert(!out.toLowerCase().includes("in stock"));
  assertStringIncludes(out.toLowerCase(), "unavailable");
});

test("nothing to correct leaves the text untouched", () => {
  const text = "The Cordless Drill Kit is $100.";
  assertEquals(correctText(text, []), text);
});

test("correction never returns empty for non-empty input", () => {
  const text = "The Cordless Drill Kit is $999 and 24V.";
  const claims = bad(verify(text, [product()]));
  assertEquals(claims.length, 2);
  const out = correctText(text, claims);
  assert(out.trim());
  assertEquals(out, "The Cordless Drill Kit is $100.00 and 18V.");
});

// ── TS-port regressions ──────────────────────────────────────────────────────

test("'$1,299' reads as 1299 (commas stripped)", () => {
  const p = product({ product_name: "Widget Pro", price: 1299 });
  const r = verifyText("The Widget Pro costs $1,299", [p]);
  assertEquals(r.claims.length, 1);
  assertEquals(r.claims[0].status, "accurate");
  assertEquals(r.claims[0].extracted_value, "1299");
  assertEquals(r.claims[0].claim_text, "$1,299");
  assertEquals(r.claims[0].ground_truth_value, "$1,299.00");
});

test("Sentinel acceptance: wrong price is hallucinated and block corrects to $1,299.00", () => {
  const p = product({ product_name: "Widget Pro", price: "1299.00" });
  const text = "The Widget Pro costs $999";
  const r = verifyText(text, [p]);
  assertEquals(r.claims[0].status, "hallucinated");
  assertEquals(r.hallucinations, 1);
  assertEquals(r.claims_checked, 1);
  assertEquals(correctText(text, r.claims), "The Widget Pro costs $1,299.00");
});

test("'500 in-lbs' is not read as a length", () => {
  const p = product({ product_name: "Impact Driver Set", description: "A 7 in driver, 1/4 in hex chuck. 18V." });
  const claims = verify("The Impact Driver Set delivers 500 in-lbs of torque.", [p]);
  assertEquals(claims.filter((c) => c.extracted_value.endsWith("in")), []);
});

test("'5 in stock' is not a length but '7-in' and '7\"' are", () => {
  const p = product({ product_name: "Impact Driver Set", description: "Compact 7in body." });
  assertEquals(
    verify("The Impact Driver Set has 5 in stock.", [p]).filter((c) => c.claim_type === "specification"),
    [],
  );
  assertEquals(statuses(verify('The Impact Driver Set is 9" long.', [p]), "specification"), ["hallucinated"]);
  assertEquals(statuses(verify("The Impact Driver Set is a 7-in tool.", [p]), "specification"), ["accurate"]);
});

test("text without the brand name but with a product name is still checked", () => {
  const p = product({ product_name: "Acme Widget Pro", price: 50 });
  const r = verifyText("The Widget Pro sells for $80 at most stores.", [p], { brandName: "Acme" });
  assertEquals(statuses(r.claims, "pricing"), ["hallucinated"]);
  assertEquals(r.claims[0].product_name, "Acme Widget Pro");
});

test("brand words alone do not identify a product", () => {
  const products = [
    product({ product_name: "Acme Rocket Skates", price: 50 }),
    product({ product_name: "Acme Giant Magnet", price: 20 }),
  ];
  const r = verifyText("Acme products start around $5.", products, { brandName: "Acme" });
  assertEquals(r.claims, []);
});

test("availability is derived from the free-text column when stock_status is null", () => {
  const out = product({ stock_status: null, availability: "Sold out - back in spring" });
  assertEquals(stockOf(out), "out_of_stock");
  assertEquals(statuses(verify("The Cordless Drill Kit is in stock.", [out]), "availability"), ["hallucinated"]);

  const inStock = product({ stock_status: null, availability: "Available online and in store" });
  assertEquals(stockOf(inStock), "in_stock");
  assertEquals(statuses(verify("The Cordless Drill Kit is in stock.", [inStock]), "availability"), ["accurate"]);
});

test("unknown availability is unverified, never hallucinated", () => {
  const p = product({ stock_status: null, availability: "Call for details" });
  const r = verifyText("The Cordless Drill Kit is in stock.", [p]);
  assertEquals(statuses(r.claims, "availability"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

test("a $0.00 product is never marked hallucinated", () => {
  for (const price of [0, "0.00", -5, "", null]) {
    const r = verifyText("The Cordless Drill Kit is $49.99.", [product({ price })]);
    assertEquals(r.hallucinations, 0, `price=${JSON.stringify(price)}`);
    assertEquals(statuses(r.claims, "pricing"), ["unverified"]);
  }
});

test("negated availability is not read as an in-stock claim", () => {
  const p = product({ stock_status: "out_of_stock" });
  const r = verifyText("The Cordless Drill Kit isn't in stock right now.", [p]);
  assertEquals(r.hallucinations, 0);
  assertEquals(statuses(r.claims, "availability"), ["accurate"]);
  assertEquals(r.claims[0].claim_text, "isn't in stock");
  assertEquals(r.claims[0].extracted_value, "out_of_stock");

  const wrong = verifyText("The Cordless Drill Kit is not currently in stock.", [product()]);
  assertEquals(statuses(wrong.claims, "availability"), ["hallucinated"]);
  // A negated span cannot be swapped exactly; it stays flagged instead.
  assertEquals(
    correctText("The Cordless Drill Kit is not currently in stock.", wrong.claims),
    "The Cordless Drill Kit is not currently in stock.",
  );
});

test("claiming an in-stock product is sold out is caught and corrected", () => {
  const text = "Sadly the Cordless Drill Kit is sold out.";
  const r = verifyText(text, [product()]);
  assertEquals(statuses(r.claims, "availability"), ["hallucinated"]);
  assertEquals(correctText(text, r.claims), "Sadly the Cordless Drill Kit is in stock.");
});

test("an availability phrase inside a product name is not a claim", () => {
  const p = product({ product_name: "The Out of Stock Snowboard", stock_status: "in_stock", price: 10 });
  const r = verifyText("The Out of Stock Snowboard costs $10.", [p]);
  assertEquals(statuses(r.claims, "availability"), []);
  assertEquals(statuses(r.claims, "pricing"), ["accurate"]);
});

test("specs are attributed to the nearest product, not every mentioned product", () => {
  const products = [
    product({ product_name: "Cordless Drill Kit", description: "18V drill." }),
    product({ product_name: "Impact Driver Set", description: "20V driver." }),
  ];
  const r = verifyText("The Cordless Drill Kit runs on 18V; the Impact Driver Set on 20V.", products);
  assertEquals(statuses(r.claims, "specification"), ["accurate", "accurate"]);
});

test("a price far from any mention is not attributed", () => {
  const filler = " Lorem ipsum dolor sit amet.".repeat(8);
  const r = verifyText(`The Cordless Drill Kit is great.${filler} Competitors charge $400.`, [product()]);
  assertEquals(r.claims, []);
});

test("claim offsets index the original string (non-ASCII safe)", () => {
  const text = "İİ The Cordless Drill Kit — only $129!";
  const r = verifyText(text, [product()]);
  const c = r.claims[0];
  assertEquals(text.slice(c.start, c.end), c.claim_text);
  assertEquals(correctText(text, r.claims), "İİ The Cordless Drill Kit — only $100.00!");
});

test("correctText ignores claims whose span no longer matches", () => {
  const text = "The Cordless Drill Kit is $999.";
  const [c] = verify(text, [product()]);
  assertEquals(correctText("Different text entirely.", [c]), "Different text entirely.");
  assertEquals(correctText(text, [{ ...c, status: "accurate" }]), text);
});

test("counts: claims_checked excludes unverified, hallucinations counts hallucinated", () => {
  const p = product({ stock_status: null, availability: null });
  const r = verifyText("The Cordless Drill Kit is $129, 24V, and in stock.", [p]);
  assertEquals(statuses(r.claims), ["hallucinated", "hallucinated", "unverified"]);
  assertEquals(r.claims_checked, 2);
  assertEquals(r.hallucinations, 2);
});

// ── attribution & price ranges (production false positives, Dell scan) ──────

const dell = () => [
  product({ product_name: "Dell XPS 15", price: 1299.99, description: "", stock_status: null }),
  product({ product_name: "Dell Inspiron 16", price: 749.99, description: "", stock_status: null }),
];

const DELL_ANSWER = `# Best Dell Laptops for College Students
## Best Overall Value
**Dell Inspiron 14/15 (5000 series)**
- Price: ~$500-750
## Best Budget Option
**Dell Inspiron 15 3000 series**
- Price: ~$350-500
## Best Premium/Ultraportable
**Dell XPS 13**
- Price: ~$900-1,300
## Best for STEM/Engineering Students
**Dell XPS 15 or Inspiron 16 Plus**
- Price: ~$1,000-1,800
## Best for Creative/Design Students
**Dell XPS 15/17**
- Price: ~$1,300-2,000+`;

test("Dell scan: no false hallucinations from sibling models, ranges, or shared headings", () => {
  const r = verifyText(DELL_ANSWER, dell(), { brandName: "Dell" });
  assertEquals(r.hallucinations, 0);
  const pricing = r.claims.filter((c) => c.claim_type === "pricing");
  // Inspiron 14/15, Inspiron 15 3000 and XPS 13 are not our products: no claim at all.
  assertEquals(
    pricing.map((c) => [c.claim_text, c.product_name, c.status]),
    [
      ["$1,000-1,800", "Dell XPS 15", "unverified"], // heading also names Inspiron 16 Plus
      ["$1,300-2,000+", "Dell XPS 15", "accurate"], // 1299.99 within ~$1,300 (hedged) - open top
    ],
  );
  assertEquals(pricing[0].extracted_value, "1000-1800");
  assertEquals(pricing[1].extracted_value, "1300+");
  // Same answer without the brand hint.
  assertEquals(verifyText(DELL_ANSWER, dell()).hallucinations, 0);
});

test("model numbers and variant words must agree exactly", () => {
  for (const text of [
    "The Dell XPS 13 costs $499.",
    "The Dell Inspiron 15 costs $1,899.",
    "The Dell Inspiron 14/15 costs $1,899.",
    "The Dell Inspiron 16 Plus costs $1,899.",
    "The Dell XPS 15 Pro costs $499.",
    "The Dell XPS 15 9530 costs $499.",
  ]) {
    const r = verifyText(text, dell(), { brandName: "Dell" });
    assertEquals(r.hallucinations, 0, text);
    assertEquals(r.claims, [], text);
  }
});

test("real hallucinations about a named model are still caught", () => {
  const a = verifyText("The Dell XPS 15 costs $499.", dell(), { brandName: "Dell" });
  assertEquals(a.claims.map((c) => [c.product_name, c.status]), [["Dell XPS 15", "hallucinated"]]);
  const b = verifyText("The Dell Inspiron 16 is priced at $1,899", dell(), { brandName: "Dell" });
  assertEquals(b.claims.map((c) => [c.product_name, c.status]), [["Dell Inspiron 16", "hallucinated"]]);
  assertEquals(correctText("The Dell Inspiron 16 is priced at $1,899", b.claims), "The Dell Inspiron 16 is priced at $749.99");
  // A range that clearly misses, under a heading naming exactly one model.
  const c = verifyText("## Dell XPS 15\n- Price: $400-500", dell(), { brandName: "Dell" });
  assertEquals(c.claims.map((x) => [x.claim_text, x.status]), [["$400-500", "hallucinated"]]);
  // Even hedged, 60 % off is wrong.
  assertEquals(statuses(verify("The XPS 15 is about $500.", dell()), "pricing"), ["hallucinated"]);
});

test("price ranges are one claim: accurate when the price lies inside", () => {
  const cases: Array<[string, string]> = [
    ["The Dell Inspiron 16 costs $700-800.", "accurate"],
    ["The Dell Inspiron 16 costs between $700 and $800.", "accurate"],
    ["The Dell Inspiron 16 costs $700 to $800.", "accurate"],
    ["The Dell Inspiron 16 costs ~$500-720.", "accurate"], // 749.99 within 15 % of the hedged top
    ["The Dell Inspiron 16 costs $600+.", "accurate"],
    ["The Dell Inspiron 16 costs $900-1,200.", "hallucinated"],
    ["The Dell Inspiron 16 costs between $1,000 and $1,500.", "hallucinated"],
  ];
  for (const [text, want] of cases) {
    const claims = verify(text, dell()).filter((c) => c.claim_type === "pricing");
    assertEquals(claims.map((c) => c.status), [want], text);
  }
  const between = verify("The Dell Inspiron 16 costs between $1,000 and $1,500.", dell())[0];
  assertEquals(between.claim_text, "between $1,000 and $1,500");
  assertEquals(
    correctText("The Dell Inspiron 16 costs between $1,000 and $1,500.", [between]),
    "The Dell Inspiron 16 costs $749.99.",
  );
});

test("hedges widen tolerance; 'starting at' is an entry price", () => {
  const s = (text: string) => statuses(verify(text, dell()), "pricing");
  assertEquals(s("The Dell XPS 15 costs around $1,200."), ["accurate"]);
  assertEquals(s("The Dell XPS 15 costs $1,200."), ["hallucinated"]);
  assertEquals(s("The Dell XPS 15 starts at $1,199."), ["accurate"]);
  assertEquals(s("The Dell XPS 15 starts at $1,799."), ["hallucinated"]); // cannot start above its price
  assertEquals(s("The Dell XPS 15 starts at $799."), ["unverified"]); // a cheaper config may exist
  assertEquals(s("The Dell Inspiron 16 is under $800."), ["accurate"]);
  assertEquals(s("The Dell XPS 15 is under $800."), ["hallucinated"]);
});

test("a price is attributed only within its sentence, block, or single-model heading", () => {
  // Two models in the block, price in its own line: ambiguous.
  const r = verifyText("**Dell XPS 15 vs XPS 13**\n- Price: $499", dell());
  assertEquals(r.hallucinations, 0);
  // Heading names one of our models: attributed.
  assertEquals(statuses(verify("## Dell XPS 15\nGreat screen.\n\n- Price: $1,299.99", dell()), "pricing"), ["accurate"]);
  // Heading with no model: nothing to attribute to.
  assertEquals(verify("## Best value\n- Price: $499", dell()), []);
  // A different section's product does not leak into the next section.
  assertEquals(verify("## Dell XPS 15\n- Great\n## Budget pick\n- Price: $499", dell()), []);
  // Slash alternatives: a mismatch is unverified, not hallucinated.
  assertEquals(statuses(verify("The Dell XPS 15/17 costs $499.", dell()), "pricing"), ["unverified"]);
  // "X or Y" in one sentence: unverified even when a value fits.
  assertEquals(statuses(verify("The XPS 15 or XPS 17 costs $1,299.99.", dell()), "pricing"), ["unverified"]);
});

test("scaled amounts ('$1.3k') are skipped, not misread", () => {
  assertEquals(verify("The Dell XPS 15 costs $1.3k.", dell()), []);
});

// ── entity types: kind gates pricing/availability, aliases, plans/free ──────

test("app entity: a plan's price is checked regardless of 'per month' wording", () => {
  const pro = product({ product_name: "Pro", price: 12, kind: "plan" });
  assertEquals(statuses(verify("Pro costs $12 per month.", [pro]), "pricing"), ["accurate"]);
  assertEquals(statuses(verify("Pro costs $20 per month.", [pro]), "pricing"), ["hallucinated"]);
  assertEquals(statuses(verify("Pro costs $12/month.", [pro]), "pricing"), ["accurate"]);
});

test("app entity: a free-tier claim matches a $0 plan and misses a paid one", () => {
  const starter = product({ product_name: "Starter", price: 0, kind: "plan" });
  assertEquals(statuses(verify("The Starter plan has a free tier available.", [starter]), "pricing"), ["accurate"]);
  const pro = product({ product_name: "Pro", price: 12, kind: "plan" });
  assertEquals(statuses(verify("The Pro plan is free.", [pro]), "pricing"), ["hallucinated"]);
});

test("person entity: kinds without a meaningful price produce no pricing or availability claims", () => {
  const role = product({ product_name: "Keynote Speaker", price: 5000, kind: "role", stock_status: "in_stock" });
  assertEquals(verify("Keynote Speaker charges $5,000 and is in stock.", [role]), []);
  const award = product({ product_name: "Innovator Award", price: null, kind: "award" });
  assertEquals(verify("The Innovator Award costs $0.", [award]), []);
});

test("availability claims are produced only for 'product' and 'ticket' kinds", () => {
  const plan = product({ product_name: "Pro", kind: "plan", stock_status: "out_of_stock" });
  assertEquals(verify("Pro is in stock.", [plan]), []);
  const ticket = product({ product_name: "VIP Pass", price: 50, kind: "ticket", stock_status: "out_of_stock" });
  assertEquals(statuses(verify("The VIP Pass is in stock.", [ticket]), "availability"), ["hallucinated"]);
});

test("kind defaults to 'product' when absent, unchanged from before", () => {
  const p = product({ product_name: "Cordless Drill Kit" });
  delete p.kind;
  const claims = verify("The Cordless Drill Kit is $129 and in stock.", [p]);
  assertEquals(statuses(claims, "pricing"), ["hallucinated"]);
  assertEquals(statuses(claims, "availability"), ["accurate"]);
});

test("aliases behave like the brand name when identifying distinctive product words", () => {
  const p = product({ product_name: "AcmeCo Widget", price: 80 });
  // Without the alias, "acmeco" reads as part of the product's own
  // distinctive name, so a mention needs both "acmeco" and "widget" in the
  // text. With the alias known, it is stripped like the brand name and
  // "Widget" alone is enough to attribute.
  const withAlias = verifyText("The Widget costs $80.", [p], { brandName: "Acme", aliases: ["AcmeCo"] });
  assertEquals(statuses(withAlias.claims, "pricing"), ["accurate"]);
  assertEquals(verifyText("The Widget costs $80.", [p], { brandName: "Acme" }).claims, []);
});

// ── business facts: phone, email, location, hours, founded, founder ─────────

const CONTACT_FULL: BusinessContact = {
  phone: "+1 (901) 555-0199",
  email: "hello@acmeplumbing.com",
  street: "123 Beale St",
  city: "Memphis",
  region: "Tennessee",
  founded: "2012",
  founders: ["Jane Doe", "John Roe"],
  hours: [
    { days: "Mon-Fri", opens: "09:00", closes: "17:00" },
    { days: "Sat", opens: "10:00", closes: "14:00" },
  ],
};

const biz = (contact: BusinessContact = CONTACT_FULL, aliases: readonly string[] = []) => ({
  brandName: "Acme Plumbing",
  aliases,
  contact,
});

test("no entity name means no business-fact claims at all, even with contact set", () => {
  assertEquals(verifyText("Call Acme Plumbing at 901-555-0199.", [], { contact: CONTACT_FULL }).claims, []);
});

test("business facts are checked without any products (pure service business)", () => {
  const r = verifyText("Acme Plumbing's number is 901-555-0199.", [], biz());
  assertEquals(statuses(r.claims, "phone"), ["accurate"]);
});

// ── phone ────────────────────────────────────────────────────────────────────

test("phone: matching number is accurate, wrong number is hallucinated", () => {
  const ok = verifyText("Acme Plumbing can be reached at (901) 555-0199.", [], biz());
  assertEquals(statuses(ok.claims, "phone"), ["accurate"]);

  const wrong = verifyText("Acme Plumbing can be reached at (901) 555-9999.", [], biz());
  assertEquals(statuses(wrong.claims, "phone"), ["hallucinated"]);
  assertEquals(wrong.claims[0].ground_truth_value, CONTACT_FULL.phone);
});

test("phone: leading country code '1' does not affect the comparison", () => {
  const r = verifyText("Acme Plumbing: 1-901-555-0199.", [], biz());
  assertEquals(statuses(r.claims, "phone"), ["accurate"]);
});

test("phone: missing ground truth is unverified, never hallucinated", () => {
  const r = verifyText("Acme Plumbing: 901-555-0199.", [], biz({ ...CONTACT_FULL, phone: null }));
  assertEquals(statuses(r.claims, "phone"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

test("phone: a bare run of 10 digits without separators is not read as a phone number", () => {
  const r = verifyText("Acme Plumbing's order number is 9015550199.", [], biz());
  assertEquals(statuses(r.claims, "phone"), []);
});

test("phone: a number matching other_phones (a department line) is accurate, not hallucinated", () => {
  const contact: BusinessContact = { ...CONTACT_FULL, other_phones: ["(901) 555-0177"] };
  const r = verifyText("Acme Plumbing's dispatch line is (901) 555-0177.", [], biz(contact));
  assertEquals(statuses(r.claims, "phone"), ["accurate"]);
  assertEquals(r.claims[0].ground_truth_value, "(901) 555-0177");
});

test("phone: Lane College case — main number accurate, a department number (other_phones) also accurate, anything else hallucinated", () => {
  const contact: BusinessContact = { phone: "(731) 426-7500", other_phones: ["(731) 265-6604"] };
  const opts = { brandName: "Lane College", aliases: [], contact };

  const main = verifyText("Lane College's main number is (731) 426-7500.", [], opts);
  assertEquals(statuses(main.claims, "phone"), ["accurate"]);

  const dept = verifyText("Lane College's Student Health Services can be reached at (731) 265-6604.", [], opts);
  assertEquals(statuses(dept.claims, "phone"), ["accurate"]);

  const wrong = verifyText("Lane College's main number is (731) 999-9999.", [], opts);
  assertEquals(statuses(wrong.claims, "phone"), ["hallucinated"]);
  assertEquals(wrong.claims[0].ground_truth_value, "(731) 426-7500");
});

test("phone: unmatched number with only other_phones on file (no main) is unverified, never hallucinated", () => {
  const r = verifyText(
    "Acme Plumbing: 901-555-9999.",
    [],
    biz({ ...CONTACT_FULL, phone: null, other_phones: ["901-555-0177"] }),
  );
  assertEquals(statuses(r.claims, "phone"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

test("phone: another business's number in a 'best plumbers' list is not attributed to us", () => {
  const text = [
    "Best plumbers in Memphis:",
    "1. Joe's Plumbing - (901) 555-1111",
    "2. Acme Plumbing - (901) 555-0199",
    "3. River City Plumbing - (901) 555-2222",
  ].join("\n");
  const r = verifyText(text, [], biz());
  const phoneClaims = r.claims.filter((c) => c.claim_type === "phone");
  assertEquals(phoneClaims.length, 1);
  assertEquals(phoneClaims[0].status, "accurate");
});

// ── email ────────────────────────────────────────────────────────────────────

test("email: exact match (case-insensitive) is accurate, a different address is hallucinated", () => {
  const ok = verifyText("Email Acme Plumbing at Hello@AcmePlumbing.com.", [], biz());
  assertEquals(statuses(ok.claims, "email"), ["accurate"]);

  const wrong = verifyText("Email Acme Plumbing at contact@acmeplumbing.com.", [], biz());
  assertEquals(statuses(wrong.claims, "email"), ["hallucinated"]);
});

test("email: missing ground truth is unverified", () => {
  const r = verifyText("Email Acme Plumbing at hello@acmeplumbing.com.", [], biz({ ...CONTACT_FULL, email: null }));
  assertEquals(statuses(r.claims, "email"), ["unverified"]);
});

test("email: a match against other_emails (a department inbox) is accurate, not hallucinated", () => {
  const contact: BusinessContact = { ...CONTACT_FULL, other_emails: ["dispatch@acmeplumbing.com"] };
  const r = verifyText("Reach Acme Plumbing's dispatch team at dispatch@acmeplumbing.com.", [], biz(contact));
  assertEquals(statuses(r.claims, "email"), ["accurate"]);
});

test("email: unmatched address with only other_emails on file (no main) is unverified, never hallucinated", () => {
  const r = verifyText(
    "Email Acme Plumbing at someone-else@acmeplumbing.com.",
    [],
    biz({ ...CONTACT_FULL, email: null, other_emails: ["dispatch@acmeplumbing.com"] }),
  );
  assertEquals(statuses(r.claims, "email"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

// ── location ─────────────────────────────────────────────────────────────────

test("location: city match/mismatch when the entity is said to be located/based/headquartered elsewhere", () => {
  const ok = verifyText("Acme Plumbing is based in Memphis.", [], biz());
  assertEquals(statuses(ok.claims, "location"), ["accurate"]);

  const wrong = verifyText("Acme Plumbing is headquartered in Nashville.", [], biz());
  assertEquals(statuses(wrong.claims, "location"), ["hallucinated"]);
  assertEquals(wrong.claims[0].ground_truth_value, "Memphis");
});

test("location: a true region-level statement is not a false mismatch against a city-only truth", () => {
  const r = verifyText("Acme Plumbing is based in Tennessee.", [], biz());
  assertEquals(statuses(r.claims, "location"), ["accurate"]);
});

test("location: a city named only as a service area (no 'located/based/headquartered') is not a claim", () => {
  const r = verifyText("Acme Plumbing serves Memphis, Nashville and Jackson.", [], biz());
  assertEquals(r.claims.filter((c) => c.claim_type === "location"), []);
});

test("location: street compared loosely (abbreviation differences do not false-flag)", () => {
  const ok = verifyText("Acme Plumbing is located at 123 Beale Street.", [], biz());
  assertEquals(statuses(ok.claims, "location").filter((_s, i) => ok.claims[i].claim_text.includes("123")), ["accurate"]);
});

test("location: a different house number on the street is hallucinated", () => {
  const r = verifyText("Acme Plumbing is located at 456 Beale St.", [], biz());
  const streetClaim = r.claims.find((c) => c.claim_type === "location" && c.claim_text.includes("456"));
  assertEquals(streetClaim?.status, "hallucinated");
});

test("location: missing ground truth is unverified", () => {
  const r = verifyText("Acme Plumbing is based in Memphis.", [], biz({ ...CONTACT_FULL, city: null, region: null }));
  assertEquals(statuses(r.claims, "location"), ["unverified"]);
});

// ── hours ────────────────────────────────────────────────────────────────────

test("hours: bare range matches when every known day shares it; a different range is hallucinated", () => {
  const uniform: BusinessContact = {
    ...CONTACT_FULL,
    hours: [{ days: "Mon-Sun", opens: "09:00", closes: "17:00" }],
  };
  const ok = verifyText("Acme Plumbing is open 9am-5pm.", [], biz(uniform));
  assertEquals(statuses(ok.claims, "hours"), ["accurate"]);

  const wrong = verifyText("Acme Plumbing is open 8am-6pm.", [], biz(uniform));
  assertEquals(statuses(wrong.claims, "hours"), ["hallucinated"]);
});

test("hours: bare range is ambiguous (unverified) when hours vary by day", () => {
  // CONTACT_FULL's Mon-Fri and Sat hours differ, so "open 9am-5pm" with no
  // day named cannot be confidently checked either way.
  const r = verifyText("Acme Plumbing is open 9am-5pm.", [], biz());
  assertEquals(statuses(r.claims, "hours"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

test("hours: day-qualified range is checked against that day only", () => {
  const ok = verifyText("Acme Plumbing is open Saturday 10am-2pm.", [], biz());
  assertEquals(statuses(ok.claims, "hours"), ["accurate"]);

  const wrong = verifyText("Acme Plumbing is open Saturday 9am-5pm.", [], biz());
  assertEquals(statuses(wrong.claims, "hours"), ["hallucinated"]);
});

test("hours: 'closes at X' checked against a uniform closing time", () => {
  const uniform: BusinessContact = { ...CONTACT_FULL, hours: [{ days: "Mon-Sun", opens: "09:00", closes: "18:00" }] };
  assertEquals(statuses(verifyText("Acme Plumbing closes at 6.", [], biz(uniform)).claims, "hours"), ["accurate"]);
  assertEquals(statuses(verifyText("Acme Plumbing closes at 6pm.", [], biz(uniform)).claims, "hours"), ["accurate"]);
  assertEquals(statuses(verifyText("Acme Plumbing closes at 8.", [], biz(uniform)).claims, "hours"), ["hallucinated"]);
});

test("hours: 'open Sundays' / 'closed on Sunday' against days the hours list does not cover", () => {
  // CONTACT_FULL has no Sunday entry: it is assumed closed.
  const open = verifyText("Acme Plumbing is open Sundays.", [], biz());
  assertEquals(statuses(open.claims, "hours"), ["hallucinated"]);

  const closed = verifyText("Acme Plumbing is closed on Sunday.", [], biz());
  assertEquals(statuses(closed.claims, "hours"), ["accurate"]);

  const saturdayOpen = verifyText("Acme Plumbing is open on Saturday.", [], biz());
  assertEquals(statuses(saturdayOpen.claims, "hours"), ["accurate"]);
});

test("hours: 'open 24/7' with no comparable structure produces no claim (never a false hallucination)", () => {
  const r = verifyText("Many plumbers, including Acme Plumbing, advertise being open 24/7.", [], biz());
  assertEquals(r.claims.filter((c) => c.claim_type === "hours"), []);
});

test("hours: missing ground truth (neither structured hours nor hours_text) is unverified", () => {
  const r = verifyText("Acme Plumbing closes at 6pm.", [], biz({ ...CONTACT_FULL, hours: null }));
  assertEquals(statuses(r.claims, "hours"), ["unverified"]);
});

test("hours: hours_text ground truth cannot be precisely checked, so a stated range is unverified not hallucinated", () => {
  const r = verifyText("Acme Plumbing is open 9am-5pm.", [], biz({ ...CONTACT_FULL, hours: null, hours_text: "Call ahead" }));
  assertEquals(statuses(r.claims, "hours"), ["unverified"]);
  assertEquals(r.hallucinations, 0);
});

// ── founded ──────────────────────────────────────────────────────────────────

test("founded: matching year is accurate, a different year is hallucinated", () => {
  assertEquals(statuses(verifyText("Acme Plumbing was founded in 2012.", [], biz()).claims, "founded"), ["accurate"]);
  assertEquals(statuses(verifyText("Acme Plumbing was founded in 2005.", [], biz()).claims, "founded"), ["hallucinated"]);
});

test("founded: missing ground truth is unverified", () => {
  const r = verifyText("Acme Plumbing was founded in 2012.", [], biz({ ...CONTACT_FULL, founded: null }));
  assertEquals(statuses(r.claims, "founded"), ["unverified"]);
});

// ── founder ──────────────────────────────────────────────────────────────────

test("founder: a listed founder is accurate, an unlisted name is hallucinated", () => {
  const ok = verifyText("Acme Plumbing was founded by Jane Doe.", [], biz());
  assertEquals(statuses(ok.claims, "founder"), ["accurate"]);

  const wrong = verifyText("Acme Plumbing was founded by Bob Smith.", [], biz());
  assertEquals(statuses(wrong.claims, "founder"), ["hallucinated"]);
});

test("founder: 'is the founder of' phrasing and multiple co-founders joined by 'and'", () => {
  const isOf = verifyText("Jane Doe is the founder of Acme Plumbing.", [], biz());
  assertEquals(statuses(isOf.claims, "founder"), ["accurate"]);

  const both = verifyText("Acme Plumbing was founded by Jane Doe and John Roe.", [], biz());
  assertEquals(statuses(both.claims, "founder"), ["accurate", "accurate"]);
});

test("founder: missing ground truth is unverified", () => {
  const r = verifyText("Acme Plumbing was founded by Jane Doe.", [], biz({ ...CONTACT_FULL, founders: null }));
  assertEquals(statuses(r.claims, "founder"), ["unverified"]);
});

// ── attribution ──────────────────────────────────────────────────────────────

test("a business fact far from any mention of the entity is not attributed", () => {
  const filler = " Lorem ipsum dolor sit amet.".repeat(8);
  const r = verifyText(`Acme Plumbing is great.${filler} Call us at 901-555-9999.`, [], biz());
  assertEquals(r.claims, []);
});

test("a heading naming the entity attributes facts stated under it", () => {
  const text = "**Acme Plumbing**\n- Phone: 901-555-0199\n- Founded: 2012";
  const r = verifyText(text, [], biz());
  assertEquals(statuses(r.claims, "phone"), ["accurate"]);
  assertEquals(statuses(r.claims, "founded"), ["accurate"]);
});

test("aliases attribute business facts just like the brand name", () => {
  const r = verifyText("AP Plumbing's number is 901-555-0199.", [], {
    brandName: "Acme Plumbing",
    aliases: ["AP Plumbing"],
    contact: CONTACT_FULL,
  });
  assertEquals(statuses(r.claims, "phone"), ["accurate"]);
});

test("markdown bold around a city is not a location mismatch", () => {
  const r = verifyText("Lane College is located in **Jackson**, Tennessee.", [], {
    brandName: "Lane College",
    contact: { city: "Jackson", region: "Tennessee" },
  });
  const loc = r.claims.filter((c) => c.claim_type === "location");
  assertEquals(loc.length > 0, true);
  assertEquals(loc.every((c) => c.status === "accurate"), true);
  assertEquals(r.hallucinations, 0);
});
