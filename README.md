# T3 Sentinel

Check AI-generated text against your product catalog, and fix wrong prices, stock status and specs before a customer sees them.

- **Local.** No account, API key or network calls.
- **Deterministic.** No AI model is involved, so the same input always gives the same verdict.
- **Zero runtime dependencies.** TypeScript types included.

## Install

Not on npm yet. Install from GitHub source:

```bash
git clone https://github.com/Yungmeka/t3-sentinel.git
cd t3-sentinel
npm ci && npm run build
npm link            # then, in your own project: npm link t3-sentinel
```

Requires Node 20 or later. The package is ESM.

## Use

```js
import { createSentinel } from "t3-sentinel";

const sentinel = createSentinel({
  brandName: "Acme",
  products: [
    {
      id: 1,
      product_name: "Acme X1",
      price: 1299.99,
      stock_status: "in_stock",
      description: "Laptop with 12GB RAM",
    },
  ],
});

const result = sentinel.check("The Acme X1 costs $999 and ships with 12GB RAM.");

result.safe; // false
result.text; // "The Acme X1 costs $1,299.99 and ships with 12GB RAM."
```

| Field | Meaning |
|---|---|
| `safe` | `true` when no false claim was found |
| `text` | The input, with false values replaced where that can be done exactly |
| `uncorrected` | False claims still in `text`. Handle these yourself |
| `claims` | Every claim found, with its verdict, true value and position |
| `claimsChecked` | How many claims got a verdict. `0` means nothing could be checked |

`safe: true` with `claimsChecked: 0` does not mean the text is correct.

### Command line

```bash
npx t3-sentinel examples/catalog.json "The Acme X1 costs \$999."
```

Prints JSON. Exits `0` if no false claim was found, `1` if one was, `2` on error.

## What it checks

- **Products:** price, availability, and specifications that appear in your product data
- **Business facts** (when you pass `brandName` and `contact`): phone, email, location, hours, founding year and founders

Each claim is `accurate`, `hallucinated` or `unverified`. If your data doesn't state a fact, or it's unclear which product a claim is about, the claim is `unverified` or skipped rather than called false.

## Limits

- It uses patterns, not language understanding. Unusual phrasing can be missed.
- It is written and tested for English.
- It only knows what is in your catalog. An outdated catalog gives outdated corrections.
- It does not judge opinions, comparisons or general knowledge.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Examples of real AI mistakes that Sentinel misses are especially useful.

Sentinel was extracted from [T3](https://github.com/Yungmeka/T3-Platform), which began at Lane College for the HBCU Battle of the Brains 2026.

## License

[MIT](LICENSE)
