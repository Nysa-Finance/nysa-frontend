# Architecture

The browser never talks to the Solana RPC. The backend (`server/`) does every on-chain read and builds transactions; the
wallet only signs them. So the RPC key stays server-side, RPC usage doesn't grow with each visitor, and Kamino's SDK
stays out of the browser bundle.

```
browser ── /api/events (SSE) ── market snapshot on connect and after every refresh (/api/market polled if refused)
        ── /api/account/:wallet  balances, positions, unclaimed rewards (cached 15s per wallet)
        ── POST /api/tx          unsigned, simulated transaction → the wallet signs it
        ── GET  /api/tx/:sig     confirmation (a confirmed tx built or relayed here refreshes the market for everyone)
backend ── Solana RPC: market cache every 60s (~10 calls) + 3 calls per account read + tx builds
```

The backend is plain Node: it runs the `.ts` files as they are, dropping the types, with no build step. It also serves
the built interface from `dist/`. State is a few files in `DATA_DIR`; there is no database server.

## Backend modules

| Module | Role |
|---|---|
| `server/main.ts` | HTTP server: static `dist/`, sitemap, route dispatch, graceful shutdown, snapshot schedule (hourly, random minute) |
| `server/http.ts` | Shared request helpers: JSON responses, per-IP rate limits, body parsing, sanctions checks |
| `server/routes/` | API routes by area: `public.ts` (market stream, analytics, points, health), `lending.ts` (accounts, `/api/tx`), `swap.ts`, `loop.ts` |
| `server/rpc.ts` | The single RPC client: backoff on 429, fallback RPC, call counter for `/api/health` |
| `server/market.ts` | Market cache: reserves, oracle prices, risk parameters, rate curves, reward farms |
| `server/refresh.ts` | Market cache timer: every 60s, sooner after our transactions confirm (never postponed, at most every 10s) |
| `server/account.ts` | A wallet's balances, Kamino positions and pending farm rewards |
| `server/vault.ts` | Earn vaults: allocations, holdings, share value, APY |
| `server/tx.ts` | Builds and simulates lending and vault transactions, returns them unsigned |
| `server/tx-intent.ts` | Remembers the exact message built for a wallet, so only that one is relayed |
| `server/relay.ts` | Checks a signed transaction before relaying it, and which confirmations refresh the market |
| `server/errors.ts` | Turns Solana, Kamino and swap failures into a sentence a user can act on |
| `server/tx-errors.ts` | Log of every failed transaction, grouped by cause |
| `server/swap.ts`, `swap-routes.ts`, `swap-execution.ts` | Jupiter quotes, their checks, and swap transactions |
| `server/loop.ts`, `loop-execution.ts`, `strategy.ts` | Loop previews, open and close transactions, availability |
| `server/program-policy.ts` | The programs a swap or a loop may call |
| `server/execution-mode.ts` | Production or local fork: which wallets and routes may execute |
| `server/updates.ts` | Index of market changes, liquidations and obligations, from chain history |
| `server/analytics.ts` | Analytics page: open positions with health factor, and each vault's depositors |
| `server/snapshot.ts` | Farm Points and APY history |
| `server/screening.ts` | Sanctions list |
| `server/sentry.ts` | Sentry page: joins the status [Sentry](https://github.com/Nysa-Finance/sentry) writes with the vault's allocations |
| `server/storage.ts` | Files in `DATA_DIR`, written atomically |

Markets, tokens, vaults and loops are listed in `shared/config.ts`; limits, prices and rates are read on-chain.

## Interface

- `src/store.ts` holds the shared state (market, account, wallet) and runs every user action from click to confirmation.
- `src/pages/` has one component per route; `src/main.ts` declares the routes.
- `src/seo.ts` sets titles and descriptions; `server/main.ts` builds the sitemap.
- `src/style.css` holds the design tokens and the `n-` classes shared by the components.

## Limits and safety

- Wallet addresses and actions are validated, request bodies are capped at 4 KB, and the endpoints that cost RPC calls
  are rate-limited per client IP (Cloudflare's `CF-Connecting-IP`).
- Each IP may hold 5 market streams (`/api/events`); a browser turned away polls `/api/market` instead.
- Every wallet is checked against the US Treasury's OFAC SDN list, downloaded daily and saved in `DATA_DIR`. The full XML
  export is used because the CSV truncates remarks and drops addresses. A sanctioned wallet gets 403 on account data,
  builds and relays. Until a list is loaded, viewing works but no transaction is built.
- A sanctioned borrower's loan can't be liquidated through the interface either.
- `/sentry` shows a check as passed only when it was read less than 60 seconds ago; missing or older data shows as
  unavailable, never as healthy.
