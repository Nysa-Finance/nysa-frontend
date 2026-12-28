# Market data

Everything here comes from the chain and is kept in `DATA_DIR/market-history/`.

## Realized APY

The first snapshot of each 12-hour UTC block appends to `history.json`:

- per reserve: the value of one deposit share, the APYs, the utilization and the oracle price, plus the reserve's
  creation time, when a share was worth exactly 1;
- per vault: its tokens per share.

The 7-day and 30-day realized APY is the growth of that share value over the window, annualised, next to the live APY.
The math is `realizedApy`, `windowApy` and `dailyApySeries` in `shared/finance.ts`.

## Market updates

`/api/market-updates` lists admin changes to the markets (LTVs, rate curve, oracles, caps, status) and to the vaults
(allocations, fees, caps, admins). `server/updates.ts` decodes them from Kamino Lend and kVault instructions, including
those made through a multisig, using the layouts in Kamino's SDK. Each update has a `source`, the market or vault address,
so each page shows only its own.

The index grows incrementally in `index-v4.json`: each refresh fetches only the transactions newer than the last one seen.
Values are formatted when they are indexed, so after changing a formatter delete that file to index again.

## Liquidations

`/liquidations` lists open loans by health factor, with the collateral price at which each one is liquidated, and past
liquidations. The same index decodes them: debt repaid is what went into the repay reserve's liquidity vault, collateral
seized is what left the withdraw reserve's.

Anyone can liquidate an unhealthy loan from the page (`kind: 'liquidate'` in `server/tx.ts`):

- `GET /api/liquidation/:market/:borrower` gives the repayable amount under Kamino's rules: close factor, cap per
  transaction, full liquidation of small loans;
- the quote is a simulation of the real transaction, and the one sent pays out at least 99% of it or fails;
- the bonus shown is what a liquidator can actually get (`liquidationBonusRange` in `shared/finance.ts`), not the
  configured maximum.
