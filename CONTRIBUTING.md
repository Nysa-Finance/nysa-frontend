# Contributing

Thanks for helping. Bug reports, fixes and documentation are all welcome.

**Found a vulnerability?** Don't open an issue: follow [SECURITY.md](SECURITY.md).

## Before you start

- For a small fix, open a pull request directly.
- For a new feature, or a change to how transactions are built, open an issue first so we can agree on the approach.
- We don't list tokens, markets or vaults on request: those are curation decisions, not code changes.

## Setup

Follow the [quick start](README.md#quick-start). The interface works against the public backend, so you need an RPC URL
only to change `server/`. Use a [local fork](docs/testing.md#local-mainnet-fork) to try transactions.

## Making a change

1. Fork the repository and branch from `main`.
2. Keep the pull request to one topic.
3. Add or update a test when behaviour changes. Tests sit next to the code (`*.test.ts`).
4. Update the page in `docs/` that describes what you changed.
5. Run the checks:

   ```bash
   npm run format
   npm run typecheck
   npm test
   npm run build
   ```

6. If you touched `server/tx.ts`, `server/vault.ts` or `server/account.ts`, also run
   [`npm run test:e2e`](docs/testing.md#end-to-end) and paste its result in the pull request.

A maintainer reviews every pull request. Merging to `main` deploys to production.

## Code style

- TypeScript that Node can run by dropping the types: no enums, namespaces or parameter properties.
- Prettier formats the code; there is nothing to configure.
- Tests aside, `src/` never imports `server/`, and `server/` imports only `shared/`.
- Prefer the platform and the packages already installed. A new dependency needs a reason in the pull request.
- Comments say why, not what.
- Messages shown to users are plain sentences that say what to do next.

## What never goes in the repository

Private keys, seed phrases, RPC URLs with a key, API tokens, `.env` files and personal data. If you commit one by mistake,
treat it as leaked: replace it, then tell us.

## License

By contributing you agree that your work is released under the [MIT license](LICENSE).
