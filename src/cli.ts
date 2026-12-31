#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createSentinel } from "./index.js";

const [file, ...words] = process.argv.slice(2);
if (!file || file === "--help" || file === "-h") {
  console.log('Usage: t3-sentinel <catalog.json> ["text to check"]\nReads stdin when no text is given. Exits 1 if a false claim is found, 2 on error.');
  process.exit(file ? 0 : 2);
}
try {
  const catalog = JSON.parse(readFileSync(file, "utf8"));
  const text = words.length ? words.join(" ") : readFileSync(0, "utf8");
  const result = createSentinel(Array.isArray(catalog) ? { products: catalog } : catalog).check(text);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.safe ? 0 : 1;
} catch (err) {
  console.error(`t3-sentinel: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 2;
}
