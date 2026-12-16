import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import Decimal from 'decimal.js'
import { createNopalLoopStore } from './nopal-loop-store.js'
import { createPlumeIntentStore, transactionMessageBytesFromBase64 } from './tx-intent.js'
import {
  NopalRoundError,
  NopalSettingError,
  buildUnwindRedemption,
  checkUnwindRepay,
  checkUnwindWithdraw,
  nextStep,
  parseUnwindMaxLtv,
  quoteRedemption,
  sendStep,
  sequenceView,
  settlementDaysOf,
} from './nopal-loop.js'
import { checkPlumeTransaction, checkRedeemRecipient } from './plume.js'
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { plumeFeeAmount, USDC } from './fee-transfer.js'
import { maxWithdrawBase, PLUME_MIN_REDEEM_BASE, planUnwind, unwindRepayOf } from '../shared/nopal-rounds.js'
import { TOKENS } from '../shared/config.js'
import { NOPAL_LOOP } from './nopal-loop.js'

// The step builders read PLUME_NEST_API from the process (nestBaseUrl). Set for the whole file; the geo test proves the
// refusal comes before any Nest call.
process.env.PLUME_NEST_API = 'https://nest.example/v1'
const NOPAL_MINT = TOKENS[NOPAL_LOOP.collateral].mint

const NOW = 1_800_000_000_000
// A valid base58 address (a valid pubkey is needed by the intent store); the same one the Plume fixtures are built for.
const WALLET = '9GYrr3kJNBtR5HjqhqceBpHR1orpTC9f1JxsUBzNz4x5'
const ENV = { PLUME_FEE_BPS: '10', NOPAL_UNWIND_MAX_LTV: '72' }
const PRICE = '1.125213'
const NOPAL = (n) => BigInt(Math.round(n * 1e6))
const USDCB = (n) => BigInt(Math.round(n * 1e6))
const fixture = (name) => JSON.parse(readFileSync(new URL(`../tests/fixtures/${name}`, import.meta.url), 'utf8'))
const REDEEM_TX = fixture('plume-nest-redeem-build.json').body.data.txBase64
const ASYNC_TX = fixture('plume-nest-async-redeem-build.json').body.data.txBase64
const THROWAWAY_OWNER = WALLET // the fixtures' sanitized owner
const NO_BUDGET = { take() {} }

function memoryStorage(initial = null) {
  const files = new Map(initial ? [['nopal-loop/sequences.json', initial]] : [])
  return {
    read: async (path) => files.get(path) ?? null,
    write: async (path, body) => files.set(path, body),
  }
}
const storeWith = (sequences = {}) =>
  createNopalLoopStore({
    storage: memoryStorage(JSON.stringify({ version: 1, obligations: [], reservations: [], sequences })),
  })

const position = (over = {}) => ({
  wallet: WALLET,
  debtBase: USDCB(600),
  collateralBase: NOPAL(990),
  walletNopalBase: 0n,
  walletUsdcBase: 0n,
  usdcAccount: 'UsdcAta1111111111111111111111111111111111',
  nopalAccount: 'NopalAta111111111111111111111111111111111',
  obligationAddress: 'Obligation11111111111111111111111111111111',
  ...over,
})
const unwindSeq = (steps = [], over = {}) => ({
  kind: 'unwind',
  plan: { rounds: [], roundCount: 0 },
  steps,
  pending: null,
  ...over,
})
const withdrawRec = (withdrawBase = NOPAL(10)) => ({
  kind: 'withdraw',
  round: 1,
  withdrawBase: String(withdrawBase),
  signature: 'WSIG',
  recordedAt: NOW,
})
const redeemRec = (over = {}) => ({
  kind: 'redeem',
  round: 1,
  mode: 'instant',
  redeemBase: String(NOPAL(10)),
  expectedUsdcBase: String(USDCB(10_000)),
  usdcBaselineBase: String(USDCB(5)),
  retry: false,
  signature: 'RSIG',
  recordedAt: NOW,
  ...over,
})
const repayRec = {
  kind: 'repay',
  round: 1,
  redeemSignature: 'RSIG',
  repaidBase: '9990000000',
  signature: 'PSIG',
  recordedAt: NOW,
}

const fakeIntent = () => createPlumeIntentStore({ ttlMs: 90_000 })
// The step builders' stub transaction: the real wire transaction of a fixture, so intents bind to a real message.
const stubTx = {
  tx: REDEEM_TX,
  size: 1,
  checks: {},
  repaidBase: USDCB(9_990),
  feeBase: USDCB(10),
  debtAfterBase: 0n,
  withdrawnBase: 0n,
}

function baseDeps(extra = {}) {
  const calls = { quote: 0, status: 0, withdraw: [], repay: [], redemption: [], rest: 0 }
  return {
    calls,
    deps: {
      readPosition: async () => position(),
      priceOf: () => PRICE,
      feeAccountOf: async () => ({
        account: 'FeeAcct11111111111111111111111111111111111',
        mint: USDC.mint,
        authority: 'Treasury1111111111111111111111111111111111',
      }),
      newId: () => 'GROUP-1',
      clock: () => NOW,
      quote: async () => {
        calls.quote++
        return { mode: 'instant', quote: { netRedemptionAmount: String(USDCB(10_000)), feeAmount: '0', ratePpm: 1500 } }
      },
      redeemStatus: async () => {
        calls.status++
        return 'pending'
      },
      buildWithdraw: async (args) => {
        calls.withdraw.push(args.withdrawBase)
        return { ...stubTx, withdrawnBase: args.withdrawBase, checks: { ltvAfterPct: 72 } }
      },
      buildRepay: async (args) => {
        calls.repay.push({ repayBase: args.repayBase, feeBase: args.feeBase })
        return { ...stubTx, repaidBase: args.repayBase, feeBase: args.feeBase }
      },
      buildWithdrawRest: async () => {
        calls.rest++
        return { ...stubTx, withdrawnBase: NOPAL(990) }
      },
      ...extra,
    },
  }
}

async function unwind({
  seq = null,
  env = ENV,
  plumeBlocked = false,
  extra = {},
  pos = position(),
  intentStore = fakeIntent(),
  store = storeWith(seq ? { [WALLET]: seq } : {}),
} = {}) {
  const harness = baseDeps({ readPosition: async () => pos, ...extra })
  const result = await nextStep({
    wallet: WALLET,
    mode: 'unwind',
    intentStore,
    env,
    now: NOW,
    store,
    plumeBlocked,
    deps: harness.deps,
  })
  return { result, store, intentStore, calls: harness.calls }
}

test('NOPAL_UNWIND_MAX_LTV: 72 by default; 75, 80, "abc", zero and negatives are refused without echoing the value', () => {
  assert.equal(parseUnwindMaxLtv({}).toFixed(), '0.72')
  assert.equal(parseUnwindMaxLtv({ NOPAL_UNWIND_MAX_LTV: '70' }).toFixed(), '0.7')
  assert.equal(parseUnwindMaxLtv({ NOPAL_UNWIND_MAX_LTV: '74.5' }).toFixed(), '0.745')
  for (const bad of ['75', '80', 'abc', '0', '-5', '72%', '72abc']) {
    assert.throws(
      () => parseUnwindMaxLtv({ NOPAL_UNWIND_MAX_LTV: bad }),
      (error) => error instanceof NopalSettingError,
      bad,
    )
  }
})

test('a bad NOPAL_UNWIND_MAX_LTV refuses the unwind with nopal-setting (503), and repay-from-balance is not affected', async () => {
  for (const bad of ['75', '80', 'abc']) {
    await assert.rejects(
      () => unwind({ env: { ...ENV, NOPAL_UNWIND_MAX_LTV: bad } }),
      (error) => error instanceof NopalRoundError && error.reason === 'nopal-setting' && error.status === 503,
      bad,
    )
  }
})

test('withdraw ceiling (AC-06.2): the withdrawal leaves LTV at or below 72%; one nOPAL more breaches it and is refused', () => {
  const collateral = NOPAL(990)
  const debt = USDCB(600)
  const w = maxWithdrawBase({ collateralBase: collateral, debtBase: debt, priceUsd: PRICE, maxLtv: 0.72 })
  const tokenDeltas = (amount) => [
    { account: 'NopalAta111111111111111111111111111111111', mint: NOPAL_MINT, deltaBaseUnits: amount.toString() },
    { account: 'UsdcAta1111111111111111111111111111111111', mint: USDC.mint, deltaBaseUnits: '0' },
  ]
  const after = (amount) => ({ debtBase: debt, collateralBase: collateral - amount })
  const ok = checkUnwindWithdraw({
    tokenDeltas: tokenDeltas(w),
    position: position(),
    withdrawBase: w,
    after: after(w),
    priceUsd: PRICE,
    maxLtv: new Decimal('0.72'),
  })
  assert.ok(ok.ltv.lte(new Decimal('0.72')))
  assert.ok(ok.ltv.gt(new Decimal('0.71')), 'the ceiling is used, not left far below it')
  const over = w + NOPAL(1)
  assert.throws(
    () =>
      checkUnwindWithdraw({
        tokenDeltas: tokenDeltas(over),
        position: position(),
        withdrawBase: over,
        after: after(over),
        priceUsd: PRICE,
        maxLtv: new Decimal('0.72'),
      }),
    (error) => error instanceof NopalRoundError && error.reason === 'unwind-ltv-cap',
  )
})

test('repay after a 10,000 USDC redeem (AC-06.3): fee account +10 USDC, wallet pays 10,000 in total, 9,990 of debt repaid', () => {
  const received = USDCB(10_000)
  const feeBase = plumeFeeAmount(received, 10)
  assert.equal(feeBase, USDCB(10))
  const pos = position({ debtBase: USDCB(20_000), collateralBase: NOPAL(3000) })
  const result = checkUnwindRepay({
    tokenDeltas: [
      { account: pos.usdcAccount, mint: USDC.mint, deltaBaseUnits: (-received).toString() },
      { account: pos.nopalAccount, mint: NOPAL_MINT, deltaBaseUnits: '0' },
      { account: 'FeeAcct11111111111111111111111111111111111', mint: USDC.mint, deltaBaseUnits: feeBase.toString() },
    ],
    position: pos,
    feeAccount: 'FeeAcct11111111111111111111111111111111111',
    feeBase,
    feeBps: 10,
    requestedBase: USDCB(9_990),
    after: { debtBase: USDCB(20_000) - USDCB(9_990), collateralBase: NOPAL(3000) },
  })
  assert.equal(result.repaidBase, USDCB(9_990))
})

test('a repay whose simulated fee differs from the fee of the redeemed USDC is refused (plume-delta)', () => {
  const received = USDCB(10_000)
  const feeBase = USDCB(10)
  const pos = position({ debtBase: USDCB(20_000) })
  assert.throws(
    () =>
      checkUnwindRepay({
        tokenDeltas: [
          { account: pos.usdcAccount, mint: USDC.mint, deltaBaseUnits: (-received).toString() },
          {
            account: 'FeeAcct11111111111111111111111111111111111',
            mint: USDC.mint,
            deltaBaseUnits: USDCB(9).toString(),
          },
        ],
        position: pos,
        feeAccount: 'FeeAcct11111111111111111111111111111111111',
        feeBase,
        feeBps: 10,
        requestedBase: USDCB(9_990),
        after: { debtBase: USDCB(10_010), collateralBase: NOPAL(3000) },
      }),
    (error) => error.reason === 'plume-delta',
  )
})

test('a withdrawal step: the first unwind step on open debt is a withdraw bounded by the ceiling, and it is recorded only by sendStep', async () => {
  const { result, store, calls } = await unwind({ seq: null })
  assert.equal(result.step, 'withdraw')
  assert.equal(result.round, 1)
  assert.equal(calls.withdraw.length, 1)
  assert.equal(
    calls.withdraw[0],
    maxWithdrawBase({ collateralBase: NOPAL(990), debtBase: USDCB(600), priceUsd: PRICE, maxLtv: 0.72 }),
  )
  assert.equal(result.tx, REDEEM_TX)
  // Building writes the unwind sequence (its plan) but no step: nothing is recorded until the transaction confirms.
  const sequence = await store.sequence(WALLET)
  assert.equal(sequence.kind, 'unwind')
  assert.deepEqual(sequence.steps, [])
})

test('the fresh quote picks the redemption: instant when covered, standard otherwise, with the expected time and a warning', async () => {
  const intentStore = fakeIntent()
  const withdrawn = unwindSeq([withdrawRec(NOPAL(10))])
  // Position after the withdrawal: the nOPAL is in the wallet. Instant covered.
  const pos = position({ walletNopalBase: NOPAL(10), collateralBase: NOPAL(980) })
  const instant = await unwind({
    seq: withdrawn,
    pos,
    intentStore,
    extra: {
      quote: async () => ({
        mode: 'instant',
        quote: { netRedemptionAmount: String(USDCB(11_000)), feeAmount: '16875', ratePpm: 1500 },
      }),
      redemptionDeps: {
        buildRedeemTx: async () => ({ txBase64: REDEEM_TX }),
        buildAsyncRedeemTx: async () => assert.fail('the standard request is not built when instant is covered'),
        verify: async () => {},
        checkRecipient: () => true,
      },
    },
  })
  assert.equal(instant.result.step, 'redeem-instant')
  assert.equal(instant.result.mode, 'instant')
  assert.equal(instant.result.warning, null)
  assert.equal(instant.intentStore.peek(instant.result.intentId).metadata.kind, 'plume-redeem')
  assert.equal(instant.intentStore.peek(instant.result.intentId).metadata.mode, 'unwind')

  const standard = await unwind({
    seq: withdrawn,
    pos,
    intentStore: fakeIntent(),
    extra: {
      quote: async () => ({
        mode: 'standard',
        quote: { netRedemptionAmount: String(USDCB(11_000)), feeAmount: '0', fulfillmentTimeHours: 48 },
        instantAvailableBase: '58196577500',
      }),
      redemptionDeps: {
        buildRedeemTx: async () => assert.fail('the instant transaction is not built when the buffer is short'),
        buildAsyncRedeemTx: async () => ({ txBase64: ASYNC_TX }),
        verify: async () => {},
        checkRecipient: () => true,
      },
    },
  })
  assert.equal(standard.result.step, 'redeem-standard')
  assert.equal(standard.result.mode, 'standard')
  assert.equal(standard.result.settlementHours, 48)
  assert.match(standard.result.warning, /typically 1 to 4/)
  assert.equal(standard.intentStore.peek(standard.result.intentId).metadata.kind, 'plume-async-redeem')
})

test('a fee above the quoted 0.15% is shown in the step before signing (feeAbovePlan, feePpm)', async () => {
  const { result } = await unwind({
    seq: unwindSeq([withdrawRec(NOPAL(10))]),
    pos: position({ walletNopalBase: NOPAL(10), collateralBase: NOPAL(980) }),
    extra: {
      quote: async () => ({
        mode: 'instant',
        quote: { netRedemptionAmount: String(USDCB(10_000)), feeAmount: '2000000', ratePpm: 2000 },
      }),
      redemptionDeps: {
        buildRedeemTx: async () => ({ txBase64: REDEEM_TX }),
        verify: async () => {},
        checkRecipient: () => true,
      },
    },
  })
  assert.equal(result.feePpm, 2000)
  assert.equal(result.feeAbovePlan, true)
})

test('the redemption quote is taken fresh before a redemption, once per step (RISK-08)', async () => {
  const { calls } = await unwind({
    seq: unwindSeq([withdrawRec(NOPAL(10))]),
    pos: position({ walletNopalBase: NOPAL(10), collateralBase: NOPAL(980) }),
    extra: {
      redemptionDeps: {
        buildRedeemTx: async () => ({ txBase64: REDEEM_TX }),
        verify: async () => {},
        checkRecipient: () => true,
      },
    },
  })
  assert.equal(calls.quote, 1)
})

test('a refunded redemption: the nOPAL is back, the step is a redemption again (not a repay, not a withdraw), and the record is a retry', async () => {
  const intentStore = fakeIntent()
  const seq = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const { result, calls } = await unwind({
    seq,
    intentStore,
    pos: position({ walletNopalBase: NOPAL(10), collateralBase: NOPAL(980), walletUsdcBase: USDCB(5) }),
    extra: {
      redeemStatus: async () => 'refunded',
      redemptionDeps: {
        buildRedeemTx: async () => ({ txBase64: REDEEM_TX }),
        verify: async () => {},
        checkRecipient: () => true,
      },
    },
  })
  assert.match(result.step, /^redeem-/)
  assert.equal(result.retry, true)
  assert.equal(calls.withdraw.length, 0)
  assert.equal(calls.repay.length, 0)
  assert.equal(intentStore.peek(result.intentId).metadata.record.retry, true)
})

test('a completed redemption whose USDC arrived is repaid: fee 10 USDC to the fee account, 9,990 repaid; Plume is not read', async () => {
  const seq = unwindSeq([
    withdrawRec(NOPAL(10)),
    redeemRec({ expectedUsdcBase: String(USDCB(10_000)), usdcBaselineBase: String(USDCB(5)) }),
  ])
  const { result, calls } = await unwind({
    seq,
    pos: position({
      debtBase: USDCB(20_000),
      walletUsdcBase: USDCB(10_005),
      walletNopalBase: 0n,
      collateralBase: NOPAL(980),
    }),
    extra: {
      redeemStatus: async () => {
        throw new Error('Plume must not be read once the USDC has arrived')
      },
    },
  })
  assert.equal(result.step, 'repay')
  assert.equal(result.nysaFeeUsdc, '10.000000')
  assert.equal(result.repayUsdc, '9990.000000')
  assert.deepEqual(calls.repay, [{ repayBase: USDCB(9_990), feeBase: USDCB(10) }])
})

test('a redemption not yet arrived: await-redeem, nothing built, Plume status shown', async () => {
  const seq = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const { result, calls } = await unwind({
    seq,
    pos: position({ walletUsdcBase: USDCB(5), collateralBase: NOPAL(980) }),
    extra: { redeemStatus: async () => 'pending' },
  })
  assert.equal(result.step, 'await-redeem')
  assert.equal(result.redemption.status, 'pending')
  assert.equal(calls.withdraw.length + calls.repay.length, 0)
})

test('geo (GAP-N07): a restricted wallet is refused the redemption (403, no quote, no build) but gets the withdraw and the repay', async () => {
  const redeemDue = unwindSeq([withdrawRec(NOPAL(10))])
  await assert.rejects(
    () =>
      unwind({
        seq: redeemDue,
        plumeBlocked: true,
        pos: position({ walletNopalBase: NOPAL(10), collateralBase: NOPAL(980) }),
        extra: { quote: async () => assert.fail('no quote for a restricted wallet') },
      }),
    (error) => error instanceof NopalRoundError && error.status === 403 && error.reason === 'plume-geo',
  )
  // Repay: the redeemed USDC arrived; repay is open.
  const arrived = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const repay = await unwind({
    seq: arrived,
    plumeBlocked: true,
    pos: position({ walletUsdcBase: USDCB(10_005), debtBase: USDCB(20_000), collateralBase: NOPAL(980) }),
  })
  assert.equal(repay.result.step, 'repay')
  // A fresh unwind with debt is refused too: nothing is started and no round withdraw is built (orchestrator ruling, 2026-12-16).
  const freshStore = storeWith({})
  await assert.rejects(
    () =>
      unwind({
        seq: null,
        plumeBlocked: true,
        store: freshStore,
        extra: { buildWithdraw: async () => assert.fail('no withdraw') },
      }),
    (error) => error.reason === 'plume-geo' && error.status === 403 && /Repay from balance/.test(error.message),
  )
  assert.equal(await freshStore.sequence(WALLET), null, 'the refused unwind is not stored')
  // Withdraw the rest once the debt is zero: open too.
  const rest = await unwind({
    seq: unwindSeq([withdrawRec(), redeemRec(), repayRec]),
    plumeBlocked: true,
    pos: position({ debtBase: 0n, collateralBase: NOPAL(50) }),
  })
  assert.equal(rest.result.step, 'withdraw-rest')
})

test('the full close in nOPAL: debt zero, collateral left: withdraw-rest; then done', async () => {
  const { result, calls } = await unwind({
    seq: unwindSeq([withdrawRec(), redeemRec(), repayRec]),
    pos: position({ debtBase: 0n, collateralBase: NOPAL(50) }),
  })
  assert.equal(result.step, 'withdraw-rest')
  assert.equal(calls.rest, 1)
  const done = await unwind({
    seq: unwindSeq([withdrawRec(), redeemRec(), repayRec]),
    pos: position({ debtBase: 0n, collateralBase: 0n }),
  })
  assert.equal(done.result.step, 'done')
})

test('a running lever-up refuses the unwind (nopal-sequence-active) and a pending transaction refuses it too', async () => {
  const lever = {
    kind: 'lever-up',
    plan: { rounds: [] },
    equityBase: String(NOPAL(100)),
    leverage: '3',
    steps: [],
    pending: null,
    wallet: WALLET,
  }
  await assert.rejects(
    () => unwind({ seq: lever }),
    (error) => error.reason === 'nopal-sequence-active',
  )
  const pending = unwindSeq([withdrawRec()], {
    pending: { signature: 'X', intentId: 'I', step: 'withdraw', record: {}, blockhash: 'B', sentAt: NOW },
  })
  await assert.rejects(
    () => unwind({ seq: pending }),
    (error) => error.reason === 'nopal-step-pending',
  )
})

test('a position with nothing open is done, and no sequence is written', async () => {
  const store = storeWith({})
  const { result } = await unwind({ pos: position({ debtBase: 0n, collateralBase: 0n }), store })
  assert.equal(result.step, 'done')
  assert.equal(await store.sequence(WALLET), null)
})

test('quoteRedemption: instant when the buffer covers it, standard when Plume refuses for liquidity (fixtures)', async () => {
  const insufficient = fixture('plume-nest-redeem-quote-insufficient.json')
  const instantQuote = fixture('plume-nest-redeem-quote.json')
  const asyncQuote = fixture('plume-nest-async-redeem-quote.json')
  const routed = (table) => async (url) => {
    const path = new URL(url).pathname
    const hit = table[path]
    assert.ok(hit, `unexpected ${path}`)
    return new Response(JSON.stringify(hit.body), { status: hit.httpStatus })
  }
  const opts = (fetch) => ({ env: { PLUME_NEST_API: 'https://nest.example/v1' }, budget: NO_BUDGET, fetch })
  const standard = await quoteRedemption({
    amountBase: '100000000000',
    opts: opts(
      routed({
        '/v1/solana/nest/redeem/quote': insufficient,
        '/v1/solana/nest/async-redeem/quote': asyncQuote,
      }),
    ),
  })
  assert.equal(standard.mode, 'standard')
  assert.equal(standard.instantAvailableBase, '58196577500')
  assert.equal(standard.quote.fulfillmentTimeHours, 24)
  const instant = await quoteRedemption({
    amountBase: '1000000000',
    opts: opts(routed({ '/v1/solana/nest/redeem/quote': instantQuote })),
  })
  assert.equal(instant.mode, 'instant')
  assert.equal(instant.quote.ratePpm, 1500)
})

test('the redeem and async-redeem fixtures pass the Plume check for their own kinds only (D5, fee payer, programs)', async () => {
  await checkPlumeTransaction('redeem', REDEEM_TX, { wallet: THROWAWAY_OWNER })
  await checkPlumeTransaction('async-redeem', ASYNC_TX, { wallet: THROWAWAY_OWNER })
  // A wallet that is not the fee payer is refused; the system program stands in for "some other wallet".
  await assert.rejects(
    () => checkPlumeTransaction('redeem', REDEEM_TX, { wallet: '11111111111111111111111111111111' }),
    (error) => error.reason === 'plume-fee-payer',
  )
})

test('the Plume redeem intent kinds are admitted by the intent store and nothing else is (kind isolation)', () => {
  const intents = fakeIntent()
  const issued = (kind) =>
    intents.issue({
      wallet: WALLET,
      messageBytes: transactionMessageBytesFromBase64(REDEEM_TX),
      metadata: { kind, groupId: 'G', amountBaseUnits: '1', mode: 'unwind', step: 'redeem-instant' },
      expiresAt: NOW + 45_000,
    })
  assert.equal(issued('plume-redeem').metadata.kind, 'plume-redeem')
  assert.equal(issued('plume-async-redeem').metadata.kind, 'plume-async-redeem')
  assert.throws(() => issued('plume-unknown'))
})

test('buildUnwindRedemption verifies the Plume transaction before returning it (a refused check throws; nothing returned)', async () => {
  await assert.rejects(
    () =>
      buildUnwindRedemption({
        wallet: WALLET,
        position: position({ walletNopalBase: NOPAL(10) }),
        amountBase: NOPAL(10),
        redemption: { mode: 'instant', quote: { netRedemptionAmount: '1', feeAmount: '0', ratePpm: 1500 } },
        deps: {
          buildRedeemTx: async () => ({ txBase64: REDEEM_TX }),
          verify: async () => {
            throw new NopalRoundError('nopal-simulation', 'refused by the check')
          },
        },
      }),
    /refused by the check/,
  )
})

// The recipient check on a real-shaped redeem: the fixture's composer call with the wallet's USDC account written at byte 189
// (the fixture's own owner account is sanitized out, so the account bytes are patched in; lengths are kept).
function withRecipient(txBase64, usdcAccount) {
  const raw = Buffer.from(txBase64, 'base64')
  const message = getCompiledTransactionMessageDecoder().decode(
    getTransactionDecoder().decode(new Uint8Array(raw)).messageBytes,
  )
  const keys = message.staticAccounts.map(String)
  const ix = message.instructions.find(
    (i) => keys[i.programAddressIndex] === 'ChEfPd3RzLeYiRwp1K9evimmaFSd6DV1S4Mv5q5Aj1th',
  )
  const at = raw.indexOf(Buffer.from(ix.data))
  Buffer.from(getAddressEncoder().encode(usdcAccount)).copy(raw, at + 189)
  return raw.toString('base64')
}

test('the redeem recipient check (Phase 1 c): the wallet USDC account at byte 189 of the composer call passes; elsewhere, or another account, is plume-delta', () => {
  const usdc = '9dAj2Aq3e8K1GKP1a61smvSkMQs8haehzeLjHyvf1D3T'
  const patched = withRecipient(REDEEM_TX, usdc)
  assert.equal(checkRedeemRecipient(patched, usdc), true)
  assert.throws(
    () => checkRedeemRecipient(patched, 'So11111111111111111111111111111111111111112'),
    (error) => error.reason === 'plume-delta',
  )
  assert.throws(
    () => checkRedeemRecipient(REDEEM_TX, usdc),
    (error) => error.reason === 'plume-delta',
    'a transaction that does not carry the account is refused',
  )
})

// Runs fn with PLUME_NEST_API unset (the kill switch, D7), then restores it.
async function withoutNestApi(fn) {
  const saved = process.env.PLUME_NEST_API
  delete process.env.PLUME_NEST_API
  try {
    return await fn()
  } finally {
    process.env.PLUME_NEST_API = saved
  }
}

// The close (mode 'close') from the chain state and the sequence on record.
async function closeWith({
  seq = null,
  pos = position(),
  extra = {},
  store = storeWith(seq ? { [WALLET]: seq } : {}),
} = {}) {
  const harness = baseDeps({ readPosition: async () => pos, ...extra })
  const result = await nextStep({
    wallet: WALLET,
    mode: 'close',
    intentStore: fakeIntent(),
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  return { result, store }
}

test("MUST-FIX: the repayment is the redemption's own USDC, capped at what it delivered; unrelated USDC is neither repaid nor charged", async () => {
  const seq = unwindSeq([
    withdrawRec(NOPAL(10)),
    redeemRec({ expectedUsdcBase: String(USDCB(10_000)), usdcBaselineBase: String(USDCB(5)) }),
  ])
  const { result, calls } = await unwind({
    seq,
    // 10,000 USDC redeemed on top of 5 USDC held, and 15,000 USDC unrelated USDC that also arrived during the redemption.
    pos: position({ debtBase: USDCB(20_000), walletUsdcBase: USDCB(25_005), collateralBase: NOPAL(980) }),
    extra: {
      redeemStatus: async () => {
        throw new Error('Plume must not be read once the USDC has arrived')
      },
    },
  })
  assert.equal(result.step, 'repay')
  assert.equal(result.receivedUsdc, '10000.000000')
  assert.equal(result.nysaFeeUsdc, '10.000000')
  assert.equal(result.repayUsdc, '9990.000000')
  assert.deepEqual(calls.repay, [{ repayBase: USDCB(9_990), feeBase: USDCB(10) }])
})

test('the repayment of a redemption whose debt was repaid elsewhere is not built: the step is withdraw-rest (or done)', async () => {
  const seq = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const { result, calls } = await unwind({
    seq,
    pos: position({ debtBase: 0n, walletUsdcBase: USDCB(10_005), collateralBase: NOPAL(50) }),
    extra: { redeemStatus: async () => 'completed' },
  })
  assert.equal(result.step, 'withdraw-rest')
  assert.equal(calls.repay.length, 0)
  const done = await unwind({
    seq: unwindSeq([withdrawRec(NOPAL(10)), redeemRec()]),
    pos: position({ debtBase: 0n, walletUsdcBase: USDCB(10_005), collateralBase: 0n }),
    extra: { redeemStatus: async () => 'completed' },
  })
  assert.equal(done.result.step, 'done')
})

test('MUST-FIX/Plume minimum: a remaining debt that needs less than 10 base units is redeemed at the minimum; the excess USDC stays in the wallet', async () => {
  const { result, calls } = await unwind({ pos: position({ debtBase: 1n, collateralBase: NOPAL(990) }) })
  assert.equal(result.step, 'withdraw')
  assert.deepEqual(calls.withdraw, [PLUME_MIN_REDEEM_BASE])
  assert.equal(PLUME_MIN_REDEEM_BASE, 10n)
  // Redeemed 11 base units of USDC against 1 base unit of debt: 3 repay (debt, allowance, dust); the rest stays with the user.
  assert.deepEqual(unwindRepayOf({ receivedBase: 11n, feeBase: 0n, debtBase: 1n }), { repayBase: 3n, feeBase: 0n })
})

test('a remaining debt Plume cannot redeem (collateral below its minimum) is refused with nopal-redeem-dust, pointing to repay from balance', async () => {
  await assert.rejects(
    () => unwind({ pos: position({ debtBase: USDCB(600), collateralBase: 5n }) }),
    (error) =>
      error.reason === 'nopal-redeem-dust' &&
      error.status === 409 &&
      /Repay it from a USDC balance/.test(error.message),
  )
})

test('the Plume kill switch (D7): with PLUME_NEST_API unset a new unwind is not started and no round withdraw is built; repay and withdraw-rest stay open', async () => {
  await withoutNestApi(async () => {
    const store = storeWith({})
    await assert.rejects(
      () =>
        unwind({
          store,
          pos: position({ debtBase: USDCB(600), collateralBase: NOPAL(990) }),
          extra: { buildWithdraw: async () => assert.fail('no withdraw is built with Plume off') },
        }),
      (error) => error.reason === 'plume-unavailable' && error.status === 503,
    )
    assert.equal(await store.sequence(WALLET), null, 'nothing was stored')
    // A running unwind whose next step is a round withdraw is refused the same way.
    await assert.rejects(
      () =>
        unwind({
          seq: unwindSeq([withdrawRec(NOPAL(10))]),
          pos: position({ debtBase: USDCB(600), collateralBase: NOPAL(980) }),
          extra: { quote: async () => assert.fail('no quote with Plume off') },
        }),
      (error) => error.reason === 'plume-unavailable',
    )
    const repay = await unwind({
      seq: unwindSeq([withdrawRec(NOPAL(10)), redeemRec()]),
      pos: position({ walletUsdcBase: USDCB(10_005), debtBase: USDCB(20_000), collateralBase: NOPAL(980) }),
    })
    assert.equal(repay.result.step, 'repay')
    const rest = await unwind({
      seq: unwindSeq([withdrawRec(), redeemRec(), repayRec]),
      pos: position({ debtBase: 0n, collateralBase: NOPAL(50) }),
    })
    assert.equal(rest.result.step, 'withdraw-rest')
  })
})

test('a fresh unwind under the Plume geo block is refused before it starts, with the repay-from-balance pointer', async () => {
  const store = storeWith({})
  await assert.rejects(
    () => unwind({ store, plumeBlocked: true }),
    (error) => error.reason === 'plume-geo' && error.status === 403 && /Repay from balance/.test(error.message),
  )
  assert.equal(await store.sequence(WALLET), null)
})

test('the unwind round cap has its own code (nopal-unwind-rounds), not the lever-up minimum round', () => {
  // A debt that needs more than one round (the first round leaves some of it), with a one-round cap.
  const plan = planUnwind({
    collateralBase: NOPAL(1000),
    debtBase: USDCB(666),
    priceUsd: PRICE,
    maxLtv: 0.72,
    maxRounds: 1,
  })
  assert.equal(plan.limit, 'nopal-unwind-rounds')
})

test('the settlement time shown is whole days, at least one (1 to 4 days typical)', async () => {
  assert.equal(settlementDaysOf(null), null)
  assert.equal(settlementDaysOf(0), 1)
  assert.equal(settlementDaysOf(12), 1)
  assert.equal(settlementDaysOf(24), 1)
  assert.equal(settlementDaysOf(96), 4)
  const view = await sequenceView({
    wallet: WALLET,
    store: storeWith({
      [WALLET]: unwindSeq([withdrawRec(NOPAL(10)), redeemRec({ mode: 'standard', settlementHours: 96 })]),
    }),
    readPosition: async () => position({ walletUsdcBase: USDCB(5), debtBase: USDCB(600), collateralBase: NOPAL(980) }),
    redeemStatus: async () => 'pending',
    now: NOW,
  })
  assert.equal(view.sequence.redemption.settlementHours, 96)
  assert.equal(view.sequence.redemption.settlementDays, 4)
  assert.equal(view.sequence.redemption.status, 'pending')
})

test('close: an idle unwind (nothing pending, no redemption in flight) is closed by repay from balance; the close supersedes the unwind', async () => {
  const { result } = await closeWith({
    seq: unwindSeq([withdrawRec(NOPAL(10))]),
    pos: position({ debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) }),
    extra: { buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }) },
  })
  assert.equal(result.step, 'repay-from-balance')
  assert.ok(result.tx)
})

test('close is refused while a redemption is in flight (nopal-redeem-in-flight); a failed redemption no longer blocks it; with Plume off it is not blocked', async () => {
  const inFlight = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const pos = position({ debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) })
  await assert.rejects(
    () => closeWith({ seq: inFlight, pos, extra: { redeemStatus: async () => 'pending' } }),
    (error) => error.reason === 'nopal-redeem-in-flight' && error.status === 409,
  )
  await assert.rejects(
    () =>
      closeWith({
        seq: inFlight,
        pos,
        extra: {
          redeemStatus: async () => {
            throw new Error('Plume is busy')
          },
        },
      }),
    (error) => error.reason === 'nopal-redeem-in-flight',
    'a status that cannot be read counts as in flight',
  )
  const failed = await closeWith({
    seq: inFlight,
    pos,
    extra: {
      redeemStatus: async () => 'failed',
      buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
    },
  })
  assert.equal(failed.result.step, 'repay-from-balance')
  await withoutNestApi(async () => {
    const off = await closeWith({
      seq: inFlight,
      pos,
      extra: {
        redeemStatus: async () => 'pending',
        buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
      },
    })
    assert.equal(off.result.step, 'repay-from-balance', 'D7: repay from balance stays open with Plume off')
  })
})

test('close is refused while a step is pending (nopal-step-pending), and a running lever-up still refuses it with the lever-up text', async () => {
  const pending = unwindSeq([withdrawRec()], {
    pending: { signature: 'X', intentId: 'I', step: 'withdraw', record: {}, blockhash: 'B', sentAt: NOW },
  })
  await assert.rejects(
    () => closeWith({ seq: pending, pos: position({ debtBase: USDCB(600), walletUsdcBase: USDCB(1_000) }) }),
    (error) => error.reason === 'nopal-step-pending',
  )
  const lever = {
    kind: 'lever-up',
    plan: { rounds: [] },
    equityBase: String(NOPAL(100)),
    leverage: '3',
    steps: [],
    pending: null,
    wallet: WALLET,
  }
  await assert.rejects(
    () => closeWith({ seq: lever }),
    (error) => error.reason === 'nopal-sequence-active' && /lever-up/.test(error.message),
  )
})

test('a close over a running unwind stops it in the same queued store operation; a plain pending write does not', async () => {
  const store = storeWith({ [WALLET]: unwindSeq([withdrawRec()]) })
  const pending = {
    signature: 'C1',
    intentId: 'I',
    step: 'repay-from-balance',
    record: {},
    blockhash: 'B',
    sentAt: NOW,
  }
  const plain = await store.setPending({ wallet: WALLET, pending, now: NOW })
  assert.equal(plain.ok, true)
  assert.equal(plain.sequence.stoppedAt, undefined, 'without stopUnwind the unwind keeps running')
  await store.clearPending({ wallet: WALLET, now: NOW })
  const closing = await store.setPending({ wallet: WALLET, pending, stopUnwind: true, now: NOW })
  assert.equal(closing.ok, true)
  assert.equal(closing.sequence.stoppedAt, NOW)
  assert.deepEqual(closing.sequence.pending, pending)
})

// --- Review round 2 (SHOULD-FIX): stop, close race and sends into a stopped unwind -----------------------------------

// A store holding one wallet's sequence (or none).
const storeHolding = (wallet, sequence) =>
  createNopalLoopStore({
    storage: memoryStorage(
      JSON.stringify({
        version: 1,
        obligations: [],
        reservations: [],
        sequences: sequence ? { [wallet]: sequence } : {},
      }),
    ),
  })

// A wallet whose own key signs the transaction: sendStep checks the signature against the wallet.
async function signerWallet() {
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

// The send's relay stub: records the send, and reports the transaction as not yet confirmed.
const sendDeps = (sent) => ({
  send: async (args) => {
    sent.push(args)
  },
  check: async () => ({ status: 'pending' }),
  pollMs: 1,
  timeoutMs: 5,
})

// Stop (mode 'stop') from the chain state and the store given.
async function stopWith({ store, pos, extra = {} }) {
  const harness = baseDeps({ readPosition: async () => pos, ...extra })
  const result = await nextStep({
    wallet: WALLET,
    mode: 'stop',
    intentStore: fakeIntent(),
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  return { result, store }
}

test('stop with a redemption in flight is refused (nopal-redeem-in-flight, 409) while its USDC has not arrived; a refund or the arrival allows it', async () => {
  const running = unwindSeq([withdrawRec(NOPAL(10)), redeemRec()])
  const notArrived = position({ debtBase: USDCB(600), walletUsdcBase: USDCB(5), collateralBase: NOPAL(980) })
  const store = storeHolding(WALLET, running)
  await assert.rejects(
    () => stopWith({ store, pos: notArrived, extra: { redeemStatus: async () => 'pending' } }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-redeem-in-flight' && error.status === 409,
  )
  assert.equal((await store.sequence(WALLET)).stoppedAt, undefined, 'the refused stop leaves the unwind running')
  await assert.rejects(
    () =>
      stopWith({
        store,
        pos: notArrived,
        extra: {
          redeemStatus: async () => {
            throw new Error('Plume is busy')
          },
        },
      }),
    (error) => error.reason === 'nopal-redeem-in-flight',
    'a status that cannot be read counts as in flight',
  )
  const refunded = await stopWith({ store, pos: notArrived, extra: { redeemStatus: async () => 'refunded' } })
  assert.deepEqual(refunded.result, { step: 'stopped' }, 'a refunded redemption is no longer in flight')
  assert.ok((await store.sequence(WALLET)).stoppedAt, 'the unwind is stopped')

  const arrived = position({ debtBase: USDCB(600), walletUsdcBase: USDCB(20_000), collateralBase: NOPAL(980) })
  const storeArrived = storeHolding(WALLET, running)
  const stopped = await stopWith({
    store: storeArrived,
    pos: arrived,
    extra: {
      redeemStatus: async () => {
        throw new Error('not asked once the USDC has arrived')
      },
    },
  })
  assert.deepEqual(stopped.result, { step: 'stopped' }, 'once the USDC is in the wallet the stop is allowed')
  assert.ok((await storeArrived.sequence(WALLET)).stoppedAt)
})

test('stop race (review round 2): an unwind redeem recorded between the stop check and the stop write is refused (nopal-step-changed, 409); the unwind keeps running and the redeem is kept', async () => {
  const running = unwindSeq([withdrawRec(NOPAL(10))], { createdAt: NOW })
  const store = storeHolding(WALLET, running)
  const pos = position({ debtBase: USDCB(600), walletUsdcBase: USDCB(5), collateralBase: NOPAL(980) })
  // The store nextStep sees: its stop check passes, then another request records a redeem before the stop is written.
  const racing = {
    ...store,
    stopSequence: async (args) => {
      await store.recordStep({ wallet: WALLET, step: redeemRec({ signature: 'RSIG-OTHER-TAB' }), now: NOW })
      return store.stopSequence(args)
    },
  }
  await assert.rejects(
    () => stopWith({ store: racing, pos }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-step-changed' && error.status === 409,
  )
  const after = await store.sequence(WALLET)
  assert.equal(after.stoppedAt, undefined, 'the unwind is still running')
  assert.equal(after.pending, null, 'nothing is pending')
  assert.equal(after.steps.length, 2, 'the withdraw and the recorded redeem are kept')
  assert.equal(after.steps[1].signature, 'RSIG-OTHER-TAB')
})

test('close race (review round 2): a close built over an idle unwind is refused (nopal-step-changed) when an unwind redeem is recorded before its send; nothing pending, the unwind is not stopped', async () => {
  const { wallet, tx } = await signerWallet()
  const intentStore = fakeIntent()
  const store = storeHolding(wallet, unwindSeq([withdrawRec(NOPAL(10))], { wallet, createdAt: NOW }))
  const pos = position({ wallet, debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) })
  const harness = baseDeps({
    readPosition: async () => pos,
    buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
  })
  const built = await nextStep({
    wallet,
    mode: 'close',
    intentStore,
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  assert.equal(built.step, 'repay-from-balance')
  // Another tab confirms an unwind redemption between the close build and the close send.
  await store.recordStep({ wallet, step: redeemRec({ signature: 'RSIG-OTHER-TAB' }), now: NOW })
  const sent = []
  await assert.rejects(
    () => sendStep({ wallet, tx, intentId: built.intentId, intentStore, store, now: NOW, deps: sendDeps(sent) }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-step-changed' && error.status === 409,
  )
  assert.equal(sent.length, 0, 'the close was not relayed')
  const after = await store.sequence(wallet)
  assert.equal(after.pending, null, 'nothing is pending')
  assert.equal(after.stoppedAt, undefined, 'the unwind is not stopped')
  assert.equal(after.steps.length, 2, 'the recorded redeem is kept, the close recorded nothing')
})

test('close race control: the same close over an unchanged idle unwind is sent, and stops the unwind in the same operation', async () => {
  const { wallet, tx } = await signerWallet()
  const intentStore = fakeIntent()
  const store = storeHolding(wallet, unwindSeq([withdrawRec(NOPAL(10))], { wallet, createdAt: NOW }))
  const pos = position({ wallet, debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) })
  const harness = baseDeps({
    readPosition: async () => pos,
    buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
  })
  const built = await nextStep({
    wallet,
    mode: 'close',
    intentStore,
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  const sent = []
  const result = await sendStep({
    wallet,
    tx,
    intentId: built.intentId,
    intentStore,
    store,
    now: NOW,
    deps: sendDeps(sent),
  })
  assert.equal(result.status, 'pending')
  assert.equal(sent.length, 1)
  const after = await store.sequence(wallet)
  assert.ok(after.pending, 'the close is pending')
  assert.equal(after.stoppedAt, NOW, 'the close stopped the unwind in the same queued operation')
})

test('a sent unwind step is refused into a stopped or non-unwind sequence (nopal-sequence-inconsistent): nothing written, nothing relayed', async () => {
  const { wallet, tx } = await signerWallet()
  const intentStore = fakeIntent()
  const unwindIntent = (sequenceCreatedAt) =>
    intentStore.issue({
      wallet,
      messageBytes: transactionMessageBytesFromBase64(tx),
      metadata: {
        kind: 'nopal-round',
        mode: 'unwind',
        groupId: 'G-STOP',
        step: 'withdraw',
        round: 1,
        amountBaseUnits: '1',
        stepCount: 0,
        sequenceCreatedAt,
        record: { kind: 'withdraw', round: 1, withdrawBase: '1' },
      },
      expiresAt: Date.now() + 60_000,
    }).id
  const refusal = (error) => error instanceof NopalRoundError && error.reason === 'nopal-sequence-inconsistent'

  // Stop: the unwind was stopped after the step was built, with the same step count and sequence.
  const stopped = storeHolding(wallet, unwindSeq([], { wallet, createdAt: NOW }))
  await stopped.stopSequence({ wallet, now: NOW })
  const stoppedSent = []
  await assert.rejects(
    () =>
      sendStep({
        wallet,
        tx,
        intentId: unwindIntent(NOW),
        intentStore,
        store: stopped,
        now: NOW,
        deps: sendDeps(stoppedSent),
      }),
    refusal,
  )
  assert.equal(stoppedSent.length, 0, 'nothing relayed into the stopped unwind')
  const afterStop = await stopped.sequence(wallet)
  assert.equal(afterStop.pending, null)
  assert.deepEqual(afterStop.steps, [])

  // A lever-up sequence is not a running unwind either.
  const lever = storeHolding(wallet, {
    wallet,
    kind: 'lever-up',
    createdAt: NOW,
    plan: { rounds: [] },
    equityBase: String(NOPAL(100)),
    leverage: '3',
    steps: [],
    pending: null,
  })
  const leverSent = []
  await assert.rejects(
    () =>
      sendStep({
        wallet,
        tx,
        intentId: unwindIntent(NOW),
        intentStore,
        store: lever,
        now: NOW,
        deps: sendDeps(leverSent),
      }),
    refusal,
  )
  assert.equal(leverSent.length, 0)
  assert.equal((await lever.sequence(wallet)).pending, null)

  // Control: the same step over the running unwind it was built for is relayed.
  const running = storeHolding(wallet, unwindSeq([], { wallet, createdAt: NOW }))
  const runningSent = []
  const sentResult = await sendStep({
    wallet,
    tx,
    intentId: unwindIntent(NOW),
    intentStore,
    store: running,
    now: NOW,
    deps: sendDeps(runningSent),
  })
  assert.equal(sentResult.status, 'pending')
  assert.equal(runningSent.length, 1)
})

// Folded NOTE (close built with no unwind): a close built while no unwind ran is refused once an unwind has started, before its send.
test('close race (folded note): a close built with no unwind is refused (nopal-step-changed, 409) when an unwind starts before its send; nothing pending, nothing relayed', async () => {
  const { wallet, tx } = await signerWallet()
  const intentStore = fakeIntent()
  const store = storeHolding(wallet, null)
  const pos = position({ wallet, debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) })
  const harness = baseDeps({
    readPosition: async () => pos,
    buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
  })
  const built = await nextStep({
    wallet,
    mode: 'close',
    intentStore,
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  assert.equal(built.step, 'repay-from-balance')
  await store.startUnwind({ wallet, plan: { rounds: [], roundCount: 0 }, now: NOW })
  const sent = []
  await assert.rejects(
    () => sendStep({ wallet, tx, intentId: built.intentId, intentStore, store, now: NOW, deps: sendDeps(sent) }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-step-changed' && error.status === 409,
  )
  assert.equal(sent.length, 0, 'the close was not relayed')
  const after = await store.sequence(wallet)
  assert.equal(after.kind, 'unwind', 'the new unwind is untouched')
  assert.equal(after.pending, null, 'nothing is pending')
  assert.deepEqual(after.steps, [], 'the close recorded nothing')
})

test('close control (folded note): the same close with no unwind running is sent', async () => {
  const { wallet, tx } = await signerWallet()
  const intentStore = fakeIntent()
  const store = storeHolding(wallet, null)
  const pos = position({ wallet, debtBase: USDCB(600), walletUsdcBase: USDCB(1_000), collateralBase: NOPAL(980) })
  const harness = baseDeps({
    readPosition: async () => pos,
    buildRepayRound: async ({ amountBase }) => ({ ...stubTx, repaidBase: amountBase }),
  })
  const built = await nextStep({
    wallet,
    mode: 'close',
    intentStore,
    env: ENV,
    now: NOW,
    store,
    plumeBlocked: false,
    deps: harness.deps,
  })
  const sent = []
  const result = await sendStep({
    wallet,
    tx,
    intentId: built.intentId,
    intentStore,
    store,
    now: NOW,
    deps: sendDeps(sent),
  })
  assert.equal(result.status, 'pending')
  assert.equal(sent.length, 1, 'the close is relayed when no unwind is running')
})

// Folded NOTE (stop while a step is pending): the pending answer comes before the unwind check.
test('stop while an unwind step is pending (folded note): nopal-step-pending is answered first, with the same text; nothing is stopped', async () => {
  const pending = {
    signature: 'PSIG-STOP',
    intentId: 'iStop',
    step: 'withdraw',
    record: { kind: 'withdraw', round: 1 },
    blockhash: 'b',
    reservationId: null,
    sentAt: NOW,
  }
  const running = unwindSeq([withdrawRec(NOPAL(10))], { createdAt: NOW, pending })
  const store = storeHolding(WALLET, running)
  const pos = position({ debtBase: USDCB(600), walletUsdcBase: USDCB(5), collateralBase: NOPAL(980) })
  const reconcile = { check: async () => ({ status: 'pending' }), blockhashValid: async () => true }
  await assert.rejects(
    () => stopWith({ store, pos, extra: { reconcile } }),
    (error) => error instanceof NopalRoundError && error.reason === 'nopal-step-pending',
  )
  const after = await store.sequence(WALLET)
  assert.equal(after.stoppedAt, undefined, 'the unwind is not stopped')
  assert.equal(after.pending.signature, 'PSIG-STOP', 'the pending transaction is kept')

  // The store answers the same at its queue, whatever the unwind check says: pending first.
  const direct = await store.stopSequence({ wallet: WALLET, now: NOW, expectUnwind: { createdAt: NOW, stepCount: 5 } })
  assert.equal(direct.ok, false)
  assert.equal(direct.reason, 'nopal-step-pending', 'a moved-on unwind is not reported while a step is pending')
})
