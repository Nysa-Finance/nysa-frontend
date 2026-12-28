// @ts-nocheck
import assert from 'node:assert/strict'
import { LIVE, MARKETS, TOKENS } from '../shared/config.ts'
import { evaluateLoopActionReadiness, evaluateLoopStrategy } from './strategy.ts'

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

console.log('strategy ok')
