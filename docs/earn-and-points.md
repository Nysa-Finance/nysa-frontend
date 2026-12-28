# Earn vaults and Farm Points

## Vaults

Lending goes through Kamino Earn vaults (kVaults) curated by Nysa, such as **RWA Prime**. `VAULTS` in `shared/config.ts`
holds only the address, the URL id and the description; `server/vault.ts` reads the rest on-chain with the market cache.

- **Exposure**: the markets a vault is allocated to, and their collateral.
- **APY**: the supply APY (each reserve's rate, weighted by what is invested) plus the rewards APY. Rewards are paid per
  second into the vault while their funded balance lasts, and compound on their own.
- **Utilization**: the sum of each investment times its reserve's utilization, over the vault's assets.
- **Allocations are targets**: weights per reserve, capped, plus a buffer kept uninvested for instant withdrawals.
  Kamino's bot moves vaults towards them about every 15 minutes. The Exposure chart splits uninvested tokens into the
  buffer and what is waiting for that sync.

A `vault-deposit` sets a minimum of shares out, then invests into the allocated reserves in the same transaction, in case
Kamino's bot is late. When that doesn't fit or fails in simulation, it only deposits.

A `vault-withdraw` takes the shares worth the amount, or all of them. Kamino's own interface stakes deposits in the vault
farm: those shares count in Portfolio, Farm Points and Analytics, and are unstaked in the same transaction, or in one
before it when both don't fit.

Pages: `/earn` lists the vaults and `/earn/:id` shows one. `/borrow/:id` is a market's page; with `?mode=withdraw` it
withdraws collateral, or USDC lent to that market directly before the vaults existed.

## Supply rewards

A reserve's Kamino collateral farm can pay incentives to its suppliers. `server/market.ts` returns each reward's APR:
yearly emission value over staked value, shown as APR because it doesn't compound. The market page has a Claim card for
unclaimed rewards (`kind: 'claim'`, one transaction for all of them).

## Farm Points

Points accrue as **supplied USD × days**. A snapshot runs every hour, at a random minute, and for each wallet:

1. adds the days since the last snapshot times the **lower** of the balance recorded then and the balance now, so a
   deposit made just before a snapshot and withdrawn right after earns nothing;
2. records the current balance.

The balance counts deposits in the markets listed in `shared/config.ts`, loop collateral included, and vault shares at the
vault's share value. A loop counts its gross collateral, so leverage raises it. A missed run loses nothing: the next one
covers the whole gap. The math is `snapshotPoints` in `shared/points.ts`.

`server/snapshot.ts` stores the points in `DATA_DIR/farm-points/points_state.csv`, served at `/api/points`. To run a
snapshot by hand: `node server/snapshot.ts`. Backups are described in [Deployment](deployment.md#farm-points-backup).
