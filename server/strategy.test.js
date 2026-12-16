import assert from 'node:assert/strict'
import { LIVE, MARKETS, TOKENS } from '../shared/config.js'
import {
  allocationExists,
  evaluateLoopActionReadiness,
  evaluateLoopStrategy,
  LOOP_ALLOWED_MARKET_IDS,
} from './strategy.js'

const now = Date.parse('2026-11-05T12:00:00.000Z')
const market = {
  id: 'sol-usdy-usdc',
  visible: true,
  kaminoMarket: 'market-address',
  reserves: LIVE[0].reserves,
  pairs: [{ collateral: 'svm-usdy', liability: 'svm-usdc' }],
}
const vaults = {
  rwa: {
    allocations: [
      { market: 'market-address', reserve: LIVE[0].reserves['svm-usdc'], collateral: ['svm-usdy'], invested: 100 },
    ],
  },
}
const reserves = {
  'svm-usdy': { price: 1.1, supplyAPR: 4.5, oracleTs: now / 1000, maxAge: 60 },
  'svm-usdc': { price: 1, borrowAPR: 3, oracleTs: now / 1000, maxAge: 60 },
}
const ready = {
  market,
  allowedMarketIds: ['sol-usdy-usdc'],
  vaults,
  reserves,
  snapshotUpdatedAt: now,
  providerConfigured: true,
  productionProviderConfigured: true,
  treasuryConfigured: true,
  riskApproval: { owner: 'Risk owner', approvedAt: '2026-11-05T00:00:00.000Z' },
  feasibilityPassed: true,
  now,
}

const enabled = evaluateLoopStrategy(ready)
assert.ok(enabled && typeof enabled === 'object', 'strategy evaluation returns status')
assert.equal(enabled.enabled, true)
assert.equal(enabled.id, 'sol-usdy-usdc')
assert.deepEqual(enabled.unavailableReasons, [])
assert.equal(enabled.carry.estimatedCarryPct, '5.25')

const selectedLeverage = evaluateLoopStrategy({ ...ready, leverage: 1.2 })
assert.equal(selectedLeverage.carry.estimatedCarryPct, '4.8')
assert.equal(selectedLeverage.carry.basedOnLeverage, 1.2)
assert.equal(selectedLeverage.carry.asOf, '2026-11-05T12:00:00.000Z')
assert.deepEqual(selectedLeverage.carry.assumptions, {
  collateralYieldSource: 'Kamino reserve supply APR',
  liabilityBorrowSource: 'Kamino reserve borrow APR',
  collateralSupplyAprPct: 4.5,
  collateralNativeApyPct: null,
  collateralNativeApySource: null,
  liabilityBorrowAprPct: 3,
  leverage: 1.2,
})
assert.equal(selectedLeverage.carry.requiresAcknowledgement, false)

const negativeCarry = evaluateLoopStrategy({
  ...ready,
  reserves: { ...reserves, 'svm-usdy': { ...reserves['svm-usdy'], supplyAPR: 0.5 } },
})
assert.equal(negativeCarry.carry.estimatedCarryPct, '-0.75')
// USDY's own yield (its price) counts: 0.5% Kamino + 3.6% Ondo at 1.5x minus 3% borrow on half.
const withNativeYield = evaluateLoopStrategy({
  ...ready,
  reserves: { ...reserves, 'svm-usdy': { ...reserves['svm-usdy'], supplyAPR: 0.5, nativeApy: 3.6 } },
})
assert.equal(withNativeYield.carry.estimatedCarryPct, '4.65')
assert.equal(withNativeYield.carry.requiresAcknowledgement, false)
assert.equal(withNativeYield.carry.assumptions.collateralNativeApyPct, 3.6)
assert.equal(negativeCarry.carry.requiresAcknowledgement, true)
assert.equal(negativeCarry.carry.acknowledgementKey, null) // no key until this carry estimate is bound to final routes and costs.
assert.ok(negativeCarry.unavailableReasons.some((x) => x.code === 'carry-acknowledgement-required'))
const negativeCarryAcknowledged = evaluateLoopActionReadiness({
  action: 'loop-open',
  strategy: negativeCarry,
  routeReadiness: { executionEnabled: true, unavailableReasons: [] },
  builderAvailable: true,
  previewAcknowledgementValid: true,
})
assert.equal(
  negativeCarryAcknowledged.executionEnabled,
  true,
  'a valid preview acknowledgement clears the negative-carry blocker',
)
const negativeCarryStillBlockedByAllocation = evaluateLoopActionReadiness({
  action: 'loop-open',
  strategy: {
    ...negativeCarry,
    unavailableReasons: [
      ...negativeCarry.unavailableReasons,
      { code: 'no-actual-allocation', message: 'Allocation removed.' },
    ],
  },
  routeReadiness: { executionEnabled: true, unavailableReasons: [] },
  builderAvailable: true,
  previewAcknowledgementValid: true,
})
assert.deepEqual(
  negativeCarryStillBlockedByAllocation.unavailableReasons.map((item) => item.code),
  ['no-actual-allocation'],
  'acknowledgement clears only the carry blocker and preserves unrelated entry blockers',
)

const allocationMissing = evaluateLoopStrategy({ ...ready, vaults: { rwa: { allocations: [] } } })
assert.ok(allocationMissing.unavailableReasons.some((x) => x.code === 'no-actual-allocation'))
const collateralReserveOnly = evaluateLoopStrategy({
  ...ready,
  vaults: { rwa: { allocations: [{ ...vaults.rwa.allocations[0], reserve: LIVE[0].reserves['svm-usdy'] }] } },
})
assert.ok(collateralReserveOnly.unavailableReasons.some((x) => x.code === 'no-actual-allocation'))
// A betaOnly loop (oTFY, LOOP_WALLETS only) needs no Nysa vault allocation in its market.
const betaOnly = evaluateLoopStrategy({
  ...ready,
  marketId: 'sol-otfy-usdc',
  market: MARKETS.find((m) => m.id === 'sol-otfy-usdc'),
  allowedMarketIds: ['sol-otfy-usdc'],
  vaults: { rwa: { allocations: [] } },
  reserves: { 'svm-otfy': reserves['svm-usdy'], 'svm-usdc': reserves['svm-usdc'] },
})
assert.ok(
  !betaOnly.unavailableReasons.some((x) => x.code === 'no-actual-allocation'),
  'betaOnly loops skip the allocation gate',
)

const inactive = evaluateLoopStrategy({ ...ready, market: { ...market, visible: false } })
assert.ok(inactive.unavailableReasons.some((x) => x.code === 'market-inactive'))

const notAllowed = evaluateLoopStrategy({ ...ready, allowedMarketIds: [] })
assert.ok(notAllowed.unavailableReasons.some((x) => x.code === 'market-not-allowlisted'))

const missingProvider = evaluateLoopStrategy({ ...ready, providerConfigured: false, treasuryConfigured: false })
assert.ok(missingProvider.unavailableReasons.some((x) => x.code === 'provider-not-configured'))
assert.ok(missingProvider.unavailableReasons.some((x) => x.code === 'fee-destination-not-configured'))

const keylessPrototype = evaluateLoopStrategy({ ...ready, productionProviderConfigured: false })
assert.ok(keylessPrototype.unavailableReasons.some((x) => x.code === 'production-provider-key-missing'))

const riskOwnerMissing = evaluateLoopStrategy({ ...ready, riskApproval: null })
assert.ok(riskOwnerMissing.unavailableReasons.some((x) => x.code === 'risk-approval-missing'))

const noForkProof = evaluateLoopStrategy({ ...ready, feasibilityPassed: false })
assert.ok(noForkProof.unavailableReasons.some((x) => x.code === 'atomic-feasibility-unverified'))

const stale = evaluateLoopStrategy({ ...ready, snapshotUpdatedAt: now - 61_000 })
assert.ok(stale.unavailableReasons.some((x) => x.code === 'market-data-stale'))

const unknownCarry = evaluateLoopStrategy({
  ...ready,
  reserves: { ...reserves, 'svm-usdy': { ...reserves['svm-usdy'], supplyAPR: null } },
})
assert.ok(unknownCarry.unavailableReasons.some((x) => x.code === 'carry-unavailable'))
assert.equal(unknownCarry.carry.estimatedCarryPct, null)

// nOPAL (sol-nopal-usdc) is a plume-rounds loop: no atomic route, so no Jupiter provider, no fork check. Its carry is
// nOPAL's own yield (passed as nativeApy: NOPAL_APY or a measured price rise) on top of the USDC borrow rate.
const nopalMarket = MARKETS.find((m) => m.id === 'sol-nopal-usdc')
const nopalReserves = {
  'svm-nopal': { price: 1.12, supplyAPR: 0, nativeApy: 10, oracleTs: now / 1000, maxAge: 60 },
  'svm-usdc': { price: 1, borrowAPR: 3, oracleTs: now / 1000, maxAge: 60 },
}
const nopalReady = {
  marketId: 'sol-nopal-usdc',
  market: nopalMarket,
  allowedMarketIds: LOOP_ALLOWED_MARKET_IDS,
  vaults: {},
  reserves: nopalReserves,
  snapshotUpdatedAt: now,
  providerConfigured: false,
  productionProviderConfigured: false,
  treasuryConfigured: true,
  riskApproval: { owner: 'LOOP_WALLETS private beta', approvedAt: '1970-01-01T00:00:00.000Z' },
  feasibilityPassed: false,
  leverage: 2,
  now,
}
const nopal = evaluateLoopStrategy(nopalReady)
assert.equal(nopal.carry.estimatedCarryPct, '17', 'nOPAL carry = (0% Kamino + 10% nOPAL yield) at 2x less 3% borrow')
assert.equal(nopal.carry.assumptions.collateralNativeApyPct, 10)
// The strategy reports nOPAL's rounds as available (MUST-FIX 4): no atomic gate applies and no rounds reason is left.
assert.equal(nopal.enabled, true, 'a plume-rounds loop is openable in rounds, behind its Plume gates')
assert.deepEqual(
  nopal.unavailableReasons,
  [],
  'no atomic gates (provider, fork check, allocation) and no rounds reason',
)
assert.equal(
  evaluateLoopActionReadiness({
    action: 'loop-open',
    strategy: nopal,
    routeReadiness: { executionEnabled: true, unavailableReasons: [] },
    builderAvailable: true,
    previewAcknowledgementValid: true,
    execution: 'plume-rounds',
  }).executionEnabled,
  false,
  'opening nOPAL is refused even with a passing route and an acknowledged preview',
)
const nopalClose = evaluateLoopActionReadiness({
  action: 'loop-close',
  routeReadiness: { executionEnabled: true, unavailableReasons: [] },
  positionId: `multiply:${'a'.repeat(64)}`,
  positionVerified: true,
  builderAvailable: true,
  execution: 'plume-rounds',
})
assert.equal(nopalClose.executionEnabled, false, 'closing nOPAL is disabled until its rounds exist')
assert.deepEqual(
  nopalClose.unavailableReasons.map((item) => [item.code, item.message]),
  [['loop-execution-rounds', 'Closes from balance or in rounds; the atomic close is not available']],
)
const otherClose = evaluateLoopActionReadiness({
  action: 'loop-close',
  routeReadiness: { executionEnabled: true, unavailableReasons: [] },
  positionId: `multiply:${'a'.repeat(64)}`,
  positionVerified: true,
  builderAvailable: true,
})
assert.ok(
  !otherClose.unavailableReasons.some((item) => item.code === 'loop-execution-rounds'),
  'atomic loops keep their own close readiness',
)

// The vault's nOPAL allocation (Plume Vaults Market, USDC reserve, nOPAL collateral) is what the allocation gate reads.
const plumeAllocation = {
  rwa: {
    allocations: [
      {
        market: nopalMarket.kaminoMarket,
        reserve: nopalMarket.reserves['svm-usdc'],
        collateral: ['svm-nopal'],
        invested: 193671.5,
      },
    ],
  },
}
const nopalCollateral = TOKENS['svm-nopal']
const usdcLiability = TOKENS['svm-usdc']
assert.equal(
  allocationExists(plumeAllocation, nopalMarket, nopalCollateral, usdcLiability),
  true,
  'allocationExists finds the nOPAL pair in the Plume Vaults Market',
)
assert.equal(
  allocationExists(
    { rwa: { allocations: [{ ...plumeAllocation.rwa.allocations[0], invested: 0 }] } },
    nopalMarket,
    nopalCollateral,
    usdcLiability,
  ),
  false,
  'an empty allocation does not count',
)

// Who sees the nOPAL loop: LOOP_WALLETS only, even with LOOP_ENABLED on. routes/loop.js reads the list at import.
const BETA_WALLET = 'So11111111111111111111111111111111111111112'
const OTHER_WALLET = '11111111111111111111111111111111'
process.env.LOOP_WALLETS = BETA_WALLET
const { loopOpenTo } = await import('./routes/loop.js')
assert.equal(loopOpenTo(BETA_WALLET, 'sol-nopal-usdc'), true, 'a LOOP_WALLETS wallet sees the nOPAL loop')
assert.equal(loopOpenTo(OTHER_WALLET, 'sol-nopal-usdc'), false, 'another wallet does not, even with LOOP_ENABLED')
assert.equal(loopOpenTo(OTHER_WALLET, 'sol-usdy-usdc'), true, 'released loops are still open to everyone')

console.log('strategy ok')
