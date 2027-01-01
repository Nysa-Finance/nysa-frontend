# Swaps and loops

Both use the same swap pipeline, built on Jupiter's V2 API, and the same fee setting.

## Swap pipeline

The provider chooses the pool; the backend decides whether to accept it. A swap is built only if:

- it calls only programs in `APPROVED_PROGRAMS` (`server/program-policy.ts`): Jupiter V6, Orca Whirlpools, Raydium CLMM,
  Compute Budget and Associated Token. Add a program there only after reviewing it;
- the route is a direct, exact-input swap with one of the two known account layouts. Signer, token accounts, mints,
  direction, fee account and pool are each checked. Token-2022 is accepted only for the mints `shared/config.ts` marks;
- its minimum output is worth at most 3% less than the input at Kamino's oracle prices, which don't depend on Jupiter;
- the price impact is at most 1% and the quote is at most 15 seconds old;
- the simulation spends the exact input, receives at least the minimum output, pays the exact fee and changes no other
  token balance of the wallet.

`POST /api/swap-quote` returns amounts only, never instructions or a transaction. A signed swap is relayed only against
its one-time [intent](transactions.md#relaying-a-signed-transaction).

### Fee

`NYSA_FEE_BPS` is Nysa's fee in basis points, for swaps and loops alike; empty or 0 means none. It is Jupiter's native
platform fee, never a separate transfer. With a fee, the server also needs a `SWAP_FEE_ACCOUNT_<TOKEN NAME>` for every
token of every market pair, and `SWAP_FEE_TREASURY_AUTHORITY`, which must own them.

### When swaps are on

- `JUPITER_API_KEY` is set. Without it only quotes work, at Jupiter's keyless limit of 0.5 requests per second.
- The fee accounts are set, when there is a fee.
- Market data is fresh and a Nysa vault has funds invested in the pair's market.
- `SWAP_WALLETS` is empty or lists the wallet. The server enforces it; hiding the links is only presentation.

## Loops

A loop is a Kamino Multiply position: the wallet deposits the collateral, borrows USDC against it and swaps the USDC into
more collateral, with a flash loan, in one transaction. Opening and closing are atomic: never split either into steps that
could leave a position half open.

The flash loan is in the collateral, except when closing would take more of it than the market has: the loan and the
position's own collateral leave the same reserve at once. Then it is in USDC (`closeFlashBorrowType` in
`server/loop.ts`). If neither has enough, the error says which token is short.

Loops are listed in `LOOPS` (`shared/config.ts`), each with its own maximum leverage and address lookup table.

### Limits

`shared/loop-policy.ts` holds the limits that apply to every loop:

| Limit | Value |
|---|---|
| Leverage | 10× |
| Projected LTV | The lower of the market's maximum borrow LTV and 95% of its liquidation LTV |
| Slippage | 0.5% |
| Price impact | 1% |
| Quote age | 15 seconds |
| Oracle age | The oracle's own heartbeat |

They are checked in the preview and again on fresh data when building. The loop's own `maxLeverage`, usually lower, is
where the page's slider ends; the server enforces the limits above. When the estimated carry is zero or
negative, the user must acknowledge it; that never overrides a limit.

The carry adds the collateral's own yield, measured from the rise of its recorded oracle price. Until a week of prices
exists, `<TOKEN>_APY` is used if set (`USDY_APY`, `SUSDAI_APY`, `OTFY_APY`).

### When loops are on

A loop is open to everyone when all of these hold:

- `LOOP_ENABLED` is true in `shared/config.ts`, and the loop isn't `betaOnly`;
- `NYSA_LOOP_RISK_OWNER` and `NYSA_LOOP_RISK_APPROVED_AT` name who approved it and when;
- a Nysa vault has funds invested in that market;
- `JUPITER_API_KEY`, `SWAP_FEE_TREASURY_AUTHORITY` and, with a fee, the fee accounts are set;
- market data is fresh.

Otherwise only the wallets in `LOOP_WALLETS` can open it. `LOOP_MAX_FUNDING` caps the dollar value of each deposit.

### Stopping new opens

Closing doesn't need a vault allocation or a positive carry, but it does go through the first two conditions above.
Turning `LOOP_ENABLED` off or removing the risk approval therefore also stops closing through Nysa, except for wallets in
`LOOP_WALLETS`. To stop only new opens, set `LOOP_MAX_FUNDING` to a tiny amount such as `0.01` and restart the app: it
applies to opens alone. Keep closing available until every position is closed.

### Adding a loop

1. Add its tokens to `TOKENS` and its market to `LIVE`, or to `LOOP_ONLY_MARKETS` if Nysa doesn't curate it.
2. Create its lookup table with `scripts/create-loop-lut.ts` and put the address in the loop's `lookupTable`. Without it
   an open is over Solana's transaction size limit. The script freezes the table, so nobody can change it later.
3. Check opening and closing on a [local fork](testing.md#loops-on-a-local-fork).

A route through a DEX that isn't in `server/program-policy.ts` is refused.
