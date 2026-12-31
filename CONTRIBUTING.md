# Contributing

```bash
npm ci
npm test
```

1. For anything larger than a small fix, open an issue first.
2. Add a test that fails without your change.
3. Run `npm test`, then open a pull request.

The checker is in `src/claims.ts`; the public API is in `src/index.ts`.

**Avoid false alarms.** When it's unclear whether a claim is wrong, the verdict should be `unverified`, not `hallucinated`. Changes that catch more errors should include tests showing that correct text still passes.

Don't include private customer or catalog data in issues or tests.

Contributions are accepted under the MIT license. Be respectful; maintainers may remove abusive comments.
