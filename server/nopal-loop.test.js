import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { PlumeError, PlumeRefusedError, PlumeUnavailableError, quoteMint } from './plume.js'
import { createNopalLoopStore } from './nopal-loop-store.js'
import { DefiniteSendRefusal } from './send-safety.js'
import { plumeFeeAmount, USDC } from './fee-transfer.js'
import {
  NOPAL_LOOP,
  NOPAL_MAX_LEVERAGE,
  NopalRoundError,
  NopalSettingError,
  checkBorrowRound,
  checkFinalDeposit,
  checkRepay,
  checkWithdrawRest,
  decimalOf,
  issueStepIntent,
  nextPromptOf,
  nextStep,
  parseNopalLoopSettings,
  plumeMintRate,
  previewNopalLoop,
  reconcilePending,
  sequenceView,
  readNopalYield,
  reserveRoundBorrow,
  sendStep,
  startLeverUp,
  targetLtvOf,
  toBaseUnits,
  trackedDebtUsdc,
} from './nopal-loop.js'
import { UserError } from './tx.js'
import { relayRefusal } from './relay.js'
import { createPlumeIntentStore, transactionMessageBytesFromBase64 } from './tx-intent.js'
import { planLeverUp } from '../shared/nopal-rounds.js'
import { calculateCarryPct } from '../shared/loop-policy.js'
import { TOKENS } from '../shared/config.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000
// Market history points carry seconds (snapshot.js blockTime), so the history tests use seconds too.
const DAY_S = 86_400
const NOW_S = NOW / 1000
const ENV = { PLUME_NEST_API: 'https://nest.example/v1' }
const quoteFixture = JSON.parse(
  readFileSync(new URL('../tests/fixtures/plume-nest-mint-quote.json', import.meta.url), 'utf8'),
).body.data
const MARKET = {
  collateralPriceUsd: '1.125213',
  fundingPriceUsd: 1.12,
  maxLtvPct: 75,
  liquidationLtvPct: 85,
  capacityUsdc: 1_000_000,
  borrowedUsdc: 10_507_437.49,
  borrowFeeRatio: '0',
  borrowAprPct: 2,
  collateralSupplyAprPct: 0,
  depositRoomNopal: '20000000',
  snapshotUpdatedAt: NOW,
}

// In-memory storage that records every write, so a preview that writes anything is caught.
function memoryStorage(initial = null) {
  const files = new Map(initial ? [['nopal-loop/sequences.json', initial]] : [])
  const writes = []
  return {
    writes,
    files,
    read: async (path) => files.get(path) ?? null,
    write: async (path, body) => {
      writes.push(path)
      files.set(path, body)
    },
  }
}

function harness({
  market = MARKET,
  quote = async () => ({ ...quoteFixture }),
  obligations = [],
  trackedDebt = '0',
  reservations = [],
  yieldOf = async () => ({ apy: 11.07, source: 'env' }),
} = {}) {
  const storage = memoryStorage(JSON.stringify({ version: 1, obligations, reservations, sequences: {} }))
  const quotes = []
  const store = createNopalLoopStore({ storage })
  return {
    storage,
    quotes,
    deps: {
      readMarket: async () => market,
      quote: async (request, opts) => {
        quotes.push(request)
        return quote(request, opts)
      },
      store,
      tracked: async () => trackedDebt,
      yieldOf,
    },
  }
}
const preview = (fundingAmount, leverage, options = {}, env = ENV) =>
  previewNopalLoop({ fundingAmount, leverage, env, now: NOW, deps: options.deps ?? harness(options).deps })

test('settings default to 100,000 USDC of debt, 5 USDC minimum round and 10 bps, and invalid values are refused', () => {
  assert.deepEqual(parseNopalLoopSettings({}), { maxDebtUsdc: '100000', minRoundUsdc: '5', plumeFeeBps: 10 })
  assert.equal(parseNopalLoopSettings({ NOPAL_LOOP_MAX_DEBT: ' 50000.5 ' }).maxDebtUsdc, '50000.5')
  assert.throws(() => parseNopalLoopSettings({ NOPAL_LOOP_MAX_DEBT: 'lots' }), NopalSettingError)
  assert.throws(() => parseNopalLoopSettings({ NOPAL_LOOP_MAX_DEBT: '0' }), /NOPAL_LOOP_MAX_DEBT/)
  assert.throws(() => parseNopalLoopSettings({ NOPAL_MIN_ROUND_USDC: '-5' }), /NOPAL_MIN_ROUND_USDC/)
  assert.throws(() => parseNopalLoopSettings({ NOPAL_MIN_ROUND_USDC: '0.0000001' }), /NOPAL_MIN_ROUND_USDC/)
  assert.throws(() => parseNopalLoopSettings({ PLUME_FEE_BPS: '101' }), /PLUME_FEE_BPS/)
})

test('1,000 nOPAL at 3x: rounds, prompts, time, fees and room; every round within 66.7% LTV; nothing written', async () => {
  const harnessed = harness()
  const result = await preview('1000', 3, { deps: harnessed.deps })
  assert.equal(result.available, true)
  assert.deepEqual(result.refusals, [])
  assert.equal(result.plume.rateUsdcPerNopal, '1.125213')
  const { plan } = result
  assert.ok(plan.roundCount >= 2)
  assert.equal(plan.prompts, 2 * plan.roundCount + 1)
  for (const round of plan.rounds) assert.ok(round.ltvAfterPct <= 66.7)
  assert.ok(plan.leverageReached >= 2.8 && plan.leverageReached <= 3, `leverage ${plan.leverageReached}`)
  assert.equal(plan.limit, 'nopal-min-round')
  assert.ok(plan.expectedMinutes >= plan.roundCount)
  assert.equal(result.fees.nysaBps, 10)
  assert.equal(result.fees.plumeCctpBps, 1)
  assert.ok(Number(result.fees.nysaFeeUsdc) > 0 && Number(result.fees.plumeCctpUsdc) > 0)
  assert.equal(result.room.roomUsdc, '100000.000000')
  assert.deepEqual(harnessed.storage.writes, [], 'a preview writes nothing to the store')
  assert.equal(harnessed.quotes.length, 1, 'one Plume quote for the rate and fee model')
  assert.equal(harnessed.quotes[0].rawAmountUsdc, '10000000')
  assert.equal(harnessed.quotes[0].finality, 'fast')
})

test('the preview plan equals the pure planner for the same inputs', async () => {
  const result = await preview('1000', 3)
  const direct = planLeverUp({
    equity: '1000',
    price: '1.125213',
    targetLeverage: 3,
    maxLtv: 0.75,
    capacity: '1000000',
    debtRoom: '100000',
    minRound: '5',
    plumeFeeBps: 10,
    mintRate: '1.125213',
    needsSetup: false,
    borrowFeeRatio: '0',
    depositRoom: '20000000',
  })
  assert.deepEqual(result.plan, direct)
})

test('leverage above 3x is refused with leverage-cap, before any Plume call', async () => {
  const h = harness()
  const result = await previewNopalLoop({ fundingAmount: '1000', leverage: 3.5, env: ENV, now: NOW, deps: h.deps })
  assert.equal(result.available, false)
  assert.equal(result.refusals[0].code, 'leverage-cap')
  assert.equal(result.plan, null)
  assert.equal(h.quotes.length, 0)
  assert.equal(NOPAL_MAX_LEVERAGE, 3)
})

test('funding above LOOP_MAX_FUNDING gives the existing funding-cap error', async () => {
  await assert.rejects(
    previewNopalLoop({
      fundingAmount: '1000',
      leverage: 3,
      env: { ...ENV, LOOP_MAX_FUNDING: '500' },
      now: NOW,
      deps: harness().deps,
    }),
    (error) => error instanceof UserError && error.message === 'Loops are capped at $500 during the beta.',
  )
})

test('reserve capacity below the planned debt: total borrow = capacity, reason reserve-utilization', async () => {
  const result = await preview('1000', 3, { market: { ...MARKET, capacityUsdc: 500 } })
  assert.ok(Number(result.plan.totalBorrowUsdc) <= 500 && Number(result.plan.totalBorrowUsdc) > 499.999)
  assert.equal(result.plan.limit, 'reserve-utilization')
  assert.equal(result.caps.find((c) => c.code === 'reserve-utilization').binding, true)
  assert.equal(result.available, true)
})

test('total debt: 90,000 tracked + 5,000 reserved leaves 5,000 of room and a larger plan is cut to it', async () => {
  const obligations = [{ wallet: 'wallet-b', obligation: 'obl1', market: 'sol-nopal-usdc' }]
  const reservations = [{ id: 'intent-1', wallet: 'wallet-b', amountUsdc: '5000', expiresAt: NOW + 60_000 }]
  const result = await preview('9000', 3, { obligations, reservations, trackedDebt: '90000' })
  assert.equal(result.room.trackedDebtUsdc, '90000.000000')
  assert.equal(result.room.reservedUsdc, '5000.000000')
  assert.equal(result.room.roomUsdc, '5000.000000')
  assert.equal(result.plan.limit, 'nopal-debt-cap')
  assert.ok(Number(result.plan.totalBorrowUsdc) <= 5000 && Number(result.plan.totalBorrowUsdc) > 4999)
  assert.equal(result.caps.find((c) => c.code === 'nopal-debt-cap').binding, true)
})

test('an expired reservation does not reduce the room', async () => {
  const reservations = [{ id: 'old', wallet: 'w', amountUsdc: '5000', expiresAt: NOW - 1 }]
  const result = await preview('1000', 3, { reservations, trackedDebt: '0' })
  assert.equal(result.room.reservedUsdc, '0.000000')
  assert.equal(result.room.roomUsdc, '100000.000000')
})

test('the carry is strategy.js carryStatus: supply APR plus the native yield, minus the borrow APR on the debt', async () => {
  const result = await preview('1000', 3, { market: { ...MARKET, collateralSupplyAprPct: 0.5, borrowAprPct: 4 } })
  assert.equal(
    result.carry.estimatedCarryPct,
    calculateCarryPct({ equity: '1', leverage: '3', collateralYieldPct: '11.57', borrowCostPct: '4' }),
  )
  assert.equal(result.carry.collateralSupplyAprPct, 0.5)
  assert.equal(result.carry.liabilityBorrowAprPct, 4)
  assert.equal(result.carry.assumptions.collateralNativeApySource, 'env')
})

test('a null yield (no week of price history and no NOPAL_APY) is refused with carry-unavailable, before any Plume call', async () => {
  const h = harness({ yieldOf: async () => null })
  const result = await previewNopalLoop({ fundingAmount: '1000', leverage: 3, env: ENV, now: NOW, deps: h.deps })
  assert.equal(result.available, false)
  assert.equal(result.refusals[0].code, 'carry-unavailable')
  assert.equal(result.plan, null)
  assert.equal(h.quotes.length, 0)
})

test('no NOPAL_APY and a short price history: the yield is missing and the preview refuses', async () => {
  const points = Array.from({ length: 3 }, (_, i) => ({ ts: NOW_S - (3 - i) * DAY_S, price: 1 + i * 0.0003 }))
  const history = JSON.stringify({ tokens: { nusghtnbEsKDW9xKfj2sUwHRrkkot9k8khtsVncQHsH: { points } } })
  const readFile = async () => history
  assert.equal(await readNopalYield({ env: {}, readFile }), null)
  const h = harness({ yieldOf: () => readNopalYield({ env: {}, readFile }) })
  const result = await previewNopalLoop({ fundingAmount: '1000', leverage: 3, env: ENV, now: NOW, deps: h.deps })
  assert.equal(result.available, false)
  assert.equal(result.refusals[0].code, 'carry-unavailable')
  assert.equal(result.carry, null)
  assert.equal(h.quotes.length, 0)
})

test('a missing supply APR for nOPAL is refused with carry-unavailable', async () => {
  const result = await preview('1000', 3, { market: { ...MARKET, collateralSupplyAprPct: null } })
  assert.equal(result.refusals[0].code, 'carry-unavailable')
  assert.equal(result.plan, null)
})

test('carry below zero needs the existing acknowledgement; positive carry does not', async () => {
  const negative = await preview('1000', 3, {
    market: { ...MARKET, borrowAprPct: 20 },
    yieldOf: async () => ({ apy: 5, source: 'env' }),
  })
  assert.equal(negative.carry.requiresAcknowledgement, true)
  assert.ok(negative.carry.estimatedCarryPct < 0)
  const positive = await preview('1000', 3, {
    market: { ...MARKET, borrowAprPct: 2 },
    yieldOf: async () => ({ apy: 11.07, source: 'env' }),
  })
  assert.equal(positive.carry.requiresAcknowledgement, false)
  assert.ok(positive.carry.estimatedCarryPct > 0)
})

test('nOPAL deposit room (FR-05): the plan never holds more than the room and caps name nopal-deposit-cap', async () => {
  const result = await preview('200', 3, { market: { ...MARKET, depositRoomNopal: '500' } })
  assert.equal(result.plan.limit, 'nopal-deposit-cap')
  assert.ok(Number(result.plan.totalCollateralNopal) <= 500, `collateral ${result.plan.totalCollateralNopal}`)
  assert.equal(result.caps.find((c) => c.code === 'nopal-deposit-cap').limitNopal, '500.000000')
  assert.equal(result.caps.find((c) => c.code === 'nopal-deposit-cap').binding, true)
  assert.equal(result.reserve.depositRoomNopal, '500.000000')
})

test('funding above the nOPAL deposit room is refused with nopal-deposit-cap', async () => {
  const result = await preview('1000', 3, { market: { ...MARKET, depositRoomNopal: '500' } })
  assert.equal(result.available, false)
  assert.equal(result.refusals[0].code, 'nopal-deposit-cap')
  assert.equal(result.plan.roundCount, 0)
})

test('LOOP_MAX_FUNDING is listed in the caps with its dollar limit', async () => {
  const result = await previewNopalLoop({
    fundingAmount: '1000',
    leverage: 3,
    env: { ...ENV, LOOP_MAX_FUNDING: '5000' },
    now: NOW,
    deps: harness().deps,
  })
  const cap = result.caps.find((c) => c.code === 'loop-max-funding')
  assert.equal(cap.limitUsd, 5000)
  assert.equal(cap.binding, false)
})

test('bad funding amount and leverage throw UserError, as routes/loop.js does', async () => {
  const deps = harness().deps
  await assert.rejects(previewNopalLoop({ fundingAmount: 'abc', leverage: 3, env: ENV, now: NOW, deps }), UserError)
  await assert.rejects(previewNopalLoop({ fundingAmount: '0', leverage: 3, env: ENV, now: NOW, deps }), UserError)
  await assert.rejects(previewNopalLoop({ fundingAmount: '1', leverage: 0.5, env: ENV, now: NOW, deps }), UserError)
  await assert.rejects(previewNopalLoop({ fundingAmount: '1', leverage: 'x', env: ENV, now: NOW, deps }), UserError)
})

test('each setting that is invalid fails with its reason: PLUME_FEE_BPS as plume-fee-config, the others as nopal-setting', () => {
  assert.throws(
    () => parseNopalLoopSettings({ PLUME_FEE_BPS: '101' }),
    (e) => e instanceof NopalSettingError && e.reason === 'plume-fee-config',
  )
  assert.throws(
    () => parseNopalLoopSettings({ PLUME_FEE_BPS: '1.5' }),
    (e) => e.reason === 'plume-fee-config',
  )
  assert.throws(
    () => parseNopalLoopSettings({ NOPAL_LOOP_MAX_DEBT: 'lots' }),
    (e) => e.reason === 'nopal-setting',
  )
  assert.throws(
    () => parseNopalLoopSettings({ NOPAL_MIN_ROUND_USDC: '0' }),
    (e) => e.reason === 'nopal-setting',
  )
  assert.deepEqual(parseNopalLoopSettings({ PLUME_FEE_BPS: ' 25 ' }).plumeFeeBps, 25)
})

test('an invalid nopal setting error names the setting and does not echo the value set (public response)', () => {
  for (const [env, name, value] of [
    [{ NOPAL_LOOP_MAX_DEBT: 'lots' }, 'NOPAL_LOOP_MAX_DEBT', 'lots'],
    [{ NOPAL_MIN_ROUND_USDC: '-5' }, 'NOPAL_MIN_ROUND_USDC', '-5'],
  ]) {
    assert.throws(
      () => parseNopalLoopSettings(env),
      (e) =>
        e instanceof NopalSettingError &&
        e.reason === 'nopal-setting' &&
        e.message.includes(name) &&
        !e.message.includes(value),
    )
  }
})

test('a Plume quote with shares other than 6 decimals is refused (plume-schema), as the fee model assumes 6', async () => {
  await assert.rejects(
    plumeMintRate({ quote: async () => ({ ...quoteFixture, shareDecimals: 9 }), env: ENV }),
    (error) => error instanceof PlumeError && error.reason === 'plume-schema',
  )
  const result = await preview('1000', 3, { quote: async () => ({ ...quoteFixture, shareDecimals: 9 }) })
  assert.equal(result.refusals[0].code, 'plume-schema')
})

test('an obligation that cannot be loaded counts as no debt; a loaded one counts its USDC borrow', async () => {
  const options = { market: {}, debtAddress: TOKENS['svm-usdc'].mint, debtDecimals: 6, now: NOW }
  const loaded = { getBorrowByReserve: () => ({ amount: '2500000' }) }
  assert.equal(await trackedDebtUsdc([{ obligation: 'gone' }], { ...options, load: async () => null }), '0')
  assert.equal(
    await trackedDebtUsdc([{ obligation: 'a' }, { obligation: 'gone' }], {
      ...options,
      load: async (_market, obligation) => (obligation === 'a' ? loaded : null),
    }),
    '2.5',
  )
})

test('Plume unavailable (PLUME_NEST_API unset): refused with plume-unavailable, no plan, no fetch', async () => {
  const h = harness()
  // The real Nest client: with PLUME_NEST_API unset it refuses before any fetch.
  h.deps.quote = (request, opts) => quoteMint(request, { ...opts, env: {} })
  const result = await previewNopalLoop({ fundingAmount: '1000', leverage: 3, env: {}, now: NOW, deps: h.deps })
  assert.equal(result.available, false)
  assert.equal(result.refusals[0].code, 'plume-unavailable')
  assert.equal(result.plan, null)
})

test('Plume busy and a fee model Nysa does not use are refused with their reason codes', async () => {
  const busy = await preview('1000', 3, {
    quote: async () => {
      throw new PlumeUnavailableError('Plume is busy right now.', 'plume-busy')
    },
  })
  assert.equal(busy.refusals[0].code, 'plume-busy')
  const fees = await preview('1000', 3, { quote: async () => ({ ...quoteFixture, cctpFeeAmount: '0' }) })
  assert.equal(fees.refusals[0].code, 'plume-fee-config')
  assert.equal(fees.plan, null)
  const token = await preview('1000', 3, {
    quote: async () => ({ ...quoteFixture, shareTokenAddress: 'So11111111111111111111111111111111111111112' }),
  })
  assert.equal(token.refusals[0].code, 'plume-schema')
})

test('a first borrow below the minimum round is refused with nopal-min-round', async () => {
  const result = await preview('1', 3)
  assert.equal(result.available, false)
  assert.equal(result.plan.roundCount, 0)
  assert.equal(result.refusals[0].code, 'nopal-min-round')
})

test('the minimum round can be set from NOPAL_MIN_ROUND_USDC', async () => {
  const h = harness()
  const result = await previewNopalLoop({
    fundingAmount: '1000',
    leverage: 3,
    env: { ...ENV, NOPAL_MIN_ROUND_USDC: '30' },
    now: NOW,
    deps: h.deps,
  })
  assert.equal(result.caps.find((c) => c.code === 'nopal-min-round').limitUsdc, '30.000000')
  assert.ok(result.plan.rounds.every((round) => Number(round.borrowUsdc) >= 30))
})

test('the collateral yield falls back to NOPAL_APY, and is absent without either', async () => {
  const fromEnv = await readNopalYield({ env: { NOPAL_APY: '11.07' }, readFile: async () => null })
  assert.deepEqual(fromEnv, { apy: 11.07, source: 'env' })
  assert.equal(await readNopalYield({ env: {}, readFile: async () => null }), null)
  const points = Array.from({ length: 40 }, (_, i) => ({ ts: NOW_S - (40 - i) * DAY_S, price: 1 + i * 0.0003 }))
  const history = JSON.stringify({ tokens: { nusghtnbEsKDW9xKfj2sUwHRrkkot9k8khtsVncQHsH: { points } } })
  const measured = await readNopalYield({ env: { NOPAL_APY: '1' }, readFile: async () => history })
  assert.equal(measured.source, 'price')
})

// ---- Rounds (plan Phase 5): round checks, reservations, the step flow and the start refusals ---------------------------

const NOPAL_MINT = TOKENS[NOPAL_LOOP.collateral].mint
const USDC_ATA = 'UsdcAtaTestWallet1111111111111111111111'
const NOPAL_ATA = 'NopalAtaTestWallet11111111111111111111111'
const FEE_ACCOUNT = 'FeeAccountTest111111111111111111111111111'
const POSITION = { usdcAccount: USDC_ATA, nopalAccount: NOPAL_ATA, debtBase: 0n, collateralBase: 0n }
const PRICE = '1.125213'
const BORROW_10K = 10_000_000_000n // 10,000 USDC
const DEPOSIT_1K = 1_000_000_000n // 1,000 nOPAL

test('the Nysa fee is on the gross borrow (FR-13): 10,000 USDC at 10 bps is a 10 USDC fee', () => {
  assert.equal(plumeFeeAmount(BORROW_10K, 10).toString(), '10000000')
})

test('a 10,000 USDC round: the fee account gets +10, the wallet +9,990 (the mint), the nOPAL leaves the wallet', () => {
  // 10,000 USDC at the 66.67% target needs about 13,334 nOPAL of collateral: 13,400 nOPAL here.
  const deposit = 13_400_000_000n
  const feeBase = plumeFeeAmount(BORROW_10K, 10)
  const tokenDeltas = [
    { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '9990000000' },
    { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '-13400000000' },
    { account: FEE_ACCOUNT, mint: USDC.mint, deltaBaseUnits: '10000000' },
  ]
  const { ltv } = checkBorrowRound({
    tokenDeltas,
    position: POSITION,
    feeAccount: FEE_ACCOUNT,
    feeBase,
    feeBps: 10,
    borrowBase: BORROW_10K,
    depositBase: deposit,
    debtAddedBase: BORROW_10K,
    after: { debtBase: BORROW_10K, collateralBase: deposit },
    priceUsd: PRICE,
    leverage: 3,
  })
  assert.equal(ltv.toDecimalPlaces(3).toFixed(), '0.663')
})

test('a round whose simulated fee differs from the quoted fee is refused (plume-delta)', () => {
  const feeBase = plumeFeeAmount(BORROW_10K, 10)
  const tokenDeltas = [
    { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '9991000000' },
    { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '-1000000000' },
    { account: FEE_ACCOUNT, mint: USDC.mint, deltaBaseUnits: '9000000' },
  ]
  assert.throws(
    () =>
      checkBorrowRound({
        tokenDeltas,
        position: POSITION,
        feeAccount: FEE_ACCOUNT,
        feeBase,
        feeBps: 10,
        borrowBase: BORROW_10K,
        depositBase: DEPOSIT_1K,
        debtAddedBase: BORROW_10K,
        after: { debtBase: BORROW_10K, collateralBase: DEPOSIT_1K },
        priceUsd: PRICE,
        leverage: 3,
      }),
    (error) => error instanceof PlumeRefusedError && error.reason === 'plume-delta',
  )
})

test('the simulated debt: klend rounding of 26 base units under the borrow passes; a debt 1 USDC short is refused', () => {
  const borrowBase = 75_014_199n
  const feeBase = 0n
  const tokenDeltas = [
    { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: borrowBase.toString() },
    { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '-100000000' },
  ]
  const base = {
    tokenDeltas,
    position: POSITION,
    feeAccount: null,
    feeBase,
    feeBps: 0,
    borrowBase,
    depositBase: 100_000_000n,
    debtAddedBase: borrowBase,
    priceUsd: PRICE,
    leverage: 3,
  }
  // Live: the simulated debt was 75,014,173 for a 75,014,199 borrow.
  const rounded = checkBorrowRound({ ...base, after: { debtBase: 75_014_173n, collateralBase: 100_000_000n } })
  assert.equal(typeof rounded.ltv.toNumber(), 'number')
  assert.throws(
    () => checkBorrowRound({ ...base, after: { debtBase: borrowBase - 1_000_000n, collateralBase: 100_000_000n } }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-simulation',
  )
})

test('a round above the target LTV is refused (nopal-ltv-cap), 800 USDC on 1,000 nOPAL at 3x', () => {
  const borrowBase = 800_000_000n
  const feeBase = plumeFeeAmount(borrowBase, 10)
  const tokenDeltas = [
    { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: (borrowBase - feeBase).toString() },
    { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '-1000000000' },
    { account: FEE_ACCOUNT, mint: USDC.mint, deltaBaseUnits: feeBase.toString() },
  ]
  assert.throws(
    () =>
      checkBorrowRound({
        tokenDeltas,
        position: POSITION,
        feeAccount: FEE_ACCOUNT,
        feeBase,
        feeBps: 10,
        borrowBase,
        depositBase: DEPOSIT_1K,
        debtAddedBase: borrowBase,
        after: { debtBase: borrowBase, collateralBase: DEPOSIT_1K },
        priceUsd: PRICE,
        leverage: 3,
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-ltv-cap',
  )
})

test('the target LTV at 3x is two thirds, and base units round-trip to six decimals', () => {
  assert.equal(targetLtvOf(3).toDecimalPlaces(4).toFixed(), '0.6667')
  assert.equal(toBaseUnits('10000').toString(), '10000000000')
  assert.equal(decimalOf(10_000_000_000n), '10000.000000')
})

test('repay from balance: one transaction pays the debt with no fee, and leaves no debt', () => {
  const debt = 5_000_000_000n
  const result = checkRepay({
    tokenDeltas: [
      { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '-5000000000' },
      { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '0' },
    ],
    position: { ...POSITION, debtBase: debt },
    requestedBase: 5_000_000_001n,
    after: { debtBase: 0n },
  })
  assert.equal(result.repaidBase, debt)
  assert.throws(
    () =>
      checkRepay({
        tokenDeltas: [{ account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '-5000000000' }],
        position: { ...POSITION, debtBase: debt },
        requestedBase: 5_000_000_001n,
        after: { debtBase: 1_000_000n },
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-simulation',
  )
})

test('withdraw-rest returns all nOPAL once debt is zero, and is refused while debt is open', () => {
  const position = { ...POSITION, collateralBase: DEPOSIT_1K }
  const result = checkWithdrawRest({
    tokenDeltas: [
      { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '1000000000' },
      { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '0' },
    ],
    position,
  })
  assert.equal(result.withdrawnBase, DEPOSIT_1K)
  assert.throws(
    () => checkWithdrawRest({ tokenDeltas: [], position: { ...position, debtBase: 1n } }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-debt-open',
  )
})

test('final deposit: nOPAL only; the debt does not grow', () => {
  const result = checkFinalDeposit({
    tokenDeltas: [
      { account: USDC_ATA, mint: USDC.mint, deltaBaseUnits: '0' },
      { account: NOPAL_ATA, mint: NOPAL_MINT, deltaBaseUnits: '-1000000000' },
    ],
    position: POSITION,
    depositBase: DEPOSIT_1K,
    after: { debtBase: 0n, collateralBase: DEPOSIT_1K },
    priceUsd: PRICE,
    leverage: 3,
  })
  assert.equal(result.ltv.toFixed(), '0')
})

test('reservations: two concurrent borrows that each fit alone but not together, the second refused; release frees the room', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const ctx = { market: null, debtReserve: { address: 'DebtReserveTest' }, debt: { decimals: 6 }, now: NOW }
  const reserve = (id, now = NOW) =>
    reserveRoundBorrow({
      store,
      wallet: 'WalletA',
      ctx,
      debtAddedBase: 60_000_000_000n,
      maxDebtUsdc: '100000',
      reservationId: id,
      expiresAt: now + 45_000,
      now,
    })
  assert.equal((await reserve('r1')).ok, true)
  const second = await reserve('r2')
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'nopal-debt-cap')
  assert.equal(await store.releaseReservation('r1', NOW), true)
  assert.equal((await reserve('r3')).ok, true)
})

test('reservations expire: a reservation past its intent window no longer counts against the cap', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const ctx = { market: null, debtReserve: { address: 'DebtReserveTest' }, debt: { decimals: 6 }, now: NOW }
  const reserve = (id, now) =>
    reserveRoundBorrow({
      store,
      wallet: 'WalletA',
      ctx,
      debtAddedBase: 60_000_000_000n,
      maxDebtUsdc: '100000',
      reservationId: id,
      expiresAt: now + 45_000,
      now,
    })
  assert.equal((await reserve('r1', NOW)).ok, true)
  assert.equal((await reserve('r2', NOW + 46_000)).ok, true)
})

const FIXED_PLAN = {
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

async function sequenceWithBorrowRecorded(store, wallet, signature = 'SigBorrow1') {
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  await store.setPending({
    wallet,
    pending: {
      signature,
      reservationId: 'res1',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'b',
      intentId: 'i1',
    },
    now: NOW,
  })
  return store.completeStep({ wallet, signature, step: { kind: 'deposit-and-borrow', round: 1 }, now: NOW })
}

test('a Nest outage mid-sequence refuses the next step and records nothing; the same step resumes later', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletNestDown'
  await sequenceWithBorrowRecorded(store, wallet)
  const before = await store.sequence(wallet)
  const savedNest = process.env.PLUME_NEST_API
  delete process.env.PLUME_NEST_API // the kill switch (D7): Plume is unavailable for the mint quote
  try {
    await assert.rejects(
      () =>
        nextStep({
          wallet,
          env: {},
          intentStore: { issue: () => assert.fail('no intent is issued while Plume is unavailable') },
          store,
          now: NOW,
          deps: {
            readPosition: async () => ({ ...POSITION, walletNopalBase: 0n, walletUsdcBase: 9_990_000_000n }),
            priceOf: () => PRICE,
            mintStatus: async () => 'pending',
          },
        }),
      (error) => error instanceof PlumeUnavailableError,
    )
  } finally {
    if (savedNest !== undefined) process.env.PLUME_NEST_API = savedNest
  }
  assert.deepEqual(await store.sequence(wallet), before)
})

test('a borrow is never offered again while its mint is pending: the step is await-mint and nothing is built', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletAwait'
  await sequenceWithBorrowRecorded(store, wallet)
  // Record the mint of round 1 as confirmed on Solana: its status from Plume is pending.
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigMint1',
      reservationId: 'resM',
      record: { kind: 'mint', round: 1, mintBase: '9990000000', expectedNopalBase: '8000000000' },
      blockhash: 'b',
      intentId: 'i2',
    },
    now: NOW,
  })
  await store.completeStep({
    wallet,
    signature: 'SigMint1',
    step: { kind: 'mint', round: 1, mintBase: '9990000000', expectedNopalBase: '8000000000' },
    now: NOW,
  })
  const result = await nextStep({
    wallet,
    intentStore: { issue: () => assert.fail('nothing is built while the mint is pending') },
    store,
    now: NOW,
    deps: {
      readPosition: async () => ({ walletNopalBase: 0n, walletUsdcBase: 0n }),
      mintStatus: async () => 'pending',
    },
  })
  assert.equal(result.step, 'await-mint')
  assert.equal(result.mintStatus, 'pending')
})

async function signedRoundTransaction() {
  const signer = await generateKeyPairSigner()
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayer(signer.address, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: address('11111111111111111111111111111111'), lastValidBlockHeight: 1n },
        tx,
      ),
    (tx) =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
            accounts: [{ address: signer.address, role: AccountRole.READONLY }],
            data: Uint8Array.from([1]),
          },
        ],
        tx,
      ),
  )
  const signed = await partiallySignTransaction([signer.keyPair], compileTransaction(message))
  return { wallet: String(signer.address), tx: getBase64EncodedWireTransaction(signed) }
}

test('a step is recorded only after its transaction confirms: an unconfirmed send leaves the pending record, not a step', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const { wallet, tx } = await signedRoundTransaction()
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  // The borrow's room is reserved and issued before its send (review round 2): the send checks that room is still held.
  await store.reserveBorrow({ id: 'g1', wallet, amountUsdc: '10000', expiresAt: NOW + 45_000, now: NOW })
  await store.setReservationExpiry({ id: 'g1', expiresAt: NOW + 45_000, now: NOW })
  const intentStore = {
    peek: () => ({
      wallet,
      metadata: {
        kind: 'nopal-round',
        step: 'deposit-and-borrow',
        groupId: 'g1',
        reservationId: 'g1',
        stepCount: 0,
        record: { kind: 'deposit-and-borrow', round: 1 },
        track: { obligation: 'ObligationTest', market: 'MarketTest' },
      },
    }),
  }
  const sent = []
  const result = await sendStep({
    wallet,
    tx,
    intentId: 'intent1',
    intentStore,
    store,
    now: NOW,
    deps: {
      send: async (args) => sent.push(args),
      check: async () => ({ status: 'pending' }),
      pollMs: 1,
      timeoutMs: 5,
    },
  })
  assert.equal(result.status, 'pending')
  assert.equal(sent.length, 1)
  const unconfirmed = await store.sequence(wallet)
  assert.equal(unconfirmed.steps.length, 0)
  assert.ok(unconfirmed.pending)

  const settled = await reconcilePending({ wallet, store, now: NOW, check: async () => ({ status: 'confirmed' }) })
  assert.equal(settled.status, 'confirmed')
  const confirmed = await store.sequence(wallet)
  assert.equal(confirmed.steps.length, 1)
  assert.equal(confirmed.pending, null)
  assert.deepEqual(await store.trackedObligations(), [{ wallet, obligation: 'ObligationTest', market: 'MarketTest' }])
})

test('a transaction the relay refused is never a step, and its pending record is cleared', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const { wallet, tx } = await signedRoundTransaction()
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  const intentStore = {
    peek: () => ({
      wallet,
      metadata: { kind: 'plume-mint', step: 'mint', groupId: 'g2', stepCount: 0, record: { kind: 'mint', round: 1 } },
    }),
  }
  await assert.rejects(
    () =>
      sendStep({
        wallet,
        tx,
        intentId: 'intent2',
        intentStore,
        store,
        now: NOW,
        deps: {
          send: async () => {
            throw new DefiniteSendRefusal('The network refused the transaction in simulation, so nothing was sent.')
          },
        },
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-relay-refused',
  )
  const after = await store.sequence(wallet)
  assert.equal(after.steps.length, 0)
  assert.equal(after.pending, null)
})

test('a pending transaction whose blockhash expired and is not on chain is cleared, releasing its reservation', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletExpired'
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigGone',
      reservationId: 'resGone',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'blockhashGone',
      intentId: 'i3',
    },
    now: NOW,
  })
  const result = await reconcilePending({
    wallet,
    store,
    now: NOW,
    check: async () => ({ status: 'pending' }),
    blockhashValid: async () => false,
  })
  assert.equal(result.status, 'expired')
  assert.equal((await store.sequence(wallet)).pending, null)
})

test('start refuses the carry without acknowledgement, an open position, and a second sequence with other amounts', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const preview = async () => ({
    available: true,
    refusals: [],
    plan: {
      targetLtvPct: 66.66,
      limit: null,
      rounds: FIXED_PLAN.rounds.map((r) => ({
        index: r.index,
        borrowUsdc: decimalOf(r.borrowBase),
        nysaFeeUsdc: decimalOf(r.feeBase),
        mintUsdc: decimalOf(r.mintBase),
        debtAddedUsdc: decimalOf(r.debtAddedBase),
        nopalMinted: decimalOf(r.plannedNopalBase),
      })),
    },
    room: { roomUsdc: '100000.000000' },
    carry: { requiresAcknowledgement: true },
  })
  const free = async () => ({ debtBase: 0n, collateralBase: 0n, walletNopalBase: 2_000_000_000n })
  await assert.rejects(
    () =>
      startLeverUp({ wallet: 'WalletStart', fundingAmount: '1000', leverage: 3, store, preview, readPosition: free }),
    (error) => error instanceof NopalRoundError && error.reason === 'carry-acknowledgement-required',
  )
  const noCarry = async () => ({ ...(await preview()), carry: { requiresAcknowledgement: false } })
  const opened = async () => ({ debtBase: 1n, collateralBase: 1n, walletNopalBase: 0n })
  await assert.rejects(
    () =>
      startLeverUp({
        wallet: 'WalletStart',
        fundingAmount: '1000',
        leverage: 3,
        store,
        preview: noCarry,
        readPosition: opened,
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-position-open',
  )
  const started = await startLeverUp({
    wallet: 'WalletStart',
    fundingAmount: '1000',
    leverage: 3,
    store,
    preview: noCarry,
    readPosition: free,
    now: NOW,
  })
  assert.equal(started.resumed, false)
  const resumed = await startLeverUp({
    wallet: 'WalletStart',
    fundingAmount: '1000',
    leverage: 3,
    store,
    preview: noCarry,
    readPosition: free,
    now: NOW,
  })
  assert.equal(resumed.resumed, true)
  await assert.rejects(
    () =>
      startLeverUp({
        wallet: 'WalletStart',
        fundingAmount: '2000',
        leverage: 3,
        store,
        preview: noCarry,
        readPosition: free,
        now: NOW,
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-sequence-active',
  )
})

test('a pending step survives a restart: the same store file reloads the sequence and the pending record', async () => {
  const storage = memoryStorage()
  const first = createNopalLoopStore({ storage })
  const wallet = 'WalletRestart'
  await first.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  await first.setPending({
    wallet,
    pending: {
      signature: 'SigRestart',
      reservationId: 'resR',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'b',
      intentId: 'i4',
    },
    now: NOW,
  })
  const second = createNopalLoopStore({ storage })
  assert.equal((await second.sequence(wallet)).pending.signature, 'SigRestart')
  await second.completeStep({
    wallet,
    signature: 'SigRestart',
    step: { kind: 'deposit-and-borrow', round: 1 },
    now: NOW,
  })
  const third = createNopalLoopStore({ storage })
  assert.equal((await third.sequence(wallet)).steps.length, 1)
  assert.equal((await third.sequence(wallet)).pending, null)
})

// MUST-FIX 1: a rounds step's intent notes its wallet as built, so the real relay (relayRefusal) reads the signed step.
test('a rounds step intent notes its wallet built: the real relayRefusal then accepts the signed step', async () => {
  const { wallet, tx } = await signedRoundTransaction()
  const intentStore = createPlumeIntentStore({ ttlMs: 90_000, now: () => NOW, idFactory: () => 'round-intent-1' })
  const approvedProgramIds = ['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr']
  const relay = (intentId) =>
    relayRefusal(tx, wallet, {
      approvedProgramIds,
      intentStore,
      intentId,
      requireIntent: true,
      intentKind: 'nopal-round',
    })
  assert.equal(await relay('round-intent-1'), 'Unknown transaction, please try again', 'an unbuilt wallet is refused')
  const intent = issueStepIntent(intentStore, {
    wallet,
    messageBytes: transactionMessageBytesFromBase64(tx),
    metadata: {
      kind: 'nopal-round',
      groupId: 'group-1',
      step: 'deposit-and-borrow',
      round: 1,
      amountBaseUnits: '10000000000',
      stepCount: 0,
      reservationId: 'group-1',
      record: { kind: 'deposit-and-borrow', round: 1 },
    },
    expiresAt: NOW + 45_000,
  })
  assert.equal(await relay(intent.id), null, 'the built wallet and its intent relay the step: no refusal')
})

// Review round 2 (SHOULD-FIX 1): after issue the room lasts exactly until the intent's expiry, even when the build ran long.
test('a long build: after issue the reservation expires exactly at the intent expiry', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const ctx = { market: null, debtReserve: { address: 'DebtReserveLong' }, debt: { decimals: 6 }, now: NOW }
  const reserved = await reserveRoundBorrow({
    store,
    wallet: 'WalletLong',
    ctx,
    debtAddedBase: 60_000_000_000n,
    maxDebtUsdc: '100000',
    reservationId: 'long',
    expiresAt: NOW + 10 * 60_000,
    now: NOW,
  })
  assert.equal(reserved.ok, true)
  // The build ran 120 s; the intent is issued now with a 45 s signing window, which lowers the build window to it.
  const issuedAt = NOW + 120_000
  const intentExpiresAt = issuedAt + 45_000
  assert.equal(await store.setReservationExpiry({ id: 'long', expiresAt: intentExpiresAt, now: issuedAt }), true)
  assert.equal((await store.liveReservations(intentExpiresAt - 1)).length, 1, 'live until the intent expires')
  assert.equal((await store.liveReservations(intentExpiresAt)).length, 0, 'released exactly at the intent expiry')
})

// Review round 2 (SHOULD-FIX 1): a reject-and-retry of the same wallet leaves one live reservation, not two.
test('reject-and-retry: a wallet re-reserving drops its issued reservation that no pending send refers to', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const ctx = { market: null, debtReserve: { address: 'DebtReserveRetry' }, debt: { decimals: 6 }, now: NOW }
  const reserve = (id, now) =>
    reserveRoundBorrow({
      store,
      wallet: 'WalletRetry',
      ctx,
      debtAddedBase: 30_000_000_000n,
      maxDebtUsdc: '100000',
      reservationId: id,
      expiresAt: now + 10 * 60_000,
      now,
    })
  assert.equal((await reserve('first', NOW)).ok, true)
  await store.setReservationExpiry({ id: 'first', expiresAt: NOW + 45_000, now: NOW })
  // The user did not sign the first intent; the retry builds again within its window.
  const retry = await reserve('second', NOW + 10_000)
  assert.equal(retry.ok, true, 'the superseded room is not counted against the retry')
  const live = await store.liveReservations(NOW + 10_000)
  assert.deepEqual(
    live.map((r) => r.id),
    ['second'],
  )
})

// Review round 2 (SHOULD-FIX 1): an issued reservation that a pending send refers to is kept, even by a newer build.
test('a reservation a pending send refers to is kept when the same wallet builds again', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletKept'
  const ctx = { market: null, debtReserve: { address: 'DebtReserveKept' }, debt: { decimals: 6 }, now: NOW }
  const reserve = (id, now) =>
    reserveRoundBorrow({
      store,
      wallet,
      ctx,
      debtAddedBase: 30_000_000_000n,
      maxDebtUsdc: '100000',
      reservationId: id,
      expiresAt: now + 10 * 60_000,
      now,
    })
  assert.equal((await reserve('sent', NOW)).ok, true)
  await store.setReservationExpiry({ id: 'sent', expiresAt: NOW + 45_000, now: NOW })
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigKept2',
      reservationId: 'sent',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'bk',
      intentId: 'ik2',
    },
    now: NOW,
  })
  assert.equal((await reserve('next', NOW + 20_000)).ok, true)
  const live = (await store.liveReservations(NOW + 20_000)).map((r) => r.id).sort()
  assert.deepEqual(live, ['next', 'sent'], 'the pending reservation stays live beside the new one')
})

// Review round 2 (SHOULD-FIX 1): a send whose room was superseded or lapsed is refused before anything is recorded.
test('a send whose reservation was superseded is refused nopal-intent-superseded and records nothing', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const { wallet: signer, tx } = await signedRoundTransaction()
  await store.startSequence({ wallet: signer, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  const intentStore = createPlumeIntentStore({ ttlMs: 90_000, now: () => NOW, idFactory: () => 'superseded-1' })
  const intent = issueStepIntent(intentStore, {
    wallet: signer,
    messageBytes: transactionMessageBytesFromBase64(tx),
    metadata: {
      kind: 'nopal-round',
      groupId: 'gone',
      step: 'deposit-and-borrow',
      round: 1,
      amountBaseUnits: '10000000000',
      stepCount: 0,
      reservationId: 'gone',
      record: { kind: 'deposit-and-borrow', round: 1 },
    },
    expiresAt: NOW + 45_000,
  })
  await assert.rejects(
    sendStep({
      wallet: signer,
      tx,
      intentId: intent.id,
      intentStore,
      now: NOW,
      store,
      deps: {
        send: async () => {
          assert.fail('nothing is sent')
        },
      },
    }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-intent-superseded' && error.status === 409,
  )
  assert.equal((await store.sequence(signer))?.pending ?? null, null, 'no pending record was written')
})

// Review round 3 (SHOULD-FIX): the room check and the pending write are one queued operation. A same-wallet borrow reserved
// between them would supersede the issued room; the send must be refused and nothing may be pending.
test('a same-wallet reserveBorrow queued between the room check and the pending write cannot leave a send without room', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const { wallet: signer, tx } = await signedRoundTransaction()
  await store.startSequence({ wallet: signer, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  await store.reserveBorrow({ id: 'g1', wallet: signer, amountUsdc: '10000', expiresAt: NOW + 45_000, now: NOW })
  await store.setReservationExpiry({ id: 'g1', expiresAt: NOW + 45_000, now: NOW })
  const intentStore = createPlumeIntentStore({ ttlMs: 90_000, now: () => NOW, idFactory: () => 'race-1' })
  const intent = issueStepIntent(intentStore, {
    wallet: signer,
    messageBytes: transactionMessageBytesFromBase64(tx),
    metadata: {
      kind: 'nopal-round',
      groupId: 'g1',
      step: 'deposit-and-borrow',
      round: 1,
      amountBaseUnits: '10000000000',
      stepCount: 0,
      reservationId: 'g1',
      record: { kind: 'deposit-and-borrow', round: 1 },
    },
    expiresAt: NOW + 45_000,
  })
  let racing = null
  const racingStore = {
    ...store,
    setPending: (args) => {
      // Queued after the send's own pending write request but before it runs: it supersedes the unreferenced room g1.
      racing = store.reserveBorrow({ id: 'g2', wallet: signer, amountUsdc: '10000', expiresAt: NOW + 60_000, now: NOW })
      return store.setPending(args)
    },
  }
  let sent = 0
  await assert.rejects(
    sendStep({
      wallet: signer,
      tx,
      intentId: intent.id,
      intentStore,
      now: NOW,
      store: racingStore,
      deps: {
        send: async () => {
          sent += 1
        },
      },
    }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-intent-superseded' && error.status === 409,
  )
  assert.equal((await racing).ok, true, 'the racing borrow reserved its own room')
  assert.equal(sent, 0, 'nothing was relayed without the room')
  assert.equal((await store.sequence(signer))?.pending ?? null, null, 'no pending record points at the superseded room')
})

// MUST-FIX 2: a reservation a pending send refers to stays live; a concurrent build during that send is refused.
test('a concurrent build during a pending send is refused nopal-debt-cap; clearing the send frees the room', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletPendingCap'
  const ctx = { market: null, debtReserve: { address: 'DebtReservePending' }, debt: { decimals: 6 }, now: NOW }
  const reserve = (id, now) =>
    reserveRoundBorrow({
      store,
      wallet,
      ctx,
      debtAddedBase: 60_000_000_000n,
      maxDebtUsdc: '100000',
      reservationId: id,
      expiresAt: now + 45_000,
      now,
    })
  assert.equal((await reserve('sent', NOW)).ok, true)
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigSent',
      reservationId: 'sent',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'bSent',
      intentId: 'iSent',
    },
    now: NOW,
  })
  // Ten minutes on, the send is still pending: its window has passed, but the transaction may yet land.
  const later = NOW + 10 * 60_000
  assert.equal((await store.liveReservations(later)).length, 1, 'the pending send keeps its reservation live')
  const second = await reserve('second', later)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'nopal-debt-cap')
  await store.clearPending({ wallet, now: later })
  assert.equal((await store.liveReservations(later)).length, 0, 'clearing the send releases its reservation')
})

// MUST-FIX 3: a status read that fails never clears the pending record, even after the blockhash expired.
test('a status read that fails after the blockhash expired keeps the pending record and its reservation', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletReadError'
  const ctx = { market: null, debtReserve: { address: 'DebtReserveRead' }, debt: { decimals: 6 }, now: NOW }
  await reserveRoundBorrow({
    store,
    wallet,
    ctx,
    debtAddedBase: 60_000_000_000n,
    maxDebtUsdc: '100000',
    reservationId: 'kept',
    expiresAt: NOW + 45_000,
    now: NOW,
  })
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigKept',
      reservationId: 'kept',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'bKept',
      intentId: 'iKept',
    },
    now: NOW,
  })
  const later = NOW + 5 * 60_000
  const rateLimited = await reconcilePending({
    wallet,
    store,
    now: later,
    check: async () => {
      throw new Error('429 Too Many Requests')
    },
    blockhashValid: async () => false,
  })
  assert.equal(rateLimited.status, 'unknown', 'a failed read is unknown, not expired')
  assert.equal((await store.sequence(wallet)).pending.signature, 'SigKept')
  assert.equal((await store.liveReservations(later)).length, 1)

  // A read that works once ('pending') and then fails is unknown as well.
  let reads = 0
  const flaky = await reconcilePending({
    wallet,
    store,
    now: later,
    check: async () => {
      reads++
      if (reads === 1) return { status: 'pending' }
      throw new Error('timeout')
    },
    blockhashValid: async () => false,
  })
  assert.equal(flaky.status, 'unknown')
  assert.equal((await store.sequence(wallet)).pending.signature, 'SigKept')
})

// MUST-FIX 3: the obligation is tracked before the round is sent, so an unrecorded confirmation stays inside the cap.
test('the obligation is tracked before the round is sent, so an unrecorded confirmation cannot escape the cap', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletTrack'
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  const position = {
    wallet,
    walletNopalBase: 1_000_000_000n,
    walletUsdcBase: 0n,
    debtBase: 0n,
    collateralBase: 0n,
    obligationAddress: 'ObligationTrack',
    market: { getAddress: () => 'MarketTrack' },
    debtReserve: { address: 'DebtReserveTrack' },
    debt: { decimals: 6 },
    now: NOW,
  }
  // The build fails (the market stub has no obligation API), so nothing is sent.
  await assert.rejects(
    nextStep({
      wallet,
      env: { PLUME_FEE_BPS: '10' },
      intentStore: createPlumeIntentStore({ ttlMs: 90_000, now: () => NOW }),
      store,
      now: NOW,
      deps: {
        readPosition: async () => position,
        feeAccountOf: async () => 'FeeAccountTrack',
        priceOf: async () => 1.12,
        reconcile: { check: async () => ({ status: 'pending' }), blockhashValid: async () => true },
      },
    }),
  )
  const tracked = (await store.trackedObligations()).map(({ obligation, market }) => ({ obligation, market }))
  assert.deepEqual(tracked, [{ obligation: 'ObligationTrack', market: 'MarketTrack' }])
  assert.equal((await store.sequence(wallet)).pending, null, 'nothing was sent')
})

// SHOULD-FIX 2: a stop inside the queue is refused with its reason while a send is pending.
test('a stop is refused with nopal-step-pending while a send is pending', async () => {
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletStop'
  await store.startSequence({ wallet, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  await store.setPending({
    wallet,
    pending: {
      signature: 'SigStop',
      reservationId: 'resStop',
      record: { kind: 'deposit-and-borrow', round: 1 },
      blockhash: 'bStop',
      intentId: 'iStop',
    },
    now: NOW,
  })
  const deps = {
    readPosition: async () => ({ walletNopalBase: 0n, walletUsdcBase: 0n, debtBase: 0n, collateralBase: 0n }),
    reconcile: { check: async () => ({ status: 'pending' }), blockhashValid: async () => true },
  }
  await assert.rejects(
    nextStep({ wallet, mode: 'stop', intentStore: null, store, now: NOW, deps }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-step-pending',
  )
  assert.equal((await store.sequence(wallet)).stoppedAt, undefined, 'the sequence is not stopped')
  assert.equal((await store.sequence(wallet)).pending.signature, 'SigStop')
})

// SHOULD-FIX 5: the next prompt comes from the record of steps.
test('the next prompt is named from the steps on record, and none once the lever-up is finished', () => {
  assert.deepEqual(nextPromptOf({ plan: FIXED_PLAN, steps: [] }), { kind: 'deposit-and-borrow', round: 1 })
  assert.deepEqual(nextPromptOf({ plan: FIXED_PLAN, steps: [{ kind: 'deposit-and-borrow', round: 1 }] }), {
    kind: 'mint',
    round: 1,
  })
  assert.deepEqual(
    nextPromptOf({
      plan: FIXED_PLAN,
      steps: [
        { kind: 'deposit-and-borrow', round: 1 },
        { kind: 'mint', round: 1 },
      ],
    }),
    { kind: 'deposit-and-borrow', round: 2 },
  )
  assert.equal(nextPromptOf({ plan: FIXED_PLAN, stoppedAt: NOW, steps: [] }), null, 'a stopped sequence offers none')
})

// MUST-FIX promptsLeft: the plan keeps the preview's prompts (2 per round + 1 for the final deposit); only lever-up
// prompts count against them, and a record from before the plan kept its prompts falls back to 2 rounds + 1.
test('promptsLeft: a fresh 2-round loop has 5 left, 4 after one recorded step; a close step does not count; an old record falls back to 5', async () => {
  const free = async () => ({ debtBase: 0n, collateralBase: 0n, walletNopalBase: 0n, walletUsdcBase: 0n })
  const store = createNopalLoopStore({ storage: memoryStorage() })
  const wallet = 'WalletPrompts'
  const preview = async () => ({
    available: true,
    refusals: [],
    plan: {
      targetLtvPct: 66.66,
      limit: null,
      prompts: 5,
      rounds: FIXED_PLAN.rounds.map((r) => ({
        index: r.index,
        borrowUsdc: decimalOf(r.borrowBase),
        nysaFeeUsdc: decimalOf(r.feeBase),
        mintUsdc: decimalOf(r.mintBase),
        debtAddedUsdc: decimalOf(r.debtAddedBase),
        nopalMinted: decimalOf(r.plannedNopalBase),
      })),
    },
    room: { roomUsdc: '100000.000000' },
    carry: { requiresAcknowledgement: false },
  })
  await startLeverUp({ wallet, fundingAmount: '1000', leverage: 3, store, preview, readPosition: free, now: NOW })
  const promptsLeft = async (id) =>
    (await sequenceView({ wallet: id, store, readPosition: free, redeemStatus: async () => 'pending', now: NOW }))
      .sequence.promptsLeft
  assert.equal((await store.sequence(wallet)).plan.prompts, 5, 'the plan keeps the preview prompts')
  assert.equal(await promptsLeft(wallet), 5)
  await store.recordStep({ wallet, step: { kind: 'deposit-and-borrow', round: 1, signature: 'SigP1' }, now: NOW })
  assert.equal(await promptsLeft(wallet), 4)

  // A record from before the plan kept its prompts: the fallback is 2 rounds + 1.
  const old = 'WalletPromptsOld'
  await store.startSequence({ wallet: old, plan: FIXED_PLAN, equityBase: '1000000000', leverage: '3', now: NOW })
  assert.equal(await promptsLeft(old), 5, 'no stored prompts: 2 x 2 rounds + 1')
  await store.recordStep({ wallet: old, step: { kind: 'repay-from-balance', signature: 'SigClose' }, now: NOW })
  assert.equal(await promptsLeft(old), 5, 'a close step is not a lever-up prompt')
  await store.recordStep({ wallet: old, step: { kind: 'deposit-and-borrow', round: 1, signature: 'SigP2' }, now: NOW })
  assert.equal(await promptsLeft(old), 4)
})
