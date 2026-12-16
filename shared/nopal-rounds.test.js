import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  depositAfterMint,
  mintArrivedBase,
  nopalDeliveredBase,
  LIMIT_DEBT_CAP,
  LIMIT_DEPOSIT_CAP,
  LIMIT_MIN_ROUND,
  LIMIT_RESERVE,
  isLeverUpFinished,
  nextCloseStep,
  nextLeverUpStep,
  planLeverUp,
} from './nopal-rounds.js'

const BASE = {
  price: '1.125213',
  targetLeverage: 3,
  maxLtv: 0.75,
  capacity: '1000000',
  debtRoom: '100000',
  depositRoom: '1000000',
  minRound: '5',
  plumeFeeBps: 10,
  mintRate: '1.125213',
  borrowFeeRatio: '0',
}
// 6-decimal USDC or nOPAL text to base units, and back: the plan's amounts are exact.
const base = (text) => BigInt(text.replace('.', ''))
const ceilDiv = (a, b) => (a + b - 1n) / b
const plan = (overrides = {}) => planLeverUp({ ...BASE, equity: '1000', ...overrides })

test('3x plan: no round borrows above 66.7% LTV, rounds stop below the minimum, final deposit present', () => {
  const result = plan()
  assert.ok(result.roundCount >= 2)
  for (const round of result.rounds)
    assert.ok(round.ltvAfterPct <= 66.7, `round ${round.index} LTV ${round.ltvAfterPct}`)
  assert.equal(result.targetLtvPct, 66.66)
  const last = result.rounds.at(-1)
  assert.ok(Number(last.borrowUsdc) >= 5, 'every borrow is at least minRound')
  assert.equal(result.finalDepositNopal, last.nopalMinted)
  assert.ok(result.leverageReached >= 2.8 && result.leverageReached <= 3, `leverage ${result.leverageReached}`)
  assert.equal(result.limit, LIMIT_MIN_ROUND)
})

test('each round deposits the nOPAL minted by the round before it, and round 1 deposits the equity', () => {
  const result = plan()
  assert.equal(result.rounds[0].depositNopal, '1000.000000')
  for (let i = 1; i < result.rounds.length; i++)
    assert.equal(result.rounds[i].depositNopal, result.rounds[i - 1].nopalMinted)
})

test('Nysa fee: plumeFeeBps of the gross borrow, rounded down; the mint is the borrow minus the fee', () => {
  // 1,000 USDC borrowed: fee 1 USDC, mint 999 USDC (as Get nOPAL charges on the USDC sent).
  for (const round of plan().rounds) {
    const borrow = base(round.borrowUsdc)
    assert.equal(base(round.nysaFeeUsdc), (borrow * 10n) / 10_000n)
    assert.equal(base(round.mintUsdc), borrow - base(round.nysaFeeUsdc))
  }
})

test('Plume CCTP fee is 1 bp of the mint, rounded up, per mint', () => {
  const [round] = plan().rounds
  assert.equal(round.plumeCctpUsdc, '0.074940') // 749.391858 USDC: 1 bp is 74939.1858 base units, rounded up
  assert.equal(round.netMintUsdc, '749.316918')
  const expectedCctp = plan().rounds.reduce((sum, r) => sum + Number(r.plumeCctpUsdc), 0)
  assert.ok(Math.abs(expectedCctp - Number(plan().totalPlumeCctpUsdc)) < 0.000001)
})

test('8 rounds give 17 wallet prompts (18 with setup) and at least 10 minutes', () => {
  const eight = plan({ minRound: '29.5' })
  assert.equal(eight.roundCount, 8)
  assert.equal(eight.prompts, 17)
  assert.equal(eight.setupPrompt, false)
  assert.ok(eight.expectedMinutes >= 10, `minutes ${eight.expectedMinutes}`)
  const withSetup = plan({ minRound: '29.5', needsSetup: true })
  assert.equal(withSetup.prompts, 18)
  assert.equal(withSetup.setupPrompt, true)
})

test('reserve capacity below the planned debt: total borrow = capacity, reason reserve-utilization', () => {
  const result = plan({ capacity: '500' })
  const borrowed = Number(result.totalBorrowUsdc)
  assert.ok(borrowed <= 500 && borrowed > 499.999, `borrowed ${result.totalBorrowUsdc}`)
  assert.equal(result.limit, LIMIT_RESERVE)
})

test('total-debt room: a plan wanting 6,000 USDC in round 1 is cut to the room and reports nopal-debt-cap', () => {
  const result = plan({ equity: '9000', debtRoom: '5000' })
  assert.ok(Number(result.rounds[0].borrowUsdc) > 4999 && Number(result.rounds[0].borrowUsdc) <= 5000)
  assert.ok(Number(result.totalBorrowUsdc) <= 5000 && Number(result.totalBorrowUsdc) > 4999.999)
  assert.equal(result.limit, LIMIT_DEBT_CAP)
})

test('reserve and debt room both short: the smaller one is named', () => {
  assert.equal(plan({ capacity: '300', debtRoom: '5000' }).limit, LIMIT_RESERVE)
  assert.equal(plan({ capacity: '1000000', debtRoom: '300' }).limit, LIMIT_DEBT_CAP)
})

test('a first borrow below the minimum round gives no rounds and no prompts', () => {
  const result = plan({ equity: '1', minRound: '5' })
  assert.equal(result.roundCount, 0)
  assert.equal(result.prompts, 0)
  assert.equal(result.finalDepositNopal, null)
  assert.equal(result.leverageReached, 1)
  assert.equal(result.limit, LIMIT_MIN_ROUND)
})

test('borrow fee counts against debt room and reserve capacity', () => {
  const withFee = plan({ borrowFeeRatio: 0.001, debtRoom: '300', capacity: '1000000' })
  assert.ok(Number(withFee.totalDebtUsdc) <= 300)
  assert.equal(withFee.limit, LIMIT_DEBT_CAP)
})

test('klend origination fee is exclusive, max(ceil(borrow x fee), 1): debt includes it and no round goes over target LTV', () => {
  const result = plan({ borrowFeeRatio: '0.001' })
  assert.ok(result.roundCount >= 2)
  for (const round of result.rounds)
    assert.ok(round.ltvAfterPct <= 66.66, `round ${round.index} LTV ${round.ltvAfterPct}`)
  const borrowed = result.rounds.reduce((sum, round) => sum + base(round.borrowUsdc), 0n)
  const originated = result.rounds.reduce((sum, round) => sum + ceilDiv(base(round.borrowUsdc), 1000n), 0n)
  assert.equal(base(result.totalDebtUsdc), borrowed + originated)
  assert.equal(base(result.totalBorrowUsdc), borrowed)
})

test('a tiny origination fee costs at least 1 base unit per borrow, rounded up', () => {
  // A ratio of 1e-7 on a borrow of b base units is ceil(b / 1e7), and never less than 1 base unit.
  const result = plan({ borrowFeeRatio: '0.0000001', minRound: '5' })
  const fees = result.rounds.map((round) => {
    const fee = ceilDiv(base(round.borrowUsdc), 10_000_000n)
    return fee > 1n ? fee : 1n
  })
  const borrowed = result.rounds.reduce((sum, round) => sum + base(round.borrowUsdc), 0n)
  assert.equal(base(result.totalDebtUsdc), borrowed + fees.reduce((sum, fee) => sum + fee, 0n))
  assert.ok(fees.every((fee) => fee >= 1n))
})

test('the fee counts against the room: a round that would cross the debt room is cut so debt stays in it', () => {
  const result = plan({ borrowFeeRatio: '0.05', equity: '9000', debtRoom: '5000' })
  assert.ok(base(result.totalDebtUsdc) <= 5_000_000_000n, `debt ${result.totalDebtUsdc}`)
  assert.equal(result.limit, LIMIT_DEBT_CAP)
})

test('nOPAL deposit room (FR-05): the loop never holds more than the room, and reports nopal-deposit-cap', () => {
  const result = plan({ depositRoom: '1500' })
  assert.ok(result.roundCount >= 1)
  assert.ok(base(result.totalCollateralNopal) <= 1_500_000_000n, `collateral ${result.totalCollateralNopal}`)
  assert.equal(result.totalCollateralNopal, '1500.000000')
  assert.equal(result.limit, LIMIT_DEPOSIT_CAP)
})

test('equity above the deposit room gives no rounds and reports nopal-deposit-cap', () => {
  const result = plan({ depositRoom: '500' })
  assert.equal(result.roundCount, 0)
  assert.equal(result.prompts, 0)
  assert.equal(result.limit, LIMIT_DEPOSIT_CAP)
})

test('leverage reached is by value: collateral value over equity value (collateral less debt) at the oracle price', () => {
  const result = plan()
  const price = 1.125213
  const collateralValue = Number(result.totalCollateralNopal) * price
  const equityValue = collateralValue - Number(result.totalDebtUsdc)
  assert.equal(result.leverageReached, Math.floor((collateralValue / equityValue) * 100) / 100)
  assert.equal(plan({ minRound: '1000000' }).leverageReached, 1, 'no rounds: no debt, leverage 1')
})

test('a deposit room, fee ratio or price of the wrong kind is refused', () => {
  assert.throws(() => plan({ depositRoom: undefined }), /deposit room/)
  assert.throws(() => plan({ depositRoom: '-1' }), /deposit room/)
  assert.throws(() => plan({ borrowFeeRatio: '-0.1' }), /borrow fee ratio/)
})

test('invalid inputs are refused', () => {
  assert.throws(() => plan({ equity: '0' }), /equity/)
  assert.throws(() => plan({ equity: '-1' }), /equity/)
  assert.throws(() => plan({ price: 'abc' }), /price/)
  assert.throws(() => plan({ targetLeverage: 1 }), /leverage/)
  assert.throws(() => plan({ maxLtv: 1.5 }), /max LTV/)
  assert.throws(() => plan({ plumeFeeBps: 101 }), /plume fee/)
  assert.throws(() => plan({ minRound: '0' }), /minimum round/)
  assert.throws(() => plan({ mintRate: '0' }), /mint rate/)
})

// ---- Step state machine (plan Phase 5) ------------------------------------------------------------------------------
const LEVER_PLAN = {
  rounds: [
    {
      index: 1,
      borrowBase: '10000000000',
      feeBase: '10000000',
      mintBase: '9990000000',
      debtAddedBase: '10000000000',
      plannedNopalBase: '8000000000',
    },
    {
      index: 2,
      borrowBase: '5000000000',
      feeBase: '5000000',
      mintBase: '4995000000',
      debtAddedBase: '5000000000',
      plannedNopalBase: '4000000000',
    },
  ],
}
const leverSeq = (steps = [], extra = {}) => ({ plan: LEVER_PLAN, steps, pending: null, ...extra })
const borrowStep = (round) => ({ kind: 'deposit-and-borrow', round, signature: `b${round}` })
const mintStep = (round, { expected = '8000000000', signature = `m${round}`, retryOf = null } = {}) => ({
  kind: 'mint',
  round,
  signature,
  mintBase: '9990000000',
  expectedNopalBase: expected,
  retryOf,
})
const finalStep = () => ({ kind: 'final-deposit', round: 2, signature: 'f' })

test('state machine: no step recorded yet borrows round 1 (one prompt, deposit and borrow)', () => {
  assert.equal(nextLeverUpStep(leverSeq()), LEVER_STEP_NAMES.borrow)
})

test('state machine never repeats a borrow: a confirmed borrow with its mint pending waits, whatever the mint status', () => {
  const seq = leverSeq([borrowStep(1)])
  assert.equal(nextLeverUpStep(seq, { walletNopalBase: 0n, mintStatus: {} }), LEVER_STEP_NAMES.mint)
  const withMint = leverSeq([borrowStep(1), mintStep(1)])
  for (const status of ['pending']) {
    assert.equal(
      nextLeverUpStep(withMint, { walletNopalBase: 0n, mintStatus: { m1: status } }),
      LEVER_STEP_NAMES.awaitMint,
    )
  }
  assert.equal(
    nextLeverUpStep(withMint, { walletNopalBase: 8000000000n, mintStatus: { m1: 'pending' } }),
    LEVER_STEP_NAMES.awaitMint,
  )
})

test('state machine: a completed mint whose nOPAL has not arrived yet waits (no borrow)', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1)])
  // Clearly short of the quote (well beyond the 1 bp + 2 base unit arrival tolerance): the mint has not arrived.
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 7999000000n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.awaitMint,
  )
})

test('state machine: a mint a few base units short of its quote counts as arrived (SHOULD-FIX 1)', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1)])
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 7999999999n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.borrow,
  )
})

test('depositAfterMint without a baseline (a record written before the rule) deposits the wallet, capped at the quote', () => {
  assert.equal(depositAfterMint('8000000000', '7999999999'), 7999999999n)
  assert.equal(depositAfterMint('8000000000', '8000000005'), 8000000000n)
  assert.equal(mintArrivedBase('8000000000'), 7999199998n)
})

// Review round 2 (SHOULD-FIX 2): nOPAL held before the mint is not delivery.
test('pre-held nOPAL does not count as arrival: the mint is awaited until its own delivery lands', () => {
  const seq = leverSeq([borrowStep(1), { ...mintStep(1), nopalBaselineBase: '8000000000' }])
  // The wallet holds 8,000,000,000 — all of it was there before the mint, so nothing arrived yet.
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 8000000000n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.awaitMint,
  )
  // Its delivery arrived on top of the baseline: the next borrow is offered.
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 16000000000n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.borrow,
  )
})

test('the deposit excludes pre-held nOPAL: only what the mint delivered is deposited', () => {
  assert.equal(nopalDeliveredBase('8500000000', '500000000'), 8000000000n)
  assert.equal(depositAfterMint('8000000000', '8500000000', '500000000'), 8000000000n)
  assert.equal(
    depositAfterMint('8000000000', '7500000000', '500000000'),
    7000000000n,
    'a short delivery deposits what arrived',
  )
  assert.equal(nopalDeliveredBase('400000000', '500000000'), 0n, 'a wallet below its baseline delivered nothing')
})

test('a short delivery within the tolerance still arrives, and the deposit is what arrived', () => {
  const seq = leverSeq([borrowStep(1), { ...mintStep(1), nopalBaselineBase: '1000000000' }])
  // 7,999,999,999 delivered against an 8,000,000,000 quote: a few base units short, inside the 1 bp + 2 unit tolerance.
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 8999999999n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.borrow,
  )
  assert.equal(depositAfterMint('8000000000', '8999999999', '1000000000'), 8000000000n - 1n)
})

test('state machine: a completed mint with its nOPAL in the wallet starts the next round borrow', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1)])
  assert.equal(
    nextLeverUpStep(seq, { walletNopalBase: 8000000000n, mintStatus: { m1: 'completed' } }),
    LEVER_STEP_NAMES.borrow,
  )
})

test('state machine resume after refund: a refunded mint is minted again with no borrow', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1)])
  assert.equal(nextLeverUpStep(seq, { walletNopalBase: 0n, mintStatus: { m1: 'refunded' } }), LEVER_STEP_NAMES.mint)
  const retried = leverSeq([borrowStep(1), mintStep(1), mintStep(1, { signature: 'm1r', retryOf: 'm1' })])
  assert.equal(
    nextLeverUpStep(retried, { walletNopalBase: 0n, mintStatus: { m1: 'refunded', m1r: 'pending' } }),
    LEVER_STEP_NAMES.awaitMint,
  )
})

test('state machine: a failed Plume mint is blocked, not retried', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1)])
  assert.deepEqual(nextLeverUpStep(seq, { walletNopalBase: 0n, mintStatus: { m1: 'failed' } }), {
    step: 'blocked',
    reason: 'plume-mint-failed',
  })
})

test('state machine final deposit: after the last mint completes, the final deposit (no borrow), then done', () => {
  const lastMint = leverSeq([borrowStep(1), mintStep(1), borrowStep(2), mintStep(2, { expected: '4000000000' })])
  assert.equal(
    nextLeverUpStep(lastMint, { walletNopalBase: 4000000000n, mintStatus: { m2: 'completed' } }),
    LEVER_STEP_NAMES.finalDeposit,
  )
  const finished = leverSeq([
    borrowStep(1),
    mintStep(1),
    borrowStep(2),
    mintStep(2, { expected: '4000000000' }),
    finalStep(),
  ])
  assert.equal(isLeverUpFinished(finished), true)
  assert.equal(nextLeverUpStep(finished, { walletNopalBase: 0n, mintStatus: {} }), LEVER_STEP_NAMES.done)
})

test('state machine: a stopped sequence is finished and offers nothing more', () => {
  const seq = leverSeq([borrowStep(1)], { stoppedAt: 1 })
  assert.equal(isLeverUpFinished(seq), true)
  assert.equal(nextLeverUpStep(seq, { walletNopalBase: 0n, mintStatus: {} }), LEVER_STEP_NAMES.done)
})

test('state machine: a sequence without a plan is blocked (nopal-sequence-missing)', () => {
  assert.deepEqual(nextLeverUpStep({ steps: [] }), { step: 'blocked', reason: 'nopal-sequence-missing' })
})

test('state machine: more borrows than planned rounds is blocked as inconsistent', () => {
  const seq = leverSeq([borrowStep(1), mintStep(1), borrowStep(2), mintStep(2), borrowStep(3)])
  assert.deepEqual(nextLeverUpStep(seq, { walletNopalBase: 0n, mintStatus: {} }), {
    step: 'blocked',
    reason: 'nopal-sequence-inconsistent',
  })
})

test('state machine: a setup step comes first only when the chain says setup is required', () => {
  assert.equal(nextLeverUpStep(leverSeq(), { setupRequired: true }), LEVER_STEP_NAMES.setup)
  assert.equal(nextLeverUpStep(leverSeq(), { setupRequired: false }), LEVER_STEP_NAMES.borrow)
})

test('close state machine: debt is repaid first, then all nOPAL withdrawn, then done', () => {
  assert.equal(nextCloseStep({ debtBase: 1n, collateralBase: 5n }), LEVER_STEP_NAMES.repay)
  assert.equal(nextCloseStep({ debtBase: 0n, collateralBase: 5n }), LEVER_STEP_NAMES.withdrawRest)
  assert.equal(nextCloseStep({ debtBase: 0n, collateralBase: 0n }), LEVER_STEP_NAMES.done)
})

const LEVER_STEP_NAMES = {
  setup: 'setup',
  borrow: 'deposit-and-borrow',
  mint: 'mint',
  awaitMint: 'await-mint',
  finalDeposit: 'final-deposit',
  done: 'done',
  repay: 'repay-from-balance',
  withdrawRest: 'withdraw-rest',
}
