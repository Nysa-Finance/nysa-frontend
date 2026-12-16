// RWA Prime's exposure: the Plume Vaults Market (a loop-only market, not curated by Nysa) is listed once, with nOPAL as
// collateral and the invested amount of its allocation (FR-08, AC-03.1). Fakes stand in for the on-chain vault state.
import assert from 'node:assert/strict'
import Decimal from 'decimal.js'
import { LIVE, MARKETS } from '../shared/config.js'
import { allocationRows } from './vault.js'

const PLUME_MARKET = 'HMNm3ZrAvG4zKVv5zpMDA6DKduc612156RUsdAAZf4TC'
const PLUME_NOPAL_RESERVE = 'nusghtnbEsKDW9xKfj2sUwHRrkkot9k8khtsVncQHsH'
const PLUME_USDC_RESERVE = '9dAj2Aq3e8K1GKP1a61smvSkMQs8haehzeLjHyvf1D3T'
const USDY_MARKET = LIVE[0].kaminoMarket
const USDY_USDC_RESERVE = LIVE[0].reserves['svm-usdc']

assert.equal(
  MARKETS.filter((m) => m.kaminoMarket === PLUME_MARKET).length,
  1,
  'the Plume Vaults Market is configured once (no second entry for vault exposure)',
)

const reserve = (lendingMarket) => ({
  state: {
    lendingMarket,
    collateral: { mintTotalSupply: '1000000000000' },
    liquidity: { totalAvailableAmount: '0', borrowedAmountSf: '0' },
  },
  totalSupplyAPY: () => 0.1,
})
const reserves = new Map([
  [PLUME_USDC_RESERVE, reserve(PLUME_MARKET)],
  [USDY_USDC_RESERVE, reserve(USDY_MARKET)],
  ['unallocated-reserve', reserve(PLUME_MARKET)],
])
const rowsFor = ({ invested, weights }) =>
  allocationRows({
    reserveAddrs: [...reserves.keys()],
    reserves,
    weights: new Map(weights),
    caps: new Map(),
    ctokens: new Map([[PLUME_USDC_RESERVE, 1_000_000_000_000n]]),
    holdings: { investedInReserves: new Map(invested) },
    targetAllocation: new Map(),
    total: 200_000,
    dec: 6,
    now: { blockTime: 0 },
  })

// Only the Plume USDC reserve (the reserve Nysa's vault allocates to, paired with nOPAL collateral) is invested.
const plumeOnly = rowsFor({
  invested: [[PLUME_USDC_RESERVE, new Decimal('193671.52214728703')]],
  weights: [[PLUME_USDC_RESERVE, { targetWeight: '1' }]],
})
assert.equal(plumeOnly.length, 1, 'one allocated reserve, one row')
assert.equal(plumeOnly[0].reserve, PLUME_USDC_RESERVE)
assert.equal(plumeOnly[0].market, PLUME_MARKET)
assert.equal(plumeOnly[0].marketName, 'Plume Vaults Market')
assert.deepEqual(plumeOnly[0].collateral, ['svm-nopal'])
assert.equal(plumeOnly[0].marketId, null, 'a loop-only market has no Nysa page')
assert.equal(plumeOnly[0].invested, 193671.52214728703, 'the same invested amount as the allocation')

// With a Nysa market beside it: both rows, the Nysa one keeps its page id.
const both = rowsFor({
  invested: [
    [PLUME_USDC_RESERVE, new Decimal('193671.5')],
    [USDY_USDC_RESERVE, new Decimal('116654.5')],
  ],
  weights: [
    [PLUME_USDC_RESERVE, { targetWeight: '1' }],
    [USDY_USDC_RESERVE, { targetWeight: '1' }],
  ],
})
assert.deepEqual(
  both.map((row) => [row.marketName, row.marketId]),
  [
    ['Plume Vaults Market', null],
    ['USDY Ondo Market', LIVE[0].id],
  ],
)

// A reserve the curator zeroed and emptied stays on-chain but is no allocation.
const emptied = rowsFor({
  invested: [[PLUME_USDC_RESERVE, new Decimal('0')]],
  weights: [[PLUME_USDC_RESERVE, { targetWeight: '0' }]],
})
assert.equal(emptied.length, 0, 'zero weight and no invested amount is not an allocation')

console.log('vault ok')
