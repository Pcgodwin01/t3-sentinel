import { test } from "node:test";
import { assert, assertEquals } from "./assert.js";
import { createSentinel, verifyText } from "../src/index.js";

const products = [{ id: 1, product_name: "Acme X1", price: 1299.99, description: "Laptop with 12GB RAM", stock_status: "in_stock" }];
const sentinel = createSentinel({ products, brandName: "Acme" });

test("correct text passes unchanged", () => {
  const text = "The Acme X1 costs $1,299.99.";
  const r = sentinel.check(text);
  assert(r.safe);
  assertEquals(r.text, text);
  assertEquals(r.claimsChecked, 1);
});

test("a wrong price is corrected", () => {
  const r = sentinel.check("The Acme X1 costs $999 and ships with 12GB RAM.");
  assertEquals(r.safe, false);
  assertEquals(r.text, "The Acme X1 costs $1,299.99 and ships with 12GB RAM.");
  assertEquals(r.uncorrected, []);
});

test("corrections work in Markdown and keep the formatting", () => {
  assertEquals(sentinel.check("The **Acme X1** costs **$999** today.").text, "The **Acme X1** costs **$1,299.99** today.");
  assertEquals(sentinel.check("**Acme X1**\n- Price: `$999`\n").text, "**Acme X1**\n- Price: `$1,299.99`\n");
});

test("claim offsets index the original Markdown text", () => {
  const text = "**Acme X1**:\n\nThe __Acme X1__ costs **$999**.";
  const { claims } = verifyText(text, products);
  assert(claims.length > 0);
  for (const c of claims) assertEquals(text.slice(c.start, c.end), c.claim_text);
});

test("nothing checkable is reported as zero claims", () => {
  const r = sentinel.check("Have a great day!");
  assertEquals([r.safe, r.claimsChecked], [true, 0]);
});
