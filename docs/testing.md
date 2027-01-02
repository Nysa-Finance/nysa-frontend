# Testing

## Unit and integration tests

```bash
npm test
npm run typecheck
```

Tests sit next to the code they cover (`*.test.ts`) and use Node's own test runner. They need no network and no keys. CI
runs them on every pull request, with the type check, the build and `npm audit`.

Some files still start with `// @ts-nocheck`: they come from the JavaScript version and lack types. Remove the line when
you type one, and never add it to a new file. Tests are checked by `tsconfig.test.json`, which is looser because tests
pass wrong values on purpose.

## End-to-end

Install [Surfpool](https://github.com/solana-foundation/surfpool/releases) 1.12 or later from its releases, then:

```bash
npm run test:e2e
```

The Homebrew formula is still at 1.0.0, which can't load Kamino's current program: every transaction then fails with
`InvalidProgramForExecution`. When Kamino upgrades its program, a Surfpool update may be needed again.

It starts a Surfpool fork of mainnet, funds throwaway wallets and lands every lending
and vault transaction the backend builds on the real Kamino market and vault: supply, borrow, repay all, withdraw all,
vault deposit and withdraw, withdraw of staked shares, and the message for a wallet without SOL. It checks balances, compute
limit and priority fee, in one to two minutes.

Run it before merging changes to `server/tx.ts`, `server/vault.ts` or `server/account.ts`. It isn't in CI because it
depends on live mainnet state and on the public RPC; `E2E_UPSTREAM_RPC` picks another one.

## Local mainnet fork

To click through the app with test money:

```bash
surfpool start            # a fork of mainnet on http://127.0.0.1:8899
npm run setup:loop-fork   # ten funded test wallets, written to .env
npm run server
API_TARGET=http://localhost:3000 npm run dev
```

The setup writes a marked block with disposable keys to `.env`, which git ignores, and points the backend at the fork. On
a fork only those wallets can execute. The wallet signs and the backend sends, because the wallet itself would send to
mainnet.

Never point these scripts at a public RPC and never put a real wallet's key in `.env`. They refuse endpoints that aren't
on this computer.

### Loops on a local fork

`npm run verify:loop-fork` opens and closes a loop on the fork with a test wallet from the setup. It checks the exact fee,
the flash loan repayment, and that a forced failure rolls everything back.

### Other tools

- `npm run simulate:swap-fees -- --scenario scripts/scenarios/swap-fees.synthetic.json`: offline what-if on swap fees,
  with made-up inputs; add `--json` for a machine-readable report.
- `scripts/fork-liquidation.ts`: opens a loan on the fork and makes it liquidatable, to try the Liquidations page.
