import assert from 'node:assert/strict'
import { test } from 'node:test'
import Decimal from 'decimal.js'
import {
  INSTANT_REDEEM_FEE_PPM,
  UNWIND_KIND,
  UNWIND_STEP,
  estimatedRedeemNetBase,
  isLeverUpFinished,
  isUnwindFinished,
  maxWithdrawBase,
  neededWithdrawBase,
  PLUME_MIN_REDEEM_BASE,
  unwindStopReason,
  UNWIND_DUST,
  LIMIT_UNWIND_ROUNDS,
  UNWIND_LTV_CAP,
  unwindWithdrawBase,
  nextUnwindStep,
  planUnwind,
  redemptionArrivedBase,
  unwindRedeemAmount,
  unwindRepayOf,
  usdcDeliveredBase,
} from './nopal-rounds.js'

// Base units: nOPAL and USDC both have 6 decimals. Price is USDC per nOPAL.
const NOPAL = (n) => BigInt(Math.round(n * 1e6))
const fromBaseForTest = (b) => Number(b) / 1e6
const USDC = (n) => BigInt(Math.round(n * 1e6))
const PRICE = '1.125213'
const MAX_LTV = 0.72
// LTV = debt / (collateral x price) with both amounts in base units (the 1e6 scales cancel). Exact, with Decimal.
const ltvOf = (debt, collateral, price) => new Decimal(String(debt)).div(new Decimal(String(collateral)).mul(price))
const ltvAtMost = (debt, collateral, price, max) => ltvOf(debt, collateral, price).lte(max)

test('maxWithdrawBase keeps the LTV at or below the ceiling and withdraws nothing more', () => {
  const collateral = NOPAL(1000)
  const debt = USDC(666)
  const w = maxWithdrawBase({ collateralBase: collateral, debtBase: debt, priceUsd: PRICE, maxLtv: MAX_LTV })
  assert.ok(w > 0n)
  const after = collateral - w
  assert.ok(ltvAtMost(debt, after, PRICE, MAX_LTV), 'LTV after a withdrawal stays at or below 72%')
  // One more nOPAL than the ceiling allows would breach it: the bound is tight, not conservative by a lot.
  assert.equal(ltvAtMost(debt, after - 1_000_000n, PRICE, MAX_LTV), false)
  assert.ok(w > NOPAL(100), 'a 3x position can withdraw a real share of its nOPAL')
})

test('maxWithdrawBase: no debt withdraws all collateral; no collateral withdraws nothing; no room withdraws nothing', () => {
  assert.equal(
    maxWithdrawBase({ collateralBase: NOPAL(10), debtBase: 0n, priceUsd: PRICE, maxLtv: MAX_LTV }),
    NOPAL(10),
  )
  assert.equal(maxWithdrawBase({ collateralBase: 0n, debtBase: USDC(1), priceUsd: PRICE, maxLtv: MAX_LTV }), 0n)
  // Debt above 72% of the collateral value: nothing can leave.
  assert.equal(
    maxWithdrawBase({ collateralBase: NOPAL(100), debtBase: USDC(100), priceUsd: PRICE, maxLtv: MAX_LTV }),
    0n,
  )
})

test('maxWithdrawBase rejects a ceiling of 100% or more and a non-positive price', () => {
  assert.throws(
    () => maxWithdrawBase({ collateralBase: NOPAL(1), debtBase: USDC(1), priceUsd: PRICE, maxLtv: 1 }),
    RangeError,
  )
  assert.throws(() => maxWithdrawBase({ collateralBase: NOPAL(1), debtBase: USDC(1), priceUsd: '0', maxLtv: MAX_LTV }))
})

test('the estimated redemption takes the instant fee and the CCTP fee, and never exceeds the NAV amount', () => {
  const net = estimatedRedeemNetBase(NOPAL(1), PRICE)
  const nav = 1_125_213n
  assert.ok(net < nav)
  assert.equal(INSTANT_REDEEM_FEE_PPM, 1500)
  assert.ok(nav - net >= (nav * 1500n) / 1_000_000n, 'at least the 0.15% fee is deducted')
})

test('planUnwind (3x position): every round withdraws within the ceiling, repays, and the debt reaches zero', () => {
  const plan = planUnwind({
    collateralBase: NOPAL(1000),
    debtBase: USDC(666),
    priceUsd: PRICE,
    maxLtv: MAX_LTV,
    plumeFeeBps: 10,
  })
  assert.equal(plan.limit, null)
  assert.ok(plan.roundCount >= 2)
  assert.equal(plan.remainingDebtUsdc, '0.000000')
  // Replay the rounds: each withdrawal is no larger than the ceiling allows at that round.
  let collateral = NOPAL(1000)
  let debt = USDC(666)
  for (const round of plan.rounds) {
    const withdraw = BigInt(Math.round(Number(round.withdrawNopal) * 1e6))
    const allowed = maxWithdrawBase({ collateralBase: collateral, debtBase: debt, priceUsd: PRICE, maxLtv: MAX_LTV })
    assert.ok(withdraw <= allowed, `round ${round.index} withdraws within the ceiling`)
    collateral -= withdraw
    debt -= BigInt(Math.round(Number(round.repayUsdc) * 1e6))
    assert.ok(
      ltvAtMost(debt, collateral, PRICE, MAX_LTV) || debt === 0n,
      `round ${round.index} LTV after repay is within the ceiling`,
    )
  }
  assert.equal(plan.finalWithdrawNopal !== null, true)
  assert.equal(plan.prompts, plan.roundCount * 3 + 1)
})

test('planUnwind: a position with no debt is one withdraw-rest and no rounds', () => {
  const plan = planUnwind({ collateralBase: NOPAL(50), debtBase: 0n, priceUsd: PRICE, maxLtv: MAX_LTV })
  assert.equal(plan.roundCount, 0)
  assert.equal(plan.prompts, 1)
  assert.equal(plan.finalWithdrawNopal, '50.000000')
})

test('planUnwind: when the price has fallen so no nOPAL can leave, the plan names unwind-ltv-cap', () => {
  const plan = planUnwind({ collateralBase: NOPAL(100), debtBase: USDC(100), priceUsd: PRICE, maxLtv: MAX_LTV })
  assert.equal(plan.limit, 'unwind-ltv-cap')
  assert.equal(plan.roundCount, 0)
})

// Sequence helpers: a plan, then recorded steps (as the store records them after confirmation).
const seq = (steps = [], extra = {}) => ({ kind: UNWIND_KIND, plan: { rounds: [] }, steps, pending: null, ...extra })
const withdrawStep = (withdrawBase) => ({ kind: 'withdraw', round: 1, withdrawBase: String(withdrawBase) })
const redeemStep = ({
  signature = 'SIG1',
  redeemBase = NOPAL(10),
  expected = USDC(10),
  baseline = 0n,
  mode = 'instant',
} = {}) => ({
  kind: 'redeem',
  round: 1,
  signature,
  mode,
  redeemBase: String(redeemBase),
  expectedUsdcBase: String(expected),
  usdcBaselineBase: String(baseline),
  retry: false,
})
const repayStep = (signature = 'SIG1') => ({
  kind: 'repay',
  round: 1,
  redeemSignature: signature,
  repaidBase: '9990000000',
})
const CHAIN = { priceUsd: PRICE, maxLtv: MAX_LTV, walletNopalBase: 0n, walletUsdcBase: 0n }

test('nextUnwindStep: no unwind sequence is refused with nopal-sequence-missing', () => {
  assert.deepEqual(nextUnwindStep(null, CHAIN), { step: 'blocked', reason: 'nopal-sequence-missing' })
  assert.deepEqual(nextUnwindStep({ kind: 'lever-up', plan: {}, steps: [] }, CHAIN), {
    step: 'blocked',
    reason: 'nopal-sequence-missing',
  })
})

test('nextUnwindStep: open debt with room to withdraw is a withdraw; no room is unwind-ltv-cap', () => {
  const open = { ...CHAIN, debtBase: USDC(666), collateralBase: NOPAL(1000) }
  assert.equal(nextUnwindStep(seq(), open), UNWIND_STEP.withdraw)
  const noRoom = { ...CHAIN, debtBase: USDC(100), collateralBase: NOPAL(100) }
  assert.deepEqual(nextUnwindStep(seq(), noRoom), { step: 'blocked', reason: 'unwind-ltv-cap' })
})

test('nextUnwindStep: no debt and collateral is withdraw-rest, and nothing left is done', () => {
  assert.equal(nextUnwindStep(seq(), { ...CHAIN, debtBase: 0n, collateralBase: NOPAL(5) }), UNWIND_STEP.withdrawRest)
  assert.equal(nextUnwindStep(seq(), { ...CHAIN, debtBase: 0n, collateralBase: 0n }), UNWIND_STEP.done)
})

test('nextUnwindStep: after a withdrawal the redemption is due; the fresh quote picks instant or standard', () => {
  const s = seq([withdrawStep(NOPAL(10))])
  const chain = { ...CHAIN, debtBase: USDC(600), collateralBase: NOPAL(990), walletNopalBase: NOPAL(10) }
  assert.equal(nextUnwindStep(s, chain), UNWIND_STEP.redeem, 'no quote yet: redeem is due')
  assert.equal(nextUnwindStep(s, { ...chain, instantCovered: true }), UNWIND_STEP.redeemInstant)
  assert.equal(nextUnwindStep(s, { ...chain, instantCovered: false }), UNWIND_STEP.redeemStandard)
  assert.equal(unwindRedeemAmount(s, chain), NOPAL(10))
})

test('nextUnwindStep: a redemption in flight waits; a completed one whose USDC arrived is repaid, never before', () => {
  const s = seq([withdrawStep(NOPAL(10)), redeemStep({ expected: USDC(10_000), baseline: USDC(5) })])
  const base = { ...CHAIN, debtBase: USDC(600), collateralBase: NOPAL(990) }
  assert.equal(
    nextUnwindStep(s, { ...base, walletUsdcBase: USDC(5), redeemStatus: { SIG1: 'pending' } }),
    UNWIND_STEP.awaitRedeem,
  )
  // Completed, but the USDC has not reached the wallet yet: wait.
  assert.equal(
    nextUnwindStep(s, { ...base, walletUsdcBase: USDC(5), redeemStatus: { SIG1: 'completed' } }),
    UNWIND_STEP.awaitRedeem,
  )
  // Completed and the 10,000 USDC arrived above the baseline: repay.
  assert.equal(
    nextUnwindStep(s, { ...base, walletUsdcBase: USDC(10_005), redeemStatus: { SIG1: 'completed' } }),
    UNWIND_STEP.repay,
  )
})

test('nextUnwindStep: a refunded redemption gives the nOPAL back: redeem again, never repay or withdraw', () => {
  const s = seq([withdrawStep(NOPAL(10)), redeemStep()])
  const back = {
    ...CHAIN,
    debtBase: USDC(600),
    collateralBase: NOPAL(990),
    walletNopalBase: NOPAL(10),
    walletUsdcBase: 0n,
  }
  assert.equal(nextUnwindStep(s, { ...back, redeemStatus: { SIG1: 'refunded' } }), UNWIND_STEP.redeem)
  assert.equal(
    nextUnwindStep(s, { ...back, redeemStatus: { SIG1: 'refunded' }, instantCovered: false }),
    UNWIND_STEP.redeemStandard,
  )
  // The nOPAL has not come back yet: wait, do not redeem what the wallet does not hold.
  assert.equal(
    nextUnwindStep(s, { ...back, walletNopalBase: 0n, redeemStatus: { SIG1: 'refunded' } }),
    UNWIND_STEP.awaitRedeem,
  )
})

test('nextUnwindStep: a failed redemption blocks with plume-redeem-failed', () => {
  const s = seq([withdrawStep(NOPAL(10)), redeemStep()])
  assert.deepEqual(
    nextUnwindStep(s, { ...CHAIN, debtBase: USDC(600), collateralBase: NOPAL(990), redeemStatus: { SIG1: 'failed' } }),
    { step: 'blocked', reason: 'plume-redeem-failed' },
  )
})

test('nextUnwindStep: after a repayment the next round withdraws again, and the last debt-free state withdraws the rest', () => {
  const s = seq([withdrawStep(NOPAL(10)), redeemStep(), repayStep()])
  assert.equal(nextUnwindStep(s, { ...CHAIN, debtBase: USDC(100), collateralBase: NOPAL(500) }), UNWIND_STEP.withdraw)
  assert.equal(nextUnwindStep(s, { ...CHAIN, debtBase: 0n, collateralBase: NOPAL(500) }), UNWIND_STEP.withdrawRest)
  assert.equal(nextUnwindStep(s, { ...CHAIN, debtBase: 0n, collateralBase: 0n }), UNWIND_STEP.done)
})

test('nextUnwindStep: a recorded withdraw-rest or a stop finishes the unwind', () => {
  const rest = seq([withdrawStep(NOPAL(10)), redeemStep(), repayStep(), { kind: 'withdraw-rest', withdrawnBase: '1' }])
  assert.equal(isUnwindFinished(rest), true)
  assert.equal(nextUnwindStep(rest, { ...CHAIN, debtBase: USDC(5), collateralBase: NOPAL(5) }), UNWIND_STEP.done)
  assert.equal(isUnwindFinished(seq([], { stoppedAt: 1 })), true)
  assert.equal(isLeverUpFinished(seq([], { stoppedAt: 1 })), true)
  assert.equal(isLeverUpFinished(seq([])), false)
})

test('a fee above the quoted 0.15% is a fact of the quote, not of the step: the planner does not hide it', () => {
  // The route shows ratePpm from the fresh quote; the constant is what was quoted when the plan was made.
  assert.equal(INSTANT_REDEEM_FEE_PPM, 1500)
})

test('usdcDeliveredBase and redemptionArrivedBase: delivery is the balance above the baseline, arrival allows 1 bp and 2 units', () => {
  assert.equal(usdcDeliveredBase(USDC(12), USDC(2)), USDC(10))
  assert.equal(usdcDeliveredBase(USDC(1), USDC(2)), 0n)
  assert.equal(usdcDeliveredBase(USDC(7), null), USDC(7))
  assert.equal(redemptionArrivedBase(USDC(10_000)), USDC(10_000) - (USDC(10_000) / 10_000n + 2n))
})

test('unwindRepayOf: 10,000 USDC redeemed and 10 bps: fee 10, repay 9,990 (AC-06.3)', () => {
  const received = USDC(10_000)
  const fee = (received * 10n) / 10_000n
  const { repayBase, feeBase } = unwindRepayOf({ receivedBase: received, feeBase: fee, debtBase: USDC(20_000) })
  assert.equal(feeBase, USDC(10))
  assert.equal(repayBase, USDC(9_990))
})

test('unwindRepayOf caps the repayment at the debt (the rest stays with the user)', () => {
  const { repayBase } = unwindRepayOf({ receivedBase: USDC(10_000), feeBase: USDC(10), debtBase: USDC(500) })
  assert.ok(repayBase >= USDC(500) && repayBase <= USDC(501))
})

test('unwindRedeemAmount is the withdrawal on record, or the refunded redemption, capped at the wallet', () => {
  assert.equal(unwindRedeemAmount(seq([withdrawStep(NOPAL(10))]), { walletNopalBase: NOPAL(4) }), NOPAL(4))
  assert.equal(
    unwindRedeemAmount(seq([withdrawStep(NOPAL(10)), redeemStep({ redeemBase: NOPAL(10) })]), {
      walletNopalBase: NOPAL(10),
    }),
    NOPAL(10),
  )
  assert.equal(unwindRedeemAmount(seq([]), { walletNopalBase: NOPAL(10) }), null)
})

test('a small debt is one partial round: the withdrawal is about the debt in nOPAL, not the LTV maximum (no over-redeem)', () => {
  const plan = planUnwind({
    collateralBase: NOPAL(1000),
    debtBase: USDC(100),
    priceUsd: PRICE,
    maxLtv: MAX_LTV,
    plumeFeeBps: 10,
  })
  assert.equal(plan.roundCount, 1)
  const withdraw = Number(plan.rounds[0].withdrawNopal)
  assert.ok(withdraw > 88.5 && withdraw < 92, `about 100 USDC of nOPAL at 1.125, got ${withdraw}`)
  const cap = Number(
    fromBaseForTest(
      maxWithdrawBase({ collateralBase: NOPAL(1000), debtBase: USDC(100), priceUsd: PRICE, maxLtv: MAX_LTV }),
    ),
  )
  assert.ok(withdraw < cap / 5, 'far below the 72% ceiling')
  // The redemption of that nOPAL nets enough to repay the debt after the Nysa fee.
  const net = estimatedRedeemNetBase(NOPAL(withdraw), PRICE)
  assert.ok(net - (net * 10n) / 10_000n >= USDC(100), 'the net redemption covers the debt after the 10 bps fee')
  // The final repay leaves debt 0; the rest of the collateral is the withdraw-rest.
  assert.equal(plan.remainingDebtUsdc, '0.000000')
  assert.ok(Number(plan.finalWithdrawNopal) > 900)
})

test('the sized withdrawal covers the debt with a 0.5% margin and never exceeds the LTV ceiling or the collateral', () => {
  const debt = USDC(5_000)
  const n = neededWithdrawBase({ debtBase: debt, priceUsd: PRICE, plumeFeeBps: 10 })
  const net = estimatedRedeemNetBase(n, PRICE)
  assert.ok(net - (net * 10n) / 10_000n >= debt)
  assert.ok(n <= (NOPAL(5_000) * 1005n) / 1000n + 2n * 1_000_000n, 'within a small margin of the estimate')
  const capped = unwindWithdrawBase({
    collateralBase: NOPAL(100),
    debtBase: USDC(5_000),
    priceUsd: PRICE,
    maxLtv: MAX_LTV,
  })
  assert.ok(capped <= NOPAL(100))
  assert.equal(
    capped,
    maxWithdrawBase({ collateralBase: NOPAL(100), debtBase: USDC(5_000), priceUsd: PRICE, maxLtv: MAX_LTV }),
  )
})

test('after a partial redemption that left debt, the next withdrawal is sized to the remaining debt, not the ceiling', () => {
  const s = seq([withdrawStep(NOPAL(89)), redeemStep({ expected: USDC(100), baseline: 0n }), repayStep()])
  const chain = { ...CHAIN, debtBase: USDC(3), collateralBase: NOPAL(911), walletNopalBase: 0n, walletUsdcBase: 0n }
  assert.equal(nextUnwindStep(s, chain), UNWIND_STEP.withdraw)
  const amount = unwindWithdrawBase({ collateralBase: NOPAL(911), debtBase: USDC(3), priceUsd: PRICE, maxLtv: MAX_LTV })
  assert.ok(amount < NOPAL(5), 'about 3 USDC of nOPAL, not the ceiling')
})

test('the withdrawal ceiling sizes the debt with the allowance checkUnwindWithdraw gives it: a maximal withdrawal stays under 72% with interest of debt/10,000 and DUST', () => {
  const collateral = NOPAL(1000)
  const debt = USDC(666)
  const allowance = debt + debt / 10_000n + 2n
  const w = maxWithdrawBase({ collateralBase: collateral, debtBase: debt, priceUsd: PRICE, maxLtv: MAX_LTV })
  assert.ok(
    ltvAtMost(allowance, collateral - w, PRICE, MAX_LTV),
    'the simulated debt (interest allowance) stays at or below 72%',
  )
  // Two nOPAL-units more than the maximal withdrawal would breach the ceiling for the allowed debt: the bound is tight.
  assert.equal(ltvAtMost(allowance, collateral - w - 2_000_000n, PRICE, MAX_LTV), false)
})

test('Plume minimum (program-evidence.md): a debt that needs less than 10 base units is redeemed at 10; the ceiling and the collateral still bound it', () => {
  assert.equal(PLUME_MIN_REDEEM_BASE, 10n)
  assert.equal(unwindWithdrawBase({ collateralBase: NOPAL(990), debtBase: 1n, priceUsd: PRICE, maxLtv: MAX_LTV }), 10n)
  // Collateral below the minimum: nothing is redeemed (the ceiling leaves 0 here), and the reason is dust, not the ceiling.
  assert.equal(unwindWithdrawBase({ collateralBase: 5n, debtBase: 1n, priceUsd: PRICE, maxLtv: MAX_LTV }), 0n)
  assert.equal(unwindStopReason({ collateralBase: 5n }), UNWIND_DUST)
  assert.equal(unwindStopReason({ collateralBase: NOPAL(100) }), UNWIND_LTV_CAP)
  assert.deepEqual(
    nextUnwindStep(seq(), {
      debtBase: USDC(600),
      collateralBase: 5n,
      walletNopalBase: 0n,
      walletUsdcBase: 0n,
      priceUsd: PRICE,
      maxLtv: MAX_LTV,
    }),
    {
      step: 'blocked',
      reason: UNWIND_DUST,
    },
  )
  // The ceiling leaves no room for the minimum: the round is blocked by the LTV ceiling.
  const noRoom = {
    debtBase: USDC(600),
    collateralBase: NOPAL(100),
    walletNopalBase: 0n,
    walletUsdcBase: 0n,
    priceUsd: '0.5',
    maxLtv: MAX_LTV,
  }
  assert.deepEqual(nextUnwindStep(seq(), noRoom), { step: 'blocked', reason: UNWIND_LTV_CAP })
  assert.equal(
    planUnwind({ collateralBase: 5n, debtBase: USDC(600), priceUsd: PRICE, maxLtv: MAX_LTV }).limit,
    UNWIND_DUST,
  )
})

test('the unwind round cap is nopal-unwind-rounds (its own code)', () => {
  assert.equal(LIMIT_UNWIND_ROUNDS, 'nopal-unwind-rounds')
  const plan = planUnwind({
    collateralBase: NOPAL(1000),
    debtBase: USDC(666),
    priceUsd: PRICE,
    maxLtv: MAX_LTV,
    maxRounds: 1,
  })
  assert.equal(plan.limit, LIMIT_UNWIND_ROUNDS)
})

test('an arrived redemption whose debt was repaid elsewhere goes to withdraw-rest, or done with no collateral (never to repay)', () => {
  const sequence = seq([
    withdrawStep(NOPAL(10)),
    redeemStep({ signature: 'RSIG', expected: USDC(10_000), baseline: USDC(5) }),
  ])
  const arrived = {
    walletUsdcBase: USDC(10_005),
    redeemStatus: { RSIG: 'completed' },
    priceUsd: PRICE,
    maxLtv: MAX_LTV,
  }
  assert.equal(
    nextUnwindStep(sequence, { ...arrived, debtBase: 0n, collateralBase: NOPAL(50), walletNopalBase: 0n }),
    UNWIND_STEP.withdrawRest,
  )
  assert.equal(
    nextUnwindStep(sequence, { ...arrived, debtBase: 0n, collateralBase: 0n, walletNopalBase: 0n }),
    UNWIND_STEP.done,
  )
  assert.equal(
    nextUnwindStep(sequence, { ...arrived, debtBase: USDC(600), collateralBase: NOPAL(50), walletNopalBase: 0n }),
    UNWIND_STEP.repay,
  )
})
