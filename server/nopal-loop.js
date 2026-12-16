// nOPAL loop preview (spec US-02, FR-03, FR-05, FR-13, FR-14, FR-15, FR-16; plan Phase 4). Read-only: it builds and signs
// nothing, and writes nothing to DATA_DIR. Plume is quoted for the mint rate (and its fee model is checked); the round plan
// comes from shared/nopal-rounds.js; the carry is strategy.js carryStatus; the funding cap and price yield are shared with
// routes/loop.js through server/loop-limits.js.
import { randomUUID } from 'node:crypto'
import Decimal from 'decimal.js'
import {
  address,
  createNoopSigner,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  none,
  some,
} from '@solana/kit'
import { fetchMaybeToken, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { KaminoAction, KaminoObligation, getObligationType, ObligationTypeTag } from '@kamino-finance/klend-sdk'
import { TOKENS, loopByMarket, loopMarket } from '../shared/config.js'
import {
  INSTANT_REDEEM_FEE_PPM,
  LEVER_STEP,
  LIMIT_DEBT_CAP,
  LIMIT_DEPOSIT_CAP,
  LIMIT_MIN_ROUND,
  LIMIT_RESERVE,
  PLUME_MINT_CCTP_BPS,
  blocked,
  isLeverUpFinished,
  isUnwindFinished,
  latestMintOf,
  depositAfterMint,
  mintCctpBaseUnits,
  maxWithdrawBase,
  PLUME_MIN_REDEEM_BASE,
  unwindWithdrawBase,
  unwindStopReason,
  nextCloseStep,
  nextLeverUpStep,
  nextUnwindStep,
  planLeverUp,
  planUnwind,
  redemptionArrivedBase,
  UNWIND_KIND,
  UNWIND_STEP,
  unwindRedeemAmount,
  unwindRepayOf,
  usdcDeliveredBase,
} from '../shared/nopal-rounds.js'
import { borrowCapacity, LOOP_SIGNING_WINDOW_MS, obligationRawAmountBaseUnits, verifyFeeAccountDeltas } from './loop.js'
import { getLive, getSnapshot, obligationByWallet, refreshMarketForExecution, reserveOf } from './market.js'
import { HISTORY, read } from './storage.js'
import {
  PlumeError,
  PlumeRefusedError,
  buildAsyncRedeemRequest,
  checkRedeemRecipient,
  buildMint,
  buildRedeem,
  checkCctpRecipient,
  nestBaseUrl,
  quoteAsyncRedeem,
  quoteMint,
  quoteRedeem,
  statusBySignature,
  verifyPlumeTransaction,
  verifyWalletDeltas,
} from './plume.js'
import { nopalLoopStore } from './nopal-loop-store.js'
import {
  feeTransferInstruction,
  PlumeFeeConfigError,
  plumeFeeAccount,
  plumeFeeAmount,
  plumeFeeBps,
  USDC,
} from './fee-transfer.js'
import { carryStatus } from './strategy.js'
import {
  compileAtomicTransaction,
  sendSigned,
  simulateAtomicTransaction,
  txStatus,
  txStatusStrict,
  UserError,
} from './tx.js'
import { transactionMessageBytesFromBase64 } from './tx-intent.js'
import { ataOf } from './account.js'
import { rpc } from './rpc.js'
import { signedTransactionSignature, DefiniteSendRefusal, SendOutcomeUnknownError } from './send-safety.js'
import { noteBuilt } from './relay.js'
import { envApy, loopCapError, loopCollateralPrice, loopMaxFunding, overLoopCap, priceYieldOf } from './loop-limits.js'

export const NOPAL_MARKET_ID = 'sol-nopal-usdc'
export const NOPAL_LOOP = loopByMarket(NOPAL_MARKET_ID)
export const NOPAL_MAX_LEVERAGE = NOPAL_LOOP.maxLeverage // 3x (config.js, GAP-B03)
export const NOPAL_SLUG = 'nest-opal-vault' // the Nest vault for nOPAL (plume.js quotes and builds against it)
export const DEFAULT_NOPAL_LOOP_MAX_DEBT = '100000'
// program-evidence.md: the round's Solana fees (0.0000875 SOL) x SOL price / the 10 bps Nysa fee = 4.887 at $55.8558 (2026-12-15),
// rounded up. Plume's minimums do not bind. Above SOL of about $57.1 the formula gives 6: re-run it before production.
export const DEFAULT_NOPAL_MIN_ROUND_USDC = '5'
// 10 USDC: the quote that reads the mint rate and checks the fee model (program-evidence.md, Mint).
const SAMPLE_MINT_BASE_UNITS = 10_000_000n
// The round plan's amounts are 6-decimal base units; Plume's quote must say so for its shares too.
const SHARE_DECIMALS = 6

const USDC_AMOUNT = /^\d+(\.\d{1,6})?$/
const NOPAL_AMOUNT = /^\d+(\.\d{1,6})?$/

// A setting that is set but not valid stops the preview with a reason (D13): it never falls back silently. The reason is
// `plume-fee-config` for PLUME_FEE_BPS (as the Plume routes) and `nopal-setting` for the others.
export class NopalSettingError extends Error {
  constructor(message, reason = 'nopal-setting') {
    super(message)
    this.name = 'NopalSettingError'
    this.reason = reason
  }
}

// Reads NOPAL_LOOP_MAX_DEBT (USDC, default 100,000), NOPAL_MIN_ROUND_USDC (USDC, default 5) and PLUME_FEE_BPS (integer
// 0 to 100, default 10, parsed by plumeFeeBps in server/fee-transfer.js). Throws NopalSettingError for an invalid value;
// its message names the setting and never echoes the value the operator set.
export function parseNopalLoopSettings(env = process.env) {
  const value = (name, fallback) => {
    const raw = env[name]
    return raw == null || String(raw).trim() === '' ? fallback : String(raw).trim()
  }
  const maxDebt = value('NOPAL_LOOP_MAX_DEBT', DEFAULT_NOPAL_LOOP_MAX_DEBT)
  if (!USDC_AMOUNT.test(maxDebt) || new Decimal(maxDebt).lte(0))
    throw new NopalSettingError('NOPAL_LOOP_MAX_DEBT must be a positive USDC amount, for example 100000.')
  const minRound = value('NOPAL_MIN_ROUND_USDC', DEFAULT_NOPAL_MIN_ROUND_USDC)
  if (!USDC_AMOUNT.test(minRound) || new Decimal(minRound).lte(0))
    throw new NopalSettingError('NOPAL_MIN_ROUND_USDC must be a positive USDC amount, for example 5.')
  let feeBps
  try {
    feeBps = plumeFeeBps(env)
  } catch (error) {
    if (error instanceof PlumeFeeConfigError) throw new NopalSettingError(error.message, error.reason)
    throw error
  }
  return { maxDebtUsdc: maxDebt, minRoundUsdc: minRound, plumeFeeBps: feeBps }
}

// The nOPAL collateral yield for carry: the measured price yield once a week of oracle history exists, else <TOKEN>_APY
// (NOPAL_APY). Null when neither exists: the preview then refuses with carry-unavailable instead of a carry without it.
export async function readNopalYield({ env = process.env, readFile = read } = {}) {
  let history
  try {
    history = JSON.parse((await readFile(HISTORY)) ?? '{}')
  } catch {
    return envApy(NOPAL_LOOP, env) // an unreadable history: the env fallback applies
  }
  return priceYieldOf(NOPAL_LOOP, history, env)
}

// What the preview reads from the Plume Vaults Market: the nOPAL oracle price, the USDC reserve's capacity and rates,
// and the nOPAL reserve's LTVs, supply APR and deposit room. Token amounts are in tokens (not base units), as in
// server/loop.js.
export function readNopalMarket({ snapshot = getSnapshot(), live = getLive } = {}) {
  const liveMarket = live({ id: NOPAL_MARKET_ID })
  const { market } = liveMarket
  const collateral = TOKENS[NOPAL_LOOP.collateral]
  const debt = TOKENS[NOPAL_LOOP.debt]
  const collReserve = reserveOf(market, collateral)
  const debtReserve = reserveOf(market, debt)
  const n = (value) => (typeof value === 'number' ? value : Number(String(value)))
  const tokens = (value) => n(value) / n(debtReserve.getMintFactor())
  // FR-05: the reserve's deposit limit less its total supply, in nOPAL (the limit is in base units, as the supply is).
  const nopalTokens = (value) => new Decimal(String(value)).div(new Decimal(String(collReserve.getMintFactor())))
  const depositRoomNopal = Decimal.max(
    nopalTokens(collReserve.state.config.depositLimit).minus(nopalTokens(collReserve.getTotalSupply())),
    0,
  ).toFixed()
  const reserves = snapshot?.reserves?.[NOPAL_MARKET_ID] ?? {}
  const supplyAPR = reserves[collateral.token_id]?.supplyAPR
  return {
    collateralPriceUsd: String(collReserve.getOracleMarketPrice()),
    fundingPriceUsd: loopCollateralPrice(NOPAL_MARKET_ID, collateral.token_id, snapshot),
    maxLtvPct: Number(collReserve.stats.loanToValue) * 100,
    liquidationLtvPct: Number(collReserve.stats.liquidationThreshold) * 100,
    capacityUsdc: borrowCapacity({
      available: tokens(debtReserve.getLiquidityAvailableAmount()),
      borrowed: tokens(debtReserve.getBorrowedAmount()),
      totalSupply: tokens(debtReserve.getTotalSupply()),
      borrowLimit: tokens(debtReserve.stats.reserveBorrowLimit),
      utilizationLimitPct: n(debtReserve.state.config.utilizationLimitBlockBorrowingAbovePct),
    }),
    borrowedUsdc: tokens(debtReserve.getBorrowedAmount()),
    borrowFeeRatio: String(debtReserve.getBorrowFee()),
    borrowAprPct: Number.isFinite(reserves[debt.token_id]?.borrowAPR) ? reserves[debt.token_id].borrowAPR : null,
    collateralSupplyAprPct: Number.isFinite(supplyAPR) ? supplyAPR : null,
    depositRoomNopal,
    snapshotUpdatedAt: snapshot?.updatedAt ?? 0,
    debtAddress: debtReserve.address,
    debtDecimals: debt.decimals,
    market,
    now: liveMarket.now,
  }
}

// Chain debt (USDC) of the loops opened through Nysa, read from each tracked obligation. An obligation that cannot be
// loaded (null: closed, or not readable) counts as no debt. `load` is injectable for tests.
// One batched read of every tracked obligation (KaminoObligation.loadAll). `load` (one obligation at a time) is injectable
// for tests.
const loadObligations = (market, addresses, now) => KaminoObligation.loadAll(market, addresses, now)
export async function trackedDebtUsdc(
  obligations,
  { market, debtAddress, debtDecimals, now, load = null, loadAll = loadObligations } = {},
) {
  if (!obligations.length) return '0'
  const loaded = load
    ? await Promise.all(obligations.map((tracked) => load(market, tracked.obligation, now)))
    : await loadAll(
        market,
        obligations.map((tracked) => address(tracked.obligation)),
        now,
      )
  let total = new Decimal(0)
  for (const obligation of loaded) {
    if (!obligation) continue
    const raw = obligation.getBorrowByReserve(address(debtAddress))?.amount ?? 0
    total = total.plus(new Decimal(String(raw)).div(new Decimal(10).pow(debtDecimals)))
  }
  return total.toFixed()
}

// The Plume mint terms: the rate (USDC per nOPAL) from a quote of 10 USDC. The quote is refused unless its fee model is
// the one the round plan uses (CCTP 1 bp, no vault deposit fee) and its share token is nOPAL with 6 decimals.
export async function plumeMintRate({
  quote = quoteMint,
  env,
  signal,
  nopalMint = TOKENS[NOPAL_LOOP.collateral].mint,
} = {}) {
  const data = await quote(
    { slug: NOPAL_SLUG, rawAmountUsdc: String(SAMPLE_MINT_BASE_UNITS), finality: 'fast' },
    { env, signal },
  )
  if (data.shareTokenAddress !== nopalMint)
    throw new PlumeError('plume-schema', 'Plume quoted a share token other than nOPAL.')
  if (data.shareDecimals !== SHARE_DECIMALS)
    throw new PlumeError('plume-schema', `Plume quoted nOPAL shares with ${data.shareDecimals} decimals, not 6.`)
  if (BigInt(data.cctpFeeAmount) !== mintCctpBaseUnits(SAMPLE_MINT_BASE_UNITS) || data.vaultDepositFeeAmount !== '0')
    throw new PlumeError(
      'plume-fee-config',
      'Plume quoted fees the round plan does not model (CCTP 1 bp, no vault fee).',
    )
  return {
    rateUsdcPerNopal: new Decimal(data.rate).div(new Decimal(10).pow(data.rateDecimals)).toFixed(),
    rawRate: data.rate,
    rateDecimals: data.rateDecimals,
    quotedRawAmountUsdc: data.rawAmountUsdc,
  }
}

const sumUsdc = (items) => items.reduce((total, item) => total.plus(item.amountUsdc), new Decimal(0))
// Amounts in the preview: 6-decimal strings, rounded down to the base unit.
const tokenText = (value) => new Decimal(String(value)).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6)

// The carry of the loop: strategy.js carryStatus over the nOPAL reserve's supply APR and the USDC borrow APR, with the
// collateral's native yield (the price yield) added. Callers refuse when the yield is missing or the carry is null.
function carryOf({ leverage, market, yieldInfo }) {
  const pair = { collateral: NOPAL_LOOP.collateral, liability: NOPAL_LOOP.debt }
  const reserves = {
    [NOPAL_LOOP.collateral]: {
      supplyAPR: market.collateralSupplyAprPct,
      nativeApy: yieldInfo.apy,
      nativeApySource: yieldInfo.source,
    },
    [NOPAL_LOOP.debt]: { borrowAPR: market.borrowAprPct },
  }
  return carryStatus(reserves, pair, leverage, NOPAL_MARKET_ID, market.snapshotUpdatedAt)
}

const NO_ROUND_MESSAGE = {
  [LIMIT_DEPOSIT_CAP]: 'No round fits: the nOPAL deposit room of the reserve is used up.',
  [LIMIT_DEBT_CAP]: 'No round fits: the total nOPAL loop debt room is used up.',
  [LIMIT_RESERVE]: 'No round fits: the USDC reserve has no capacity left.',
}

// Previews an nOPAL loop of `fundingAmount` nOPAL at `leverage`. Returns the round plan with its prompts, time, fees,
// the caps and room, and refusals with reason codes (D13). Refusals return a result with `available: false`. Invalid
// inputs throw UserError, the beta funding cap throws UserError (as the loop routes do), and a setting that is set
// but invalid throws NopalSettingError with its reason.
export async function previewNopalLoop({
  wallet = null,
  fundingAmount,
  leverage,
  env = process.env,
  now = Date.now(),
  signal,
  deps = {},
} = {}) {
  const settings = parseNopalLoopSettings(env)
  const {
    readMarket = () => readNopalMarket(),
    quote = quoteMint,
    store = nopalLoopStore,
    tracked = (obligations, market) => trackedDebtUsdc(obligations, market),
    yieldOf = () => readNopalYield({ env }),
  } = deps

  if (typeof fundingAmount !== 'string' || !NOPAL_AMOUNT.test(fundingAmount) || new Decimal(fundingAmount).lte(0))
    throw new UserError('Invalid nOPAL amount: enter a positive amount with up to 6 decimals.')
  const lev = Number(leverage)
  if (!Number.isFinite(lev) || lev <= 1) throw new UserError('Invalid leverage: must be above 1.')

  const refusals = []
  const refuse = (code, message) => refusals.push({ code, message })
  if (lev > NOPAL_MAX_LEVERAGE)
    refuse('leverage-cap', `The nOPAL loop is capped at ${NOPAL_MAX_LEVERAGE}x during the beta.`)

  const market = await readMarket()
  const maxFunding = loopMaxFunding(env)
  if (overLoopCap({ amount: fundingAmount, price: market.fundingPriceUsd, maxFunding }))
    throw new UserError(loopCapError(maxFunding))

  const trackedObligations = await store.trackedObligations()
  const trackedDebt = await tracked(trackedObligations, market)
  const reservations = await store.liveReservations(now)
  const reservedUsdc = sumUsdc(reservations)
  const maxDebt = new Decimal(settings.maxDebtUsdc)
  const roomUsdc = Decimal.max(maxDebt.minus(trackedDebt).minus(reservedUsdc), 0).toFixed()

  // No yield, no carry: the carry is not stated without the nOPAL yield (a refusal, not a carry without it).
  const yieldInfo = await yieldOf()
  const carry = yieldInfo == null ? null : carryOf({ leverage: lev, market, yieldInfo })
  if (carry == null || carry.estimatedCarryPct == null)
    refuse('carry-unavailable', 'Verified nOPAL yield or borrowing cost is unavailable, so the carry cannot be stated.')

  let plan = null
  let plume = null
  if (refusals.length === 0) {
    try {
      plume = await plumeMintRate({ quote, env, signal })
      plan = planLeverUp({
        equity: fundingAmount,
        price: market.collateralPriceUsd,
        targetLeverage: lev,
        maxLtv: market.maxLtvPct / 100,
        capacity: String(market.capacityUsdc),
        debtRoom: roomUsdc,
        depositRoom: market.depositRoomNopal,
        minRound: settings.minRoundUsdc,
        plumeFeeBps: settings.plumeFeeBps,
        mintRate: plume.rateUsdcPerNopal,
        needsSetup: false, // round 1 fits one transaction with the obligation init (program-evidence.md, Round size)
        borrowFeeRatio: market.borrowFeeRatio,
      })
    } catch (error) {
      if (!(error instanceof PlumeError)) throw error
      refuse(error.reason, error.message)
    }
  }
  if (plan && plan.roundCount === 0)
    refuse(
      plan.limit ?? LIMIT_MIN_ROUND,
      NO_ROUND_MESSAGE[plan.limit] ?? 'No round fits: the first borrow is below the minimum round.',
    )

  const limitOf = plan?.limit ?? null
  return {
    marketId: NOPAL_MARKET_ID,
    loopId: NOPAL_LOOP.id,
    wallet,
    fundingNopal: fundingAmount,
    leverage: lev,
    available: refusals.length === 0,
    refusals,
    plan,
    fees: {
      plumeCctpBps: PLUME_MINT_CCTP_BPS,
      nysaBps: settings.plumeFeeBps,
      nysaFeeUsdc: plan?.totalNysaFeeUsdc ?? null,
      plumeCctpUsdc: plan?.totalPlumeCctpUsdc ?? null,
    },
    plume,
    room: {
      maxDebtUsdc: tokenText(settings.maxDebtUsdc),
      trackedDebtUsdc: tokenText(trackedDebt),
      reservedUsdc: tokenText(reservedUsdc),
      roomUsdc: tokenText(roomUsdc),
    },
    reserve: {
      capacityUsdc: tokenText(market.capacityUsdc),
      borrowedUsdc: tokenText(market.borrowedUsdc),
      depositRoomNopal: tokenText(market.depositRoomNopal),
      maxLtvPct: market.maxLtvPct,
      liquidationLtvPct: market.liquidationLtvPct,
      priceUsd: market.collateralPriceUsd,
    },
    caps: [
      { code: 'leverage-cap', limit: NOPAL_MAX_LEVERAGE, binding: lev > NOPAL_MAX_LEVERAGE },
      // A funding above the cap throws, so a returned preview never has the cap binding; the limit is shown.
      { code: 'loop-max-funding', limitUsd: maxFunding, binding: false },
      { code: LIMIT_RESERVE, limitUsdc: tokenText(market.capacityUsdc), binding: limitOf === LIMIT_RESERVE },
      { code: LIMIT_DEBT_CAP, limitUsdc: tokenText(roomUsdc), binding: limitOf === LIMIT_DEBT_CAP },
      {
        code: LIMIT_DEPOSIT_CAP,
        limitNopal: tokenText(market.depositRoomNopal),
        binding: limitOf === LIMIT_DEPOSIT_CAP,
      },
      { code: LIMIT_MIN_ROUND, limitUsdc: tokenText(settings.minRoundUsdc), binding: limitOf === LIMIT_MIN_ROUND },
    ],
    carry,
    generatedAt: now,
  }
}

// ---- Rounds (plan Phase 5): the position, the step builders and the step orchestration ---------------------------------
// Every step is built against live state, simulated, and checked before the wallet sees it (NFR-01). A step is recorded
// only after its transaction confirms on Solana (D8). Every refusal is a NopalRoundError with a D13 reason code.

// Kamino's lookup table of the Plume Vaults Market (scripts/plume-nest-probe.js). The simulation confirms it per build.
export const KAMINO_PLUME_MARKET_LUT = 'En4CnNmktWAzmsFVVAdD8ojavj3Z7tcm3Uk9QxPBoFuH'
const NOPAL_MINT = TOKENS[NOPAL_LOOP.collateral].mint
const WAIT_CONFIRM_MS = 30_000
const POLL_CONFIRM_MS = 2_000
const RECONCILE_RPC_MS = 5_000
const CHAIN_DEBT_TIMEOUT_MS = 10_000
const LTV_TOLERANCE = new Decimal('0.0001')
// How long a round's debt room is held while its transaction is built (before issue). A failed build releases it at once.
const RESERVATION_BUILD_WINDOW_MS = 10 * 60_000
const DUST = 2n // base units: klend rounding on a deposit or withdraw
const PENDING_MESSAGE = 'A transaction is still pending. Wait for it to confirm.'

// A refusal of a step: `reason` is a D13 code, `status` the HTTP status the route answers with.
export class NopalRoundError extends Error {
  constructor(reason, message, status = 409) {
    super(message)
    this.name = 'NopalRoundError'
    this.reason = reason
    this.status = status
  }
}

// Decimal USDC or nOPAL to base units (rounded down), and back to a 6-decimal string.
export const toBaseUnits = (value) =>
  BigInt(new Decimal(String(value)).mul(1_000_000).toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed())
export const decimalOf = (base) =>
  new Decimal(String(base)).div(1_000_000).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6)
// The target LTV of a leverage: (L - 1) / L (AC-05.1, D2). At 3x, 66.67%.
export const targetLtvOf = (leverage) => new Decimal(String(leverage)).minus(1).div(new Decimal(String(leverage)))
const minBig = (a, b) => (a < b ? a : b)

const walletAccounts = (position) => [
  { account: position.usdcAccount, mint: USDC.mint },
  { account: position.nopalAccount, mint: NOPAL_MINT },
]
const walletOnly = (tokenDeltas, position) =>
  tokenDeltas.filter((item) => item.account === position.usdcAccount || item.account === position.nopalAccount)
const deltaOf = (tokenDeltas, account) => {
  const hit = tokenDeltas.find((item) => item.account === account)
  return hit ? BigInt(hit.deltaBaseUnits) : 0n
}

// Loan to value at the oracle price: debt (USDC) over collateral value (nOPAL at priceUsd). Null when the value is zero.
export function ltvOf(debtBase, collateralBase, priceUsd) {
  const value = new Decimal(String(collateralBase)).div(1_000_000).mul(new Decimal(String(priceUsd)))
  if (value.lte(0)) return null
  return new Decimal(String(debtBase)).div(1_000_000).div(value)
}

// The LTV of a step must not exceed the target (AC-05.1, NFR-01).
export function checkLtv(ltv, leverage) {
  if (!ltv || ltv.gt(targetLtvOf(leverage).plus(LTV_TOLERANCE)))
    throw new NopalRoundError('nopal-ltv-cap', 'The step would lift the LTV above the target.')
  return ltv
}

// The obligation as the simulation left it: debt and collateral in base units. The simulated owner must be this wallet.
export function decodeObligation(ctx, data) {
  if (!(data instanceof Uint8Array))
    throw new NopalRoundError('nopal-simulation', 'The simulated position is unavailable.')
  let obligation
  try {
    obligation = KaminoObligation.fromAccountData(
      new Map([[ctx.market.getAddress(), ctx.market]]),
      address(ctx.obligationAddress),
      Buffer.from(data),
      ctx.now,
    )
  } catch {
    obligation = null
  }
  if (!obligation || String(obligation.state.owner) !== String(ctx.owner))
    throw new NopalRoundError('nopal-simulation', 'The simulated position could not be read for this wallet.')
  return {
    debtBase: BigInt(obligationRawAmountBaseUnits(obligation.getBorrowByReserve(ctx.debtReserve.address)?.amount ?? 0)),
    collateralBase: BigInt(
      obligationRawAmountBaseUnits(obligation.getDepositByReserve(ctx.collateralReserve.address)?.amount ?? 0),
    ),
  }
}

// The wallet's USDC and nOPAL deltas and, for a fee, the fee account's delta (server/loop.js, server/plume.js). The fee
// account is checked on its own; the wallet check covers the two wallet accounts only.
export function checkWalletAndFee({
  tokenDeltas,
  position,
  feeAccount = null,
  feeBase = 0n,
  feeBps = 0,
  walletUsdc,
  walletNopal,
}) {
  if (feeBase > 0n) {
    try {
      verifyFeeAccountDeltas(
        [{ account: feeAccount, mint: USDC.mint, amountBaseUnits: feeBase.toString(), bps: feeBps }],
        tokenDeltas.filter((item) => item.account === feeAccount),
        { bps: feeBps },
      )
    } catch {
      throw new PlumeRefusedError('plume-delta', 'The simulated Nysa fee does not match the quoted fee.')
    }
  }
  const problem = verifyWalletDeltas(walletOnly(tokenDeltas, position), [
    { mint: USDC.mint, deltaBaseUnits: walletUsdc.toString() },
    { mint: NOPAL_MINT, deltaBaseUnits: walletNopal.toString() },
  ])
  if (problem) throw new PlumeRefusedError('plume-delta', problem)
}

// A borrow round (D3, FR-13, AC-05.3): the wallet receives the borrow less the fee; the fee account receives the fee;
// the wallet deposits its nOPAL; the debt grows by the planned borrow and origination fee; LTV stays at target or below.
export function checkBorrowRound({
  tokenDeltas,
  position,
  feeAccount,
  feeBase,
  feeBps,
  borrowBase,
  depositBase,
  debtAddedBase,
  after,
  priceUsd,
  leverage,
}) {
  checkWalletAndFee({
    tokenDeltas,
    position,
    feeAccount,
    feeBase,
    feeBps,
    walletUsdc: borrowBase - feeBase,
    walletNopal: -depositBase,
  })
  const debtIncrease = after.debtBase - position.debtBase
  // klend stores the debt as a scaled fraction, so the simulated debt can sit a few base units off the borrow on either
  // side (live: 26 units below a 75 USDC borrow). The same 1 bp allowance bounds both sides; a real mismatch is far larger.
  const tolerance = DUST + debtAddedBase / 10_000n
  if (debtIncrease < borrowBase - tolerance || debtIncrease > debtAddedBase + tolerance)
    throw new NopalRoundError('nopal-simulation', 'The simulated debt does not match the planned borrow.')
  const collateralIncrease = after.collateralBase - position.collateralBase
  if (collateralIncrease < depositBase - DUST || collateralIncrease > depositBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated collateral does not match the planned deposit.')
  return { ltv: checkLtv(ltvOf(after.debtBase, after.collateralBase, priceUsd), leverage) }
}

// The final deposit (AC-05.1): nOPAL only, no borrow, no fee. The debt does not grow.
export function checkFinalDeposit({ tokenDeltas, position, depositBase, after, priceUsd, leverage }) {
  checkWalletAndFee({ tokenDeltas, position, walletUsdc: 0n, walletNopal: -depositBase })
  if (after.debtBase > position.debtBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated debt grew on a deposit.')
  const collateralIncrease = after.collateralBase - position.collateralBase
  if (collateralIncrease < depositBase - DUST || collateralIncrease > depositBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated collateral does not match the deposit.')
  return { ltv: checkLtv(ltvOf(after.debtBase, after.collateralBase, priceUsd), leverage) }
}

// Repay from a USDC balance (AC-06.1): the wallet pays the repaid amount, nothing else moves, no fee, and no debt is left.
export function checkRepay({ tokenDeltas, position, requestedBase, after }) {
  const repaidBase = -deltaOf(tokenDeltas, position.usdcAccount)
  if (repaidBase <= 0n || repaidBase > requestedBase)
    throw new NopalRoundError('nopal-simulation', 'The simulated repayment does not match the request.')
  checkWalletAndFee({ tokenDeltas, position, walletUsdc: -repaidBase, walletNopal: 0n })
  if (after.debtBase > DUST) throw new NopalRoundError('nopal-simulation', 'The repayment leaves debt owed.')
  return { repaidBase }
}

// Withdraw all nOPAL once the debt is zero (AC-06.1): the wallet receives the whole deposit, nothing else moves.
export function checkWithdrawRest({ tokenDeltas, position }) {
  if (position.debtBase > 0n)
    throw new NopalRoundError('nopal-debt-open', 'The debt must be repaid before the nOPAL is withdrawn.')
  const withdrawn = deltaOf(tokenDeltas, position.nopalAccount)
  if (withdrawn < position.collateralBase - DUST || withdrawn > position.collateralBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated withdrawal does not return all the nOPAL.')
  checkWalletAndFee({ tokenDeltas, position, walletUsdc: 0n, walletNopal: withdrawn })
  return { withdrawnBase: withdrawn }
}

// The wallet's position and balances from chain (base units): debt and collateral of its Multiply obligation (D1),
// whether its Kamino UserMetadata exists, and the wallet's USDC and nOPAL. Nothing is written.
export async function nopalContext(wallet) {
  let owner
  try {
    owner = address(String(wallet))
  } catch {
    throw new UserError('Invalid wallet address.')
  }
  await refreshMarketForExecution()
  const marketConfig = loopMarket(NOPAL_LOOP)
  const { market, now } = getLive(marketConfig)
  const collateral = TOKENS[NOPAL_LOOP.collateral]
  const debt = TOKENS[NOPAL_LOOP.debt]
  const collateralReserve = reserveOf(market, collateral)
  const debtReserve = reserveOf(market, debt)
  const multiply = getObligationType(
    market,
    ObligationTypeTag.Multiply,
    some(collateralReserve.address),
    some(debtReserve.address),
  )
  const obligationAddress = String(await multiply.toPda(address(String(market.getAddress())), owner))
  return {
    wallet: String(wallet),
    owner,
    market,
    now,
    collateral,
    debt,
    collateralReserve,
    debtReserve,
    multiply,
    obligationAddress,
  }
}

export async function readNopalPosition(wallet, ctx = null) {
  const c = ctx ?? (await nopalContext(wallet))
  const [, metadata] = await c.market.getUserMetadata(c.owner)
  if (metadata && String(metadata.owner) !== c.wallet)
    throw new NopalRoundError('nopal-metadata-owner', 'The Kamino UserMetadata belongs to another wallet.', 409)
  const obligation = await obligationByWallet(c.market, c.owner, c.multiply, c.now)
  const debtBase = obligation
    ? BigInt(obligationRawAmountBaseUnits(obligation.getBorrowByReserve(c.debtReserve.address)?.amount ?? 0))
    : 0n
  const collateralBase = obligation
    ? BigInt(obligationRawAmountBaseUnits(obligation.getDepositByReserve(c.collateralReserve.address)?.amount ?? 0))
    : 0n
  const usdcAccount = String(await ataOf(c.wallet, USDC.mint, TOKEN_PROGRAM_ADDRESS))
  const nopalAccount = String(await ataOf(c.wallet, NOPAL_MINT, TOKEN_PROGRAM_ADDRESS))
  const [usdc, nopal] = await Promise.all([
    fetchMaybeToken(rpc, address(usdcAccount), { commitment: 'confirmed' }),
    fetchMaybeToken(rpc, address(nopalAccount), { commitment: 'confirmed' }),
  ])
  return {
    ...c,
    metadataExists: !!metadata,
    obligationExists: !!obligation,
    debtBase,
    collateralBase,
    walletUsdcBase: usdc.exists ? BigInt(usdc.data.amount) : 0n,
    walletNopalBase: nopal.exists ? BigInt(nopal.data.amount) : 0n,
    usdcAccount,
    nopalAccount,
  }
}

async function compileRound(wallet, instructions, axn) {
  const lookupTables = [...new Set([...(axn.luts ?? []).map(String), KAMINO_PLUME_MARKET_LUT])]
  return compileAtomicTransaction({ wallet, instructions, lookupTables })
}
const kaminoCommon = (ctx) => ({
  kaminoMarket: ctx.market,
  owner: createNoopSigner(ctx.owner),
  obligation: ctx.multiply,
  useV2Ixs: true,
  scopeRefreshConfig: undefined,
  currentLedgerInstant: ctx.now,
  initUserMetadata: { skipInitialization: false, skipLutCreation: true },
})

// Issues a step's intent and notes the wallet as built: relayRefusal (relay.js) refuses a signed transaction from a wallet
// that has no recent build, as it does for the lending and Get nOPAL builds.
export function issueStepIntent(intentStore, input) {
  const intent = intentStore.issue(input)
  noteBuilt(input.wallet)
  return intent
}

// The borrow round: deposit `depositBase` nOPAL, borrow `borrowBase` USDC, pay `feeBase` to the Nysa fee account in the same
// transaction (D3, FR-13). `debtAddedBase` is the planned debt increase (borrow plus klend's origination fee).
export async function buildBorrowRound({
  ctx,
  depositBase,
  borrowBase,
  feeBase,
  feeAccount,
  feeBps,
  debtAddedBase,
  leverage,
  priceUsd,
}) {
  const axn = await KaminoAction.buildDepositAndBorrowTxns({
    ...kaminoCommon(ctx),
    depositAmount: depositBase.toString(),
    depositReserveAddress: ctx.collateralReserve.address,
    borrowAmount: borrowBase.toString(),
    borrowReserveAddress: ctx.debtReserve.address,
    referrer: none(),
  })
  const instructions = KaminoAction.actionToIxs(axn)
  const tokenAccounts = walletAccounts(ctx)
  if (feeBase > 0n) {
    instructions.push(await feeTransferInstruction(ctx.wallet, feeBase.toString(), feeAccount.account))
    tokenAccounts.push({ account: feeAccount.account, mint: USDC.mint })
  }
  const compiled = await compileRound(ctx.wallet, instructions, axn)
  const simulated = await simulateAtomicTransaction({ compiled, accounts: [ctx.obligationAddress], tokenAccounts })
  const after = decodeObligation(ctx, simulated.accountData.get(ctx.obligationAddress))
  const { ltv } = checkBorrowRound({
    tokenDeltas: simulated.tokenDeltas,
    position: ctx,
    feeAccount: feeBase > 0n ? feeAccount.account : null,
    feeBase,
    feeBps,
    borrowBase,
    depositBase,
    debtAddedBase,
    after,
    priceUsd,
    leverage,
  })
  return {
    tx: compiled.tx,
    size: compiled.size,
    obligationAddress: ctx.obligationAddress,
    checks: {
      walletUsdcDelta: deltaOf(simulated.tokenDeltas, ctx.usdcAccount).toString(),
      walletNopalDelta: deltaOf(simulated.tokenDeltas, ctx.nopalAccount).toString(),
      feeDelta: feeBase > 0n ? deltaOf(simulated.tokenDeltas, feeAccount.account).toString() : '0',
      debtAfterBase: after.debtBase.toString(),
      collateralAfterBase: after.collateralBase.toString(),
      ltvAfterPct: ltv.mul(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber(),
    },
  }
}

// The round's Plume mint of `amountBase` USDC, verified as Phase 3 verifies it (D5, NFR-01). Built only after the round's borrow
// confirmed, so the USDC is in the wallet. No Nysa fee here: the fee was paid in the borrow transaction.
export async function buildRoundMint({ wallet, position, amountBase, signal }) {
  const amount = BigInt(amountBase)
  if (amount <= 0n || position.walletUsdcBase < amount)
    throw new NopalRoundError('nopal-usdc-short', 'The USDC for this mint is not in the wallet yet.')
  const quote = await quoteMint({ slug: NOPAL_SLUG, rawAmountUsdc: amount.toString(), finality: 'fast' }, { signal })
  const build = await buildMint(
    {
      slug: NOPAL_SLUG,
      rawAmountUsdc: amount.toString(),
      receiver: wallet,
      finality: 'fast',
      skipSimulation: true,
    },
    { signal },
  )
  // The Solana leg moves USDC only; the nOPAL arrives on Solana later over the OFT (GAP-N10, quote shareAmount).
  await verifyPlumeTransaction('mint', build.txBase64, {
    wallet,
    simulate: simulateAtomicTransaction,
    tokenAccounts: walletAccounts(position),
    expected: [
      { mint: USDC.mint, deltaBaseUnits: (-amount).toString() },
      { mint: NOPAL_MINT, deltaBaseUnits: '0' },
    ],
  })
  checkCctpRecipient(build.txBase64, wallet)
  return { tx: build.txBase64, amountBaseUnits: amount.toString(), expectedNopalBase: String(quote.shareAmount) }
}

export async function buildFinalDepositRound({ ctx, depositBase, leverage, priceUsd }) {
  const axn = await KaminoAction.buildDepositTxns({
    ...kaminoCommon(ctx),
    amount: depositBase.toString(),
    reserveAddress: ctx.collateralReserve.address,
    referrer: none(),
  })
  const compiled = await compileRound(ctx.wallet, KaminoAction.actionToIxs(axn), axn)
  const simulated = await simulateAtomicTransaction({
    compiled,
    accounts: [ctx.obligationAddress],
    tokenAccounts: walletAccounts(ctx),
  })
  const after = decodeObligation(ctx, simulated.accountData.get(ctx.obligationAddress))
  checkFinalDeposit({ tokenDeltas: simulated.tokenDeltas, position: ctx, depositBase, after, priceUsd, leverage })
  return { tx: compiled.tx, size: compiled.size, obligationAddress: ctx.obligationAddress }
}

// Repay from a USDC balance: one transaction, no Nysa fee (AC-06.1). The repaid amount is what the wallet's USDC moved.
export async function buildRepayRound({ ctx, amountBase }) {
  const axn = await KaminoAction.buildRepayTxns({
    ...kaminoCommon(ctx),
    amount: amountBase.toString(),
    reserveAddress: ctx.debtReserve.address,
  })
  const compiled = await compileRound(ctx.wallet, KaminoAction.actionToIxs(axn), axn)
  const simulated = await simulateAtomicTransaction({
    compiled,
    accounts: [ctx.obligationAddress],
    tokenAccounts: walletAccounts(ctx),
  })
  const after = decodeObligation(ctx, simulated.accountData.get(ctx.obligationAddress))
  const { repaidBase } = checkRepay({
    tokenDeltas: simulated.tokenDeltas,
    position: ctx,
    requestedBase: amountBase,
    after,
  })
  return { tx: compiled.tx, size: compiled.size, obligationAddress: ctx.obligationAddress, repaidBase }
}

// Withdraw all nOPAL once the debt is zero (AC-06.1). The amount is the obligation's whole deposit.
export async function buildWithdrawRestRound({ ctx }) {
  const axn = await KaminoAction.buildWithdrawTxns({
    ...kaminoCommon(ctx),
    amount: ctx.collateralBase.toString(),
    reserveAddress: ctx.collateralReserve.address,
    referrer: none(),
  })
  const compiled = await compileRound(ctx.wallet, KaminoAction.actionToIxs(axn), axn)
  const simulated = await simulateAtomicTransaction({
    compiled,
    accounts: [ctx.obligationAddress],
    tokenAccounts: walletAccounts(ctx),
  })
  const { withdrawnBase } = checkWithdrawRest({ tokenDeltas: simulated.tokenDeltas, position: ctx })
  return { tx: compiled.tx, size: compiled.size, obligationAddress: ctx.obligationAddress, withdrawnBase }
}

// Reserves a borrow inside the store's queue (D9): chain debt of the tracked obligations, live reservations and this borrow
// must fit NOPAL_LOOP_MAX_DEBT. The chain-debt read has a timeout (plan DoD). Writes nothing when refused.
export function reserveRoundBorrow({ store, wallet, ctx, debtAddedBase, maxDebtUsdc, reservationId, expiresAt, now }) {
  const chainDebt = (obligations) => {
    let timer
    return Promise.race([
      trackedDebtUsdc(obligations, {
        market: ctx.market,
        debtAddress: ctx.debtReserve.address,
        debtDecimals: ctx.debt.decimals,
        now: ctx.now,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new NopalRoundError(
                'nopal-chain-timeout',
                'The chain debt of the nOPAL loops could not be read in time. Try again.',
                503,
              ),
            ),
          CHAIN_DEBT_TIMEOUT_MS,
        )
      }),
    ]).finally(() => clearTimeout(timer))
  }
  return store.reserveBorrow({
    id: reservationId,
    wallet,
    amountUsdc: decimalOf(debtAddedBase),
    expiresAt,
    now,
    capUsdc: maxDebtUsdc,
    chainDebt,
  })
}

// Starts a lever-up sequence (US-05): checks the preview, the carry acknowledgement, that the wallet has no open position and
// that the first borrow fits the room, then stores the plan. Nothing is built or sent. An unfinished sequence with the same
// amounts is resumed; with other amounts it is refused (nopal-sequence-active).
export async function startLeverUp({
  wallet,
  fundingAmount,
  leverage,
  acknowledged = false,
  env = process.env,
  store = nopalLoopStore,
  readPosition = readNopalPosition,
  preview = previewNopalLoop,
  now = Date.now(),
  signal,
} = {}) {
  if (typeof fundingAmount !== 'string' || !NOPAL_AMOUNT.test(fundingAmount) || new Decimal(fundingAmount).lte(0))
    throw new UserError('Invalid nOPAL amount: enter a positive amount with up to 6 decimals.')
  if (!Number.isFinite(Number(leverage)) || Number(leverage) <= 1)
    throw new UserError('Invalid leverage: must be above 1.')
  if (acknowledged != null && typeof acknowledged !== 'boolean') throw new UserError('Invalid acknowledgement')
  const equityBase = toBaseUnits(fundingAmount).toString()
  const levered = String(Number(leverage))
  const existing = await store.sequence(wallet)
  if (existing?.plan && !isLeverUpFinished(existing)) {
    if (existing.equityBase !== equityBase || existing.leverage !== levered)
      throw new NopalRoundError(
        'nopal-sequence-active',
        'An nOPAL sequence is already running for this wallet with other amounts. Resume it or stop it first.',
      )
    return { sequence: existing, resumed: true }
  }
  const result = await preview({ wallet, fundingAmount, leverage, env, signal })
  if (!result.available) {
    const first = result.refusals[0]
    throw new NopalRoundError(
      first.code,
      first.message,
      first.code === 'plume-unavailable' || first.code === 'plume-busy' ? 503 : 409,
    )
  }
  if (result.carry?.requiresAcknowledgement && acknowledged !== true)
    throw new NopalRoundError(
      'carry-acknowledgement-required',
      'Acknowledge the carry of this loop before starting it.',
    )
  const position = await readPosition(wallet)
  if (position.debtBase > 0n || position.collateralBase > 0n)
    throw new NopalRoundError(
      'nopal-position-open',
      'This wallet already has an nOPAL position. Close it before starting a new one.',
    )
  const rounds = result.plan.rounds.map((round) => ({
    index: round.index,
    borrowBase: toBaseUnits(round.borrowUsdc).toString(),
    feeBase: toBaseUnits(round.nysaFeeUsdc).toString(),
    mintBase: toBaseUnits(round.mintUsdc).toString(),
    debtAddedBase: toBaseUnits(round.debtAddedUsdc).toString(),
    plannedNopalBase: toBaseUnits(round.nopalMinted).toString(),
  }))
  if (rounds.length === 0) throw new NopalRoundError(result.plan.limit ?? 'nopal-no-round', 'No round fits this loop.')
  if (BigInt(rounds[0].debtAddedBase) > toBaseUnits(result.room.roomUsdc))
    throw new NopalRoundError('nopal-debt-cap', 'The first borrow is above the debt room left.')
  const started = await store.startSequence({
    wallet,
    plan: { targetLtvPct: result.plan.targetLtvPct, rounds, prompts: result.plan.prompts },
    equityBase,
    leverage: levered,
    now,
  })
  if (!started.ok)
    throw new NopalRoundError('nopal-sequence-active', 'An nOPAL sequence is already running for this wallet.')
  return { sequence: started.sequence, resumed: false }
}

// Plume's status of a round's mint (statusBySignature, through the Nest budget, D12). Injectable for tests.
const defaultMintStatus = async (signature, opts = {}) => (await statusBySignature('mint', signature, opts)).status

const readNopalPriceUsd = () => String(readNopalMarket().collateralPriceUsd)

// Reads the signature's status and reconciles it (plan Phase 5, D8): confirmed records the step; failed clears the pending
// transaction. A pending one whose blockhash is still valid is left alone; one whose blockhash expired and that is still
// not on chain can never land, so it is cleared and its reservation released.
export async function reconcilePending({
  wallet,
  store = nopalLoopStore,
  now = Date.now(),
  check = txStatusStrict,
  blockhashValid = defaultBlockhashValid,
} = {}) {
  const sequence = await store.sequence(wallet)
  const pending = sequence?.pending
  if (!pending) return null
  // A read that fails says nothing about the chain: the transaction may have landed. Only a read that succeeded and found
  // no transaction, after its blockhash expired, clears the pending record (MUST-FIX 3).
  const read = async () => {
    try {
      return await check(pending.signature)
    } catch {
      return { status: 'unknown' }
    }
  }
  let status = await read()
  if (status.status === 'unknown') return { status: 'unknown', signature: pending.signature }
  if (status.status === 'pending') {
    if (await withinMs(blockhashValid(pending.blockhash), RECONCILE_RPC_MS, true))
      return { status: 'pending', signature: pending.signature }
    status = await read()
    if (status.status === 'unknown') return { status: 'unknown', signature: pending.signature }
    if (status.status === 'pending') {
      await store.clearPending({ wallet, now })
      return { status: 'expired', signature: pending.signature }
    }
  }
  return settlePending({ wallet, store, pending, status, now })
}

async function defaultBlockhashValid(blockhash) {
  return (await rpc.isBlockhashValid(blockhash, { commitment: 'confirmed' }).send()).value
}

// Resolves `promise` to its value, or to `fallback` after `ms`, and treats a rejection as the fallback.
async function withinMs(promise, ms, fallback) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function settlePending({ wallet, store, pending, status, now }) {
  if (status.status === 'confirmed') {
    const result = await store.completeStep({
      wallet,
      signature: pending.signature,
      step: pending.record,
      track: pending.track,
      now,
    })
    return { status: 'confirmed', signature: pending.signature, step: pending.record.kind, duplicate: result.duplicate }
  }
  if (status.status === 'failed') {
    await store.clearPending({ wallet, now })
    return { status: 'failed', signature: pending.signature, error: status.error ?? 'The transaction failed.' }
  }
  return null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitForConfirmation(
  signature,
  { check = txStatus, pollMs = POLL_CONFIRM_MS, timeoutMs = WAIT_CONFIRM_MS } = {},
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let status
    try {
      status = await check(signature)
    } catch {
      status = { status: 'pending' }
    }
    if (status.status !== 'pending') return status
    if (Date.now() >= deadline) return null
    await sleep(pollMs)
  }
}

// The step the lever-up sequence offers now, with its transaction (plan Phase 5). Refusals are NopalRoundError.
// Nothing is recorded here: the step is recorded by sendStep, once its transaction confirms on Solana (D8).
export async function nextStep({
  wallet,
  mode = 'lever',
  intentStore,
  env = process.env,
  now = Date.now(),
  store = nopalLoopStore,
  plumeBlocked = false,
  deps = {},
  signal,
}) {
  const {
    readPosition = readNopalPosition,
    mintStatus = defaultMintStatus,
    feeAccountOf = plumeFeeAccount,
    priceOf = readNopalPriceUsd,
    newId = randomUUID,
    reconcile = {},
    clock = Date.now,
    redeemStatus = defaultRedeemStatus,
    buildRepayRound: closeRepay = buildRepayRound,
    buildWithdrawRestRound: closeWithdrawRest = buildWithdrawRestRound,
  } = deps
  if (!['lever', 'close', 'stop', 'unwind'].includes(mode))
    throw new NopalRoundError('nopal-mode-invalid', 'Unknown step mode.', 400)
  await reconcilePending({ wallet, store, now, ...reconcile })
  if (mode === 'stop') {
    // Stopping a running unwind while a redemption is in flight would orphan it: its USDC is never repaid and no fee is taken,
    // and the next unwind replaces the record. Refused like a close (nopal-redeem-in-flight) until the USDC arrives or Plume
    // reports it failed or refunded.
    // The running unwind as checked here: stopSequence refuses (nopal-step-changed) if it moves on before the stop is written,
    // e.g. a redeem recorded from another tab in between (the same guard as a close over an unwind).
    let unwind = null
    const sequence = await store.sequence(wallet)
    if (sequence?.kind === UNWIND_KIND && !isUnwindFinished(sequence)) {
      const position = await readPosition(wallet)
      if (await redemptionInFlight(sequence, position, redeemStatus))
        throw new NopalRoundError(
          'nopal-redeem-in-flight',
          'A redemption has not delivered its USDC yet. Stop the unwind once its USDC is in the wallet.',
          409,
        )
      unwind = { createdAt: sequence.createdAt, stepCount: (sequence.steps ?? []).length }
    }
    const stopped = await store.stopSequence({ wallet, now, expectUnwind: unwind })
    if (!stopped.ok && stopped.reason === 'nopal-step-changed')
      throw new NopalRoundError(
        'nopal-step-changed',
        'The unwind changed while it was being stopped. Check it again, then stop it.',
        409,
      )
    if (!stopped.ok) throw new NopalRoundError(stopped.reason, PENDING_MESSAGE)
    return { step: 'stopped' }
  }
  if (mode === 'unwind') return nextUnwind({ wallet, intentStore, env, now, store, plumeBlocked, deps, signal })
  const position = await readPosition(wallet)
  const sequence = await store.sequence(wallet)
  if (sequence?.pending) throw new NopalRoundError('nopal-step-pending', PENDING_MESSAGE)
  if (mode === 'close') {
    // The running unwind this close supersedes, as it is now: sendStep refuses the close if it has moved on by then.
    let unwind = null
    if (sequence?.plan && !isLeverUpFinished(sequence)) {
      if (sequence.kind !== UNWIND_KIND)
        throw new NopalRoundError('nopal-sequence-active', 'Stop the lever-up sequence before closing its position.')
      // A running unwind is superseded by the close (repay from balance, then withdraw), but not while its redemption
      // is in flight: that USDC is repaid by the unwind, and the close would need it too (sendStep stops the unwind).
      if (await redemptionInFlight(sequence, position, redeemStatus))
        throw new NopalRoundError(
          'nopal-redeem-in-flight',
          'A redemption has not delivered its USDC yet. Close once its USDC is in the wallet.',
          409,
        )
      unwind = { createdAt: sequence.createdAt, stepCount: (sequence.steps ?? []).length }
    }
    return closeStep({
      wallet,
      position,
      intentStore,
      now,
      newId,
      clock,
      unwind,
      buildRepay: closeRepay,
      buildWithdrawRest: closeWithdrawRest,
    })
  }
  if (!sequence?.plan) throw new NopalRoundError('nopal-no-sequence', 'No nOPAL sequence is running for this wallet.')
  if (sequence.kind === UNWIND_KIND && !isUnwindFinished(sequence))
    throw new NopalRoundError(
      'nopal-sequence-active',
      'An unwind is running for this wallet. Finish it or stop it first.',
    )
  const steps = sequence.steps
  const rounds = sequence.plan.rounds.length
  if (isLeverUpFinished(sequence)) return { step: LEVER_STEP.done, rounds }
  const borrows = steps.filter((step) => step.kind === LEVER_STEP.borrow).length
  const latest = borrows > 0 ? latestMintOf(steps, borrows) : null
  const mintStatuses = {}
  if (latest) mintStatuses[latest.signature] = await mintStatus(latest.signature, { signal })
  const step = nextLeverUpStep(sequence, {
    setupRequired: false,
    walletNopalBase: position.walletNopalBase,
    mintStatus: mintStatuses,
  })
  if (typeof step === 'object') throw new NopalRoundError(step.reason, `The sequence is blocked: ${step.reason}.`)
  if (step === LEVER_STEP.done) return { step, rounds }
  if (step === LEVER_STEP.awaitMint) return { step, round: borrows, rounds, mintStatus: mintStatuses[latest.signature] }
  const s = {
    wallet,
    env,
    now,
    store,
    intentStore,
    position,
    sequence,
    borrows,
    latest,
    mintStatuses,
    rounds,
    leverage: Number(sequence.leverage),
    priceUsd: priceOf(),
    expiresAt: now + LOOP_SIGNING_WINDOW_MS,
    // The 45 s signing window (D10) starts when the transaction is built, not when the request arrived: a build can take
    // minutes on a rate-limited RPC, and the wallet must still have the full window to sign.
    signingWindowEnd: () => clock() + LOOP_SIGNING_WINDOW_MS,
    groupId: newId(),
    feeAccountOf,
    signal,
  }
  if (step === LEVER_STEP.borrow) return borrowStep(s)
  if (step === LEVER_STEP.mint) return mintStep(s)
  if (step === LEVER_STEP.finalDeposit) return finalDepositStep(s)
  throw new NopalRoundError('nopal-step-unknown', 'The sequence has no step to build.')
}

async function borrowStep(s) {
  const round = s.borrows + 1
  const planned = s.sequence.plan.rounds[round - 1]
  const depositBase =
    s.borrows === 0
      ? BigInt(s.sequence.equityBase)
      : depositAfterMint(s.latest.expectedNopalBase, s.position.walletNopalBase, s.latest.nopalBaselineBase)
  if (s.position.walletNopalBase < depositBase)
    throw new NopalRoundError('nopal-deposit-short', 'The wallet holds less nOPAL than this round deposits.')
  const borrowBase = BigInt(planned.borrowBase)
  const feeBps = plumeFeeBps(s.env)
  const feeBase = plumeFeeAmount(borrowBase, feeBps)
  if (feeBase.toString() !== planned.feeBase)
    throw new NopalRoundError('nopal-fee-mismatch', 'The Nysa fee changed since the plan was made. Start again.')
  const debtAddedBase = BigInt(planned.debtAddedBase)
  const feeAccount = feeBase > 0n ? await s.feeAccountOf(s.env) : null
  // The obligation counts toward the debt cap from here, before anything is sent: a confirmation that is not yet recorded
  // cannot escape the cap (D8, FR-14). Its address is the Multiply PDA of the wallet, known before the build.
  await s.store.trackObligation({
    wallet: s.wallet,
    obligation: s.position.obligationAddress,
    market: String(s.position.market.getAddress()),
  })
  const reserved = await reserveRoundBorrow({
    store: s.store,
    wallet: s.wallet,
    ctx: s.position,
    debtAddedBase,
    maxDebtUsdc: parseNopalLoopSettings(s.env).maxDebtUsdc,
    reservationId: s.groupId,
    // The room is held through the build (a build took about 3 minutes under RPC backoff, live); the intent's own window
    // is applied at issue (setReservationExpiry), so a build that runs long cannot lose the room before its send.
    expiresAt: s.now + RESERVATION_BUILD_WINDOW_MS,
    now: s.now,
  })
  if (!reserved.ok)
    throw new NopalRoundError(
      'nopal-debt-cap',
      `This round borrows more than the room left (${reserved.roomUsdc} USDC).`,
    )
  let built
  let intent
  const track = { obligation: s.position.obligationAddress, market: String(s.position.market.getAddress()) }
  try {
    built = await buildBorrowRound({
      ctx: s.position,
      depositBase,
      borrowBase,
      feeBase,
      feeAccount,
      feeBps,
      debtAddedBase,
      leverage: s.leverage,
      priceUsd: s.priceUsd,
    })
    intent = issueStepIntent(s.intentStore, {
      wallet: s.wallet,
      messageBytes: transactionMessageBytesFromBase64(built.tx),
      metadata: {
        kind: 'nopal-round',
        groupId: s.groupId,
        step: LEVER_STEP.borrow,
        round,
        amountBaseUnits: borrowBase.toString(),
        stepCount: s.sequence.steps.length,
        reservationId: s.groupId,
        record: {
          kind: LEVER_STEP.borrow,
          round,
          depositBase: depositBase.toString(),
          borrowBase: borrowBase.toString(),
          feeBase: feeBase.toString(),
          debtAddedBase: debtAddedBase.toString(),
        },
        track,
      },
      expiresAt: s.signingWindowEnd(),
    })
    // The build may have run longer than the reservation's own window: keep the room until the intent expires.
    await s.store.setReservationExpiry({ id: s.groupId, expiresAt: intent.expiresAt, now: s.now })
  } catch (error) {
    await s.store.releaseReservation(s.groupId, s.now)
    throw error
  }
  return {
    step: LEVER_STEP.borrow,
    round,
    rounds: s.rounds,
    tx: built.tx,
    intentId: intent.id,
    expiresAt: intent.expiresAt,
    ltvAfterPct: built.checks.ltvAfterPct,
    borrowUsdc: decimalOf(borrowBase),
    nysaFeeUsdc: decimalOf(feeBase),
    depositNopal: decimalOf(depositBase),
    checks: built.checks,
  }
}

async function mintStep(s) {
  const round = s.borrows
  const planned = s.sequence.plan.rounds[round - 1]
  const retry = s.latest != null && s.mintStatuses[s.latest.signature] === 'refunded'
  const amountBase = retry
    ? minBig(BigInt(s.latest.mintBase ?? planned.mintBase), s.position.walletUsdcBase)
    : BigInt(planned.mintBase)
  if (amountBase <= 0n || s.position.walletUsdcBase < amountBase)
    throw new NopalRoundError('nopal-usdc-short', 'The USDC of this mint is not in the wallet yet.')
  const mint = await buildRoundMint({ wallet: s.wallet, position: s.position, amountBase, signal: s.signal })
  const intent = issueStepIntent(s.intentStore, {
    wallet: s.wallet,
    messageBytes: transactionMessageBytesFromBase64(mint.tx),
    metadata: {
      kind: 'plume-mint',
      groupId: s.groupId,
      step: LEVER_STEP.mint,
      round,
      amountBaseUnits: mint.amountBaseUnits,
      stepCount: s.sequence.steps.length,
      record: {
        kind: LEVER_STEP.mint,
        round,
        mintBase: mint.amountBaseUnits,
        expectedNopalBase: mint.expectedNopalBase,
        // The wallet's nOPAL when this mint was built: whatever arrives above it is the mint's delivery (review round 2).
        nopalBaselineBase: s.position.walletNopalBase.toString(),
        retryOf: retry ? s.latest.signature : null,
      },
    },
    expiresAt: s.signingWindowEnd(),
  })
  return {
    step: LEVER_STEP.mint,
    round,
    rounds: s.rounds,
    tx: mint.tx,
    intentId: intent.id,
    expiresAt: intent.expiresAt,
    mintUsdc: decimalOf(amountBase),
    expectedNopal: decimalOf(mint.expectedNopalBase),
    retry,
  }
}

async function finalDepositStep(s) {
  const depositBase = depositAfterMint(
    s.latest.expectedNopalBase,
    s.position.walletNopalBase,
    s.latest.nopalBaselineBase,
  )
  if (s.position.walletNopalBase < depositBase)
    throw new NopalRoundError('nopal-deposit-short', 'The wallet holds less nOPAL than the last mint delivered.')
  const built = await buildFinalDepositRound({
    ctx: s.position,
    depositBase,
    leverage: s.leverage,
    priceUsd: s.priceUsd,
  })
  const intent = issueStepIntent(s.intentStore, {
    wallet: s.wallet,
    messageBytes: transactionMessageBytesFromBase64(built.tx),
    metadata: {
      kind: 'nopal-round',
      groupId: s.groupId,
      step: LEVER_STEP.finalDeposit,
      round: s.rounds,
      amountBaseUnits: depositBase.toString(),
      stepCount: s.sequence.steps.length,
      record: { kind: LEVER_STEP.finalDeposit, round: s.rounds, depositBase: depositBase.toString() },
    },
    expiresAt: s.signingWindowEnd(),
  })
  return {
    step: LEVER_STEP.finalDeposit,
    round: s.rounds,
    rounds: s.rounds,
    tx: built.tx,
    intentId: intent.id,
    expiresAt: intent.expiresAt,
    depositNopal: decimalOf(depositBase),
  }
}

// Repay from balance, then withdraw all nOPAL (AC-06.1). Stateless: the next close step comes from chain.
async function closeStep({
  wallet,
  position,
  intentStore,
  now,
  newId,
  clock,
  unwind = null,
  buildRepay = buildRepayRound,
  buildWithdrawRest = buildWithdrawRestRound,
}) {
  const step = nextCloseStep({ debtBase: position.debtBase, collateralBase: position.collateralBase })
  if (step === LEVER_STEP.done) return { step, rounds: 0 }
  const signingWindowEnd = () => clock() + LOOP_SIGNING_WINDOW_MS
  const groupId = newId()
  if (step === LEVER_STEP.repay) {
    const debt = position.debtBase
    if (position.walletUsdcBase < debt)
      throw new NopalRoundError(
        'repay-balance-short',
        `Repaying needs ${decimalOf(debt)} USDC in the wallet; it holds ${decimalOf(position.walletUsdcBase)}.`,
      )
    // The buffer covers interest accrued since the read; klend repays no more than the debt owed.
    const amountBase = minBig(position.walletUsdcBase, debt + debt / 10_000n + DUST)
    const built = await buildRepay({ ctx: position, amountBase })
    const intent = issueStepIntent(intentStore, {
      wallet,
      messageBytes: transactionMessageBytesFromBase64(built.tx),
      metadata: {
        kind: 'nopal-round',
        mode: 'close',
        groupId,
        step: LEVER_STEP.repay,
        amountBaseUnits: built.repaidBase.toString(),
        record: { kind: LEVER_STEP.repay, repaidBase: built.repaidBase.toString() },
        unwind,
      },
      expiresAt: signingWindowEnd(),
    })
    return {
      step,
      tx: built.tx,
      intentId: intent.id,
      expiresAt: intent.expiresAt,
      repayUsdc: decimalOf(built.repaidBase),
    }
  }
  const built = await buildWithdrawRest({ ctx: position })
  const intent = issueStepIntent(intentStore, {
    wallet,
    messageBytes: transactionMessageBytesFromBase64(built.tx),
    metadata: {
      kind: 'nopal-round',
      mode: 'close',
      groupId,
      step: LEVER_STEP.withdrawRest,
      amountBaseUnits: built.withdrawnBase.toString(),
      record: { kind: LEVER_STEP.withdrawRest, withdrawnBase: built.withdrawnBase.toString() },
      unwind,
    },
    expiresAt: signingWindowEnd(),
  })
  return {
    step,
    tx: built.tx,
    intentId: intent.id,
    expiresAt: intent.expiresAt,
    withdrawNopal: decimalOf(built.withdrawnBase),
  }
}

// Relays the wallet-signed step and waits for its confirmation. The pending record is written before the send, so a crash
// after the send cannot repeat a borrow: the next call reconciles it against the chain. A refusal before the network
// clears it; an unknown outcome leaves it for reconciliation.
export async function sendStep({
  wallet,
  tx,
  intentId,
  intentStore,
  now = Date.now(),
  store = nopalLoopStore,
  deps = {},
}) {
  const { send = sendSigned, check = txStatus, pollMs, timeoutMs } = deps
  const intent = intentStore.peek(intentId)
  if (!intent || intent.wallet !== wallet)
    throw new NopalRoundError('nopal-intent-expired', 'This step expired. Start it again.', 409)
  const meta = intent.metadata
  const sequence = await store.sequence(wallet)
  if (sequence?.pending) throw new NopalRoundError('nopal-step-pending', PENDING_MESSAGE)
  if (meta.mode !== 'close' && (sequence?.steps?.length ?? 0) !== meta.stepCount)
    throw new NopalRoundError(
      'nopal-step-changed',
      'The sequence changed since this step was built. Start the step again.',
    )
  let signature
  try {
    signature = signedTransactionSignature(tx, wallet)
  } catch (error) {
    throw new NopalRoundError('nopal-signature', error?.message ?? 'The signed transaction is invalid.', 400)
  }
  const pending = {
    signature,
    intentId,
    step: meta.step,
    record: meta.record,
    track: meta.track ?? null,
    reservationId: meta.reservationId ?? meta.groupId,
    blockhash: blockhashOfTransaction(tx),
    sentAt: now,
  }
  // A borrow's room is checked in the same queued operation as the pending write: superseded or lapsed room is refused
  // (FR-14), so the send cannot go without its own room.
  // A close over a running unwind supersedes it: the unwind is stopped in the same queued operation (store.setPending).
  // An unwind step, and a close over an unwind, are checked against that unwind inside the same queued operation too: the
  // unwind must still be running, with the step count and sequence the intent was built over (nothing is written otherwise).
  const stopUnwind = meta.mode === 'close' && sequence?.kind === UNWIND_KIND && !isUnwindFinished(sequence)
  const unwindOf =
    meta.mode === 'unwind'
      ? { createdAt: meta.sequenceCreatedAt, stepCount: meta.stepCount }
      : meta.mode === 'close'
        ? (meta.unwind ?? null)
        : null
  // A close built with no unwind running is refused if an unwind has started since (nothing written): the close would
  // otherwise run beside that unwind, which it did not account for (nopal-step-changed).
  const set = await store.setPending({
    wallet,
    pending,
    requireReservationId: meta.reservationId ? meta.reservationId : null,
    stopUnwind,
    requireUnwind: meta.mode === 'unwind' || unwindOf != null,
    expectUnwind: unwindOf,
    refuseUnwind: meta.mode === 'close' && meta.unwind == null,
    now,
  })
  if (!set.ok && set.reason === 'nopal-intent-superseded')
    throw new NopalRoundError(
      'nopal-intent-superseded',
      'This step was replaced by a newer build or its room lapsed. Continue to build it again.',
      409,
    )
  if (!set.ok && set.reason === 'nopal-step-changed')
    throw new NopalRoundError(
      'nopal-step-changed',
      'The sequence changed since this step was built. Start the step again.',
      409,
    )
  if (!set.ok && set.reason === 'nopal-sequence-inconsistent')
    throw new NopalRoundError(
      'nopal-sequence-inconsistent',
      'The unwind this step was built for is no longer running (it was stopped or finished). Start again.',
      409,
    )
  if (!set.ok) throw new NopalRoundError('nopal-step-pending', PENDING_MESSAGE)
  try {
    await send({ tx, wallet, intentStore, intentId, requireIntent: true, intentKind: meta.kind })
  } catch (error) {
    if (error instanceof DefiniteSendRefusal) {
      await store.clearPending({ wallet, now })
      throw new NopalRoundError('nopal-relay-refused', error.message, 400)
    }
    // Unknown outcome (SendOutcomeUnknownError or other): the transaction may have landed. Reconciliation decides.
    return { status: 'pending', signature, step: meta.step, sent: 'unknown' }
  }
  const status = await waitForConfirmation(signature, { check, pollMs, timeoutMs })
  if (!status) return { status: 'pending', signature, step: meta.step }
  const settled = await settlePending({ wallet, store, pending, status, now })
  return settled ?? { status: 'pending', signature, step: meta.step }
}

// The blockhash a transaction was built with, read from its message: it expires after about 60-90 s (D10).
export function blockhashOfTransaction(tx) {
  const { messageBytes } = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(String(tx), 'base64')))
  return String(getCompiledTransactionMessageDecoder().decode(messageBytes).lifetimeToken)
}

// The sequence as it is on record, for resume (AC-05.2): steps, plan, pending transaction and the wallet's position.
// Reconciles a pending transaction first, so another browser sees the same state.
// The next prompt of a lever-up sequence, from what is on record (the chain decides the rest at `next`). Null when finished.
export function nextPromptOf(sequence) {
  if (sequence.stoppedAt != null || isLeverUpFinished(sequence)) return null
  const steps = sequence.steps
  const rounds = sequence.plan.rounds.length
  const last = steps[steps.length - 1]
  const borrows = steps.filter((step) => step.kind === LEVER_STEP.borrow).length
  if (!last) return { kind: LEVER_STEP.borrow, round: 1 }
  if (last.kind === LEVER_STEP.borrow) return { kind: LEVER_STEP.mint, round: borrows }
  if (last.kind === LEVER_STEP.mint) {
    return borrows < rounds
      ? { kind: LEVER_STEP.borrow, round: borrows + 1 }
      : { kind: LEVER_STEP.finalDeposit, round: null }
  }
  return null
}

// Prompts of a lever-up already used: the recorded borrows, mints and final deposits. A close recorded after the lever-up
// (repay, withdraw-rest) is not a lever-up prompt and does not count.
const LEVER_PROMPT_STEPS = new Set([LEVER_STEP.borrow, LEVER_STEP.mint, LEVER_STEP.finalDeposit])
const leverPromptsDone = (sequence) => (sequence.steps ?? []).filter((step) => LEVER_PROMPT_STEPS.has(step.kind)).length

// Whole days of a settlement time, never below one day when the time is known (the figure the user is shown).
export const settlementDaysOf = (hours) => (hours == null ? null : Math.max(1, Math.round(hours / 24)))
// A redemption whose USDC has not reached the wallet and that Plume has not reported failed or refunded: a close waits for it.
// With PLUME_NEST_API unset Plume cannot be asked and nothing new can be redeemed, so the close stays open (D7). A status
// read that fails counts as in flight (the close is refused, and the user can try again).
async function redemptionInFlight(sequence, position, redeemStatus) {
  const steps = sequence?.steps ?? []
  const last = steps[steps.length - 1]
  if (last?.kind !== 'redeem') return false
  if (usdcDeliveredBase(position.walletUsdcBase, last.usdcBaselineBase) >= redemptionArrivedBase(last.expectedUsdcBase))
    return false
  if (!plumeConfigured()) return false
  try {
    const status = await redeemStatus(last.signature)
    return status !== 'failed' && status !== 'refunded'
  } catch {
    return true
  }
}

// The unwind as it is on record (Phase 6): the plan (an estimate), the rounds and steps recorded, and the redemption in flight.
// Plume's status is read only while the redemption's USDC has not arrived, and a failed read shows as unknown: the view never
// decides a step (nextUnwindStep does, at the next call).
async function unwindView(sequence, { redeemStatus, walletUsdcBase }) {
  const steps = sequence.steps ?? []
  const last = steps[steps.length - 1]
  let redemption = null
  if (last?.kind === 'redeem') {
    const arrived =
      usdcDeliveredBase(walletUsdcBase, last.usdcBaselineBase) >= redemptionArrivedBase(last.expectedUsdcBase)
    let status = 'completed'
    if (!arrived) {
      try {
        status = await redeemStatus(last.signature)
      } catch {
        status = 'unknown'
      }
    }
    redemption = {
      signature: last.signature,
      mode: last.mode,
      status: arrived ? 'arrived' : status,
      expectedUsdc: decimalOf(last.expectedUsdcBase),
      settlementHours: last.settlementHours ?? null,
      settlementDays: settlementDaysOf(last.settlementHours),
      retry: last.retry === true,
    }
  }
  return {
    kind: UNWIND_KIND,
    finished: isUnwindFinished(sequence),
    stopped: sequence.stoppedAt != null,
    plan: sequence.plan,
    rounds: steps.filter((step) => step.kind === 'withdraw').length,
    steps: steps.map((step) => ({ kind: step.kind, round: step.round ?? null, signature: step.signature ?? null })),
    pending: sequence.pending ? { signature: sequence.pending.signature, step: sequence.pending.step } : null,
    redemption,
  }
}

export async function sequenceView({
  wallet,
  store = nopalLoopStore,
  readPosition = readNopalPosition,
  redeemStatus = defaultRedeemStatus,
  now = Date.now(),
}) {
  await reconcilePending({ wallet, store, now })
  const sequence = await store.sequence(wallet)
  const position = await readPosition(wallet)
  // LTV and target are shown with the round (AC-05.1): the oracle price is the preview's; unknown while the market loads.
  let priceUsd = null
  try {
    priceUsd = String(readNopalMarket().collateralPriceUsd)
  } catch {
    priceUsd = null
  }
  const ltv =
    priceUsd && position.collateralBase > 0n ? ltvOf(position.debtBase, position.collateralBase, priceUsd) : null
  return {
    sequence:
      sequence?.kind === UNWIND_KIND
        ? await unwindView(sequence, { redeemStatus, walletUsdcBase: position.walletUsdcBase })
        : sequence?.plan
          ? {
              kind: sequence.kind,
              finished: isLeverUpFinished(sequence),
              stopped: sequence.stoppedAt != null,
              equityNopal: decimalOf(sequence.equityBase),
              leverage: sequence.leverage,
              rounds: sequence.plan.rounds.map((round) => ({
                index: round.index,
                borrowUsdc: decimalOf(round.borrowBase),
                nysaFeeUsdc: decimalOf(round.feeBase),
                mintUsdc: decimalOf(round.mintBase),
              })),
              steps: sequence.steps.map((step) => ({
                kind: step.kind,
                round: step.round ?? null,
                signature: step.signature,
              })),
              pending: sequence.pending ? { signature: sequence.pending.signature, step: sequence.pending.step } : null,
              // What the user sees next (SHOULD-FIX 5): rounds borrowed so far, the next prompt and the prompts left.
              borrowedRounds: sequence.steps.filter((step) => step.kind === LEVER_STEP.borrow).length,
              nextStep: nextPromptOf(sequence),
              promptsLeft: Math.max(
                0,
                (sequence.plan.prompts ?? 2 * sequence.plan.rounds.length + 1) - leverPromptsDone(sequence),
              ),
            }
          : null,
    position: {
      debtUsdc: decimalOf(position.debtBase),
      collateralNopal: decimalOf(position.collateralBase),
      walletUsdc: decimalOf(position.walletUsdcBase),
      walletNopal: decimalOf(position.walletNopalBase),
      open: position.debtBase > 0n || position.collateralBase > 0n,
      ltvPct: ltv ? ltv.mul(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber() : null,
      targetLtvPct: sequence?.leverage
        ? targetLtvOf(sequence.leverage).mul(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber()
        : null,
    },
  }
}

// ---- Unwind without USDC in the wallet (plan Phase 6, D4, D5, FR-11, FR-13, AC-06.2, AC-06.3) ----------------------------
// Each step is built fresh from chain state and, for a redemption, from a fresh Plume quote (RISK-08). The wallet signs what
// the server built; sendStep records the step once it confirms on Solana (D8). Repay, withdraw-rest and close need no Plume
// (D7). A round withdraw and a redemption need Plume: they are refused for Plume's restricted jurisdictions and when
// PLUME_NEST_API is unset, before anything is stored or built (GAP-N07, unwindPlumeRefusal).
export const DEFAULT_NOPAL_UNWIND_MAX_LTV = '72'
const UNWIND_LTV_PERCENT = /^\d{1,2}(\.\d{1,4})?$/
const UNWIND_LTV_CEILING = 75 // FR-15: below the reserve's 75% max LTV

// NOPAL_UNWIND_MAX_LTV as a fraction (72 gives 0.72). Unset is the default, 72. A value that is not a plain number, or is
// not above zero and below 75, is refused with `nopal-setting`; the value is never echoed (FR-15).
export function parseUnwindMaxLtv(env = process.env) {
  const raw = env.NOPAL_UNWIND_MAX_LTV
  const text = raw == null || String(raw).trim() === '' ? DEFAULT_NOPAL_UNWIND_MAX_LTV : String(raw).trim()
  const message = 'NOPAL_UNWIND_MAX_LTV must be a percentage above 0 and below 75, for example 72.'
  if (!UNWIND_LTV_PERCENT.test(text)) throw new NopalSettingError(message)
  const percent = new Decimal(text)
  if (percent.lte(0) || percent.gte(UNWIND_LTV_CEILING)) throw new NopalSettingError(message)
  return percent.div(100)
}

// Refuses a withdrawal that leaves the LTV above the unwind ceiling. No tolerance: the ceiling is a bound (AC-06.2).
export function checkUnwindLtv(ltv, maxLtv) {
  if (!ltv || ltv.gt(new Decimal(String(maxLtv))))
    throw new NopalRoundError('unwind-ltv-cap', 'The withdrawal would lift the LTV above the unwind ceiling.')
  return ltv
}

// The withdrawal (AC-06.2): the wallet receives exactly `withdrawBase` nOPAL, the debt does not move, and the LTV after stays
// at or below the ceiling. The collateral falls by the same amount.
export function checkUnwindWithdraw({ tokenDeltas, position, withdrawBase, after, priceUsd, maxLtv }) {
  const withdrawn = deltaOf(tokenDeltas, position.nopalAccount)
  if (withdrawn < withdrawBase - DUST || withdrawn > withdrawBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated withdrawal does not match the planned amount.')
  checkWalletAndFee({ tokenDeltas, position, walletUsdc: 0n, walletNopal: withdrawn })
  const debtTolerance = DUST + position.debtBase / 10_000n
  if (after.debtBase > position.debtBase + debtTolerance || after.debtBase < position.debtBase - debtTolerance)
    throw new NopalRoundError('nopal-simulation', 'The simulated debt changed on a withdrawal.')
  const decrease = position.collateralBase - after.collateralBase
  if (decrease < withdrawBase - DUST || decrease > withdrawBase + DUST)
    throw new NopalRoundError('nopal-simulation', 'The simulated collateral does not fall by the withdrawal.')
  return { ltv: checkUnwindLtv(ltvOf(after.debtBase, after.collateralBase, priceUsd), maxLtv) }
}

// The repayment of a redemption (AC-06.3, FR-13): the wallet pays the repayment and the fee, the fee account receives exactly
// the fee, no nOPAL moves, and the debt falls by the repayment (with the same allowance as a borrow).
export function checkUnwindRepay({ tokenDeltas, position, feeAccount, feeBase, feeBps, requestedBase, after }) {
  const paidBase = -deltaOf(tokenDeltas, position.usdcAccount)
  const repaidBase = paidBase - feeBase
  if (repaidBase <= 0n || repaidBase > requestedBase)
    throw new NopalRoundError('nopal-simulation', 'The simulated repayment does not match the request.')
  checkWalletAndFee({
    tokenDeltas,
    position,
    feeAccount,
    feeBase,
    feeBps,
    walletUsdc: -paidBase,
    walletNopal: 0n,
  })
  const decreased = position.debtBase - after.debtBase
  const tolerance = DUST + repaidBase / 10_000n
  if (decreased < repaidBase - tolerance || decreased > repaidBase + tolerance)
    throw new NopalRoundError('nopal-simulation', 'The simulated debt does not fall by the repayment.')
  return { repaidBase }
}

// A fresh quote of a redemption (RISK-08): instant when Plume's instant buffer covers the amount, otherwise standard.
// The instant quote's refusal names the buffer; it is not an error here.
export async function quoteRedemption({ amountBase, opts = {} }) {
  const amount = String(amountBase)
  const instant = await quoteRedeem({ slug: NOPAL_SLUG, rawAmountNestToken: amount }, opts)
  if (instant.instant) return { mode: 'instant', quote: instant }
  const standard = await quoteAsyncRedeem({ slug: NOPAL_SLUG, rawAmountNestToken: amount }, opts)
  return { mode: 'standard', quote: standard, instantAvailableBase: instant.availableBaseUnits }
}

// The withdrawal transaction: nOPAL out of the Multiply obligation, bounded by the ceiling by the caller (maxWithdrawBase).
export async function buildUnwindWithdraw({ ctx, withdrawBase, maxLtv, priceUsd }) {
  const axn = await KaminoAction.buildWithdrawTxns({
    ...kaminoCommon(ctx),
    amount: withdrawBase.toString(),
    reserveAddress: ctx.collateralReserve.address,
    referrer: none(),
  })
  const compiled = await compileRound(ctx.wallet, KaminoAction.actionToIxs(axn), axn)
  const simulated = await simulateAtomicTransaction({
    compiled,
    accounts: [ctx.obligationAddress],
    tokenAccounts: walletAccounts(ctx),
  })
  const after = decodeObligation(ctx, simulated.accountData.get(ctx.obligationAddress))
  const { ltv } = checkUnwindWithdraw({
    tokenDeltas: simulated.tokenDeltas,
    position: ctx,
    withdrawBase,
    after,
    priceUsd,
    maxLtv,
  })
  return {
    tx: compiled.tx,
    size: compiled.size,
    obligationAddress: ctx.obligationAddress,
    checks: {
      walletNopalDelta: deltaOf(simulated.tokenDeltas, ctx.nopalAccount).toString(),
      debtAfterBase: after.debtBase.toString(),
      collateralAfterBase: after.collateralBase.toString(),
      ltvAfterPct: ltv.mul(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber(),
    },
  }
}

// The repayment of `repayBase` USDC with the Nysa fee `feeBase` on the same transaction (AC-06.3): one Kamino repay and one
// SPL transfer to the fee account.
export async function buildUnwindRepay({ ctx, repayBase, feeBase, feeAccount, feeBps }) {
  if (feeBase > 0n && !feeAccount)
    throw new NopalRoundError('plume-fee-config', 'The USDC fee account is not configured.', 503)
  const axn = await KaminoAction.buildRepayTxns({
    ...kaminoCommon(ctx),
    amount: repayBase.toString(),
    reserveAddress: ctx.debtReserve.address,
  })
  const instructions = KaminoAction.actionToIxs(axn)
  const tokenAccounts = walletAccounts(ctx)
  if (feeBase > 0n) {
    instructions.push(await feeTransferInstruction(ctx.wallet, feeBase.toString(), feeAccount.account))
    tokenAccounts.push({ account: feeAccount.account, mint: USDC.mint })
  }
  const compiled = await compileRound(ctx.wallet, instructions, axn)
  const simulated = await simulateAtomicTransaction({
    compiled,
    accounts: [ctx.obligationAddress],
    tokenAccounts,
  })
  const after = decodeObligation(ctx, simulated.accountData.get(ctx.obligationAddress))
  const { repaidBase } = checkUnwindRepay({
    tokenDeltas: simulated.tokenDeltas,
    position: ctx,
    feeAccount: feeBase > 0n ? feeAccount.account : null,
    feeBase,
    feeBps,
    requestedBase: repayBase,
    after,
  })
  return {
    tx: compiled.tx,
    size: compiled.size,
    obligationAddress: ctx.obligationAddress,
    repaidBase,
    feeBase,
    debtAfterBase: after.debtBase,
  }
}

// The redemption transaction for `amountBase` nOPAL, as the fresh quote chose it (instant or standard). Plume's transaction is
// verified before the wallet sees it (D5, NFR-01): the wallet's nOPAL falls by the amount and its USDC does not move in the
// simulation (the USDC arrives later over CCTP, GAP-N10).
export async function buildUnwindRedemption({ wallet, position, amountBase, redemption, deps = {}, signal }) {
  const {
    buildRedeemTx = (args, opts) => buildRedeem(args, opts),
    buildAsyncRedeemTx = (args, opts) => buildAsyncRedeemRequest(args, opts),
    verify = verifyPlumeTransaction,
    checkRecipient = checkRedeemRecipient,
  } = deps
  const amount = BigInt(amountBase)
  if (amount <= 0n || position.walletNopalBase < amount)
    throw new NopalRoundError('nopal-redeem-short', 'The wallet holds less nOPAL than this redemption needs.')
  const owner = String(wallet)
  const expected = [
    { mint: NOPAL_MINT, deltaBaseUnits: (-amount).toString() },
    { mint: USDC.mint, deltaBaseUnits: '0' },
  ]
  const verifyOptions = {
    wallet: owner,
    simulate: simulateAtomicTransaction,
    tokenAccounts: walletAccounts(position),
    expected,
  }
  if (redemption.mode === 'instant') {
    const built = await buildRedeemTx({ slug: NOPAL_SLUG, rawAmountNestToken: amount.toString(), owner }, { signal })
    await verify('redeem', built.txBase64, verifyOptions)
    checkRecipient(built.txBase64, position.usdcAccount)
    const quote = redemption.quote
    return {
      tx: built.txBase64,
      kind: 'plume-redeem',
      mode: 'instant',
      expectedUsdcBase: String(quote.netRedemptionAmount),
      feeBase: String(quote.feeAmount),
      feePpm: quote.ratePpm,
      feeAbovePlan: quote.ratePpm > INSTANT_REDEEM_FEE_PPM,
      settlementHours: null,
    }
  }
  const built = await buildAsyncRedeemTx({ slug: NOPAL_SLUG, rawAmountNestToken: amount.toString(), owner }, { signal })
  await verify('async-redeem', built.txBase64, verifyOptions)
  checkRecipient(built.txBase64, position.usdcAccount)
  const quote = redemption.quote
  return {
    tx: built.txBase64,
    kind: 'plume-async-redeem',
    mode: 'standard',
    expectedUsdcBase: String(quote.netRedemptionAmount),
    feeBase: String(quote.feeAmount),
    feePpm: 0,
    feeAbovePlan: false,
    settlementHours: quote.fulfillmentTimeHours,
  }
}

const defaultRedeemStatus = async (signature) => (await statusBySignature('redeem', signature)).status
const UNWIND_BLOCKED_MESSAGES = {
  'unwind-ltv-cap': 'Nothing can be withdrawn within the LTV ceiling. Repay from a USDC balance first, or add USDC.',
  'nopal-redeem-dust': 'The remaining debt is below what Plume can redeem. Repay it from a USDC balance.',
  'plume-redeem-failed': 'Plume reported the redemption as failed. Nothing more was sent for it.',
}
// The unwind steps that withdraw nOPAL out of Nysa or redeem it through Plume. Repay, withdraw-rest, await and done need no
// Plume (D7, GAP-N07).
const UNWIND_PLUME_STEPS = new Set([
  UNWIND_STEP.withdraw,
  UNWIND_STEP.redeem,
  UNWIND_STEP.redeemInstant,
  UNWIND_STEP.redeemStandard,
])
// The same set for the /send route (GAP-N07): the round withdraw and the redemptions are geo-gated and need Plume on.
export const isUnwindPlumeStep = (step) => UNWIND_PLUME_STEPS.has(step)
const PLUME_GEO_UNWIND_MESSAGE =
  'Plume does not serve this country, so the nOPAL cannot be withdrawn and redeemed here. Repay from balance instead.'
const PLUME_OFF_UNWIND_MESSAGE =
  'Plume is not configured (PLUME_NEST_API is unset), so the nOPAL cannot be withdrawn and redeemed. Repay from balance instead.'
const plumeConfigured = () => {
  try {
    nestBaseUrl()
    return true
  } catch {
    return false
  }
}
// The refusal of an unwind step that needs Plume: geo first (no quote, no build), then the kill switch. Null when the step is
// open (repay, withdraw-rest, await, done).
function unwindPlumeRefusal(step, plumeBlocked) {
  if (!UNWIND_PLUME_STEPS.has(step)) return null
  if (plumeBlocked) return new NopalRoundError('plume-geo', PLUME_GEO_UNWIND_MESSAGE, 403)
  if (!plumeConfigured()) return new NopalRoundError('plume-unavailable', PLUME_OFF_UNWIND_MESSAGE, 503)
  return null
}

// The next unwind step (plan Phase 6). Starts an unwind sequence when none is running. Refusals are NopalRoundError. Nothing
// is recorded here: sendStep records the step after its transaction confirms on Solana.
async function unwindStep({
  wallet,
  position,
  sequence,
  intentStore,
  env,
  now,
  store,
  plumeBlocked,
  deps,
  newId,
  clock,
  signal,
}) {
  const {
    redeemStatus = defaultRedeemStatus,
    feeAccountOf = plumeFeeAccount,
    priceOf = readNopalPriceUsd,
    quote = quoteRedemption,
    buildWithdraw = buildUnwindWithdraw,
    buildRedemption = buildUnwindRedemption,
    buildRepay = buildUnwindRepay,
    buildWithdrawRest = buildWithdrawRestRound,
    redemptionDeps,
  } = deps
  let maxLtv
  try {
    maxLtv = parseUnwindMaxLtv(env)
  } catch (error) {
    if (error instanceof NopalSettingError) throw new NopalRoundError('nopal-setting', error.message, 503)
    throw error
  }
  const open = position.debtBase > 0n || position.collateralBase > 0n
  const running = sequence?.kind === UNWIND_KIND && !isUnwindFinished(sequence)
  if (!running && !open) return { step: UNWIND_STEP.done, rounds: 0 }
  // Starting an unwind with debt starts with a round withdraw: refused (nothing is stored) when Plume cannot redeem it.
  if (!running && position.debtBase > 0n) {
    const refusal = unwindPlumeRefusal(UNWIND_STEP.withdraw, plumeBlocked)
    if (refusal) throw refusal
  }
  const priceUsd = priceOf()
  let active = sequence
  if (!running) {
    const started = await store.startUnwind({
      wallet,
      plan: planUnwind({
        collateralBase: position.collateralBase,
        debtBase: position.debtBase,
        priceUsd,
        maxLtv: maxLtv.toFixed(),
        plumeFeeBps: plumeFeeBps(env),
      }),
      now,
    })
    if (!started.ok)
      throw new NopalRoundError(
        started.reason,
        started.reason === 'nopal-step-pending'
          ? PENDING_MESSAGE
          : 'An nOPAL sequence is already running for this wallet. Resume it or stop it first.',
      )
    active = started.sequence
  }
  const steps = active.steps ?? []
  const last = steps[steps.length - 1]
  const chain = {
    debtBase: position.debtBase,
    collateralBase: position.collateralBase,
    walletNopalBase: position.walletNopalBase,
    walletUsdcBase: position.walletUsdcBase,
    priceUsd,
    maxLtv: maxLtv.toFixed(),
    plumeFeeBps: plumeFeeBps(env),
    redeemStatus: {},
  }
  // Plume's status is read only while the redemption's USDC has not arrived: a repayment needs no Plume answer.
  if (last?.kind === 'redeem') {
    const arrived =
      usdcDeliveredBase(chain.walletUsdcBase, last.usdcBaselineBase) >= redemptionArrivedBase(last.expectedUsdcBase)
    // The USDC reaching the wallet is itself the completion: Plume's record is not needed to repay (and may lag).
    chain.redeemStatus = arrived
      ? { [last.signature]: 'completed' }
      : { [last.signature]: await redeemStatus(last.signature) }
  }
  let step = nextUnwindStep(active, chain)
  if (typeof step === 'object') {
    const message = UNWIND_BLOCKED_MESSAGES[step.reason] ?? `The unwind is blocked: ${step.reason}.`
    throw new NopalRoundError(step.reason, message, 409)
  }
  const refusal = unwindPlumeRefusal(step, plumeBlocked)
  if (refusal) throw refusal
  const withdraws = steps.filter((item) => item.kind === 'withdraw').length
  const groupId = newId()
  const signingWindowEnd = () => clock() + LOOP_SIGNING_WINDOW_MS
  const issue = (kind, step, round, amountBase, record, tx, messageKind) =>
    issueStepIntent(intentStore, {
      wallet,
      messageBytes: transactionMessageBytesFromBase64(tx),
      metadata: {
        kind: messageKind ?? kind,
        mode: 'unwind',
        groupId,
        step,
        round,
        amountBaseUnits: amountBase.toString(),
        stepCount: steps.length,
        sequenceCreatedAt: active.createdAt,
        record,
      },
      expiresAt: signingWindowEnd(),
    })

  if (step === UNWIND_STEP.done) return { step, rounds: withdraws }
  if (step === UNWIND_STEP.awaitRedeem) {
    const redemption = last?.kind === 'redeem' ? last : null
    return {
      step,
      round: withdraws,
      rounds: withdraws,
      redemption: redemption
        ? {
            signature: redemption.signature,
            mode: redemption.mode,
            status: chain.redeemStatus[redemption.signature] ?? null,
            expectedUsdc: decimalOf(redemption.expectedUsdcBase),
            settlementHours: redemption.settlementHours ?? null,
            settlementDays: settlementDaysOf(redemption.settlementHours),
            retry: redemption.retry === true,
          }
        : null,
    }
  }
  if (step === UNWIND_STEP.withdraw) {
    const amount = unwindWithdrawBase({
      collateralBase: position.collateralBase,
      debtBase: position.debtBase,
      priceUsd,
      maxLtv: maxLtv.toFixed(),
      plumeFeeBps: plumeFeeBps(env),
    })
    if (amount < PLUME_MIN_REDEEM_BASE) {
      const code = unwindStopReason({ collateralBase: position.collateralBase })
      throw new NopalRoundError(code, UNWIND_BLOCKED_MESSAGES[code], 409)
    }
    const round = withdraws + 1
    const built = await buildWithdraw({ ctx: position, withdrawBase: amount, maxLtv, priceUsd })
    const intent = issue(
      'nopal-round',
      UNWIND_STEP.withdraw,
      round,
      amount,
      { kind: 'withdraw', round, withdrawBase: amount.toString() },
      built.tx,
    )
    return {
      step,
      round,
      rounds: withdraws,
      tx: built.tx,
      intentId: intent.id,
      expiresAt: intent.expiresAt,
      withdrawNopal: decimalOf(amount),
      ltvAfterPct: built.checks.ltvAfterPct,
      checks: built.checks,
    }
  }
  if (step === UNWIND_STEP.redeem) {
    // The gate above refused a restricted wallet or an unset kill switch before any quote (GAP-N07). A fresh quote picks the
    // mode (RISK-08).
    const amount = unwindRedeemAmount(active, chain)
    if (!amount || amount <= 0n) throw new NopalRoundError('nopal-redeem-short', 'No nOPAL is ready to redeem.', 409)
    const fresh = await quote({ amountBase: amount, opts: { ...deps.quoteOpts, signal } })
    step = nextUnwindStep(active, { ...chain, instantCovered: fresh.mode === 'instant' })
    if (typeof step === 'object') throw new NopalRoundError(step.reason, `The unwind is blocked: ${step.reason}.`, 409)
    return unwindRedeemStep({
      wallet,
      position,
      active,
      last,
      amount,
      fresh,
      round: withdraws,
      groupId,
      step,
      steps,
      intentStore,
      clock,
      buildRedemption,
      redemptionDeps,
      signal,
    })
  }
  if (step === UNWIND_STEP.repay) {
    // Only the redemption's own USDC is repaid, and fee'd: unrelated USDC that arrived during the redemption stays (AC-06.3).
    const delivered = usdcDeliveredBase(position.walletUsdcBase, last.usdcBaselineBase)
    const expected = BigInt(last.expectedUsdcBase)
    const received = delivered < expected ? delivered : expected
    const feeBps = plumeFeeBps(env)
    const feeBase = plumeFeeAmount(received, feeBps)
    const feeAccount = feeBase > 0n ? await feeAccountOf(env) : null
    const { repayBase } = unwindRepayOf({
      receivedBase: received,
      feeBase,
      debtBase: position.debtBase,
    })
    if (repayBase <= 0n) throw new NopalRoundError('nopal-usdc-short', 'The redeemed USDC does not cover the fee.', 409)
    const built = await buildRepay({ ctx: position, repayBase, feeBase, feeAccount, feeBps })
    const intent = issue(
      'nopal-round',
      UNWIND_STEP.repay,
      withdraws,
      built.repaidBase,
      {
        kind: 'repay',
        round: withdraws,
        redeemSignature: last.signature,
        receivedBase: received.toString(),
        feeBase: feeBase.toString(),
        repaidBase: built.repaidBase.toString(),
      },
      built.tx,
    )
    return {
      step,
      round: withdraws,
      rounds: withdraws,
      tx: built.tx,
      intentId: intent.id,
      expiresAt: intent.expiresAt,
      receivedUsdc: decimalOf(received),
      nysaFeeUsdc: decimalOf(feeBase),
      repayUsdc: decimalOf(built.repaidBase),
      debtAfterUsdc: decimalOf(built.debtAfterBase),
    }
  }
  if (step === UNWIND_STEP.withdrawRest) {
    const built = await buildWithdrawRest({ ctx: position })
    const intent = issue(
      'nopal-round',
      UNWIND_STEP.withdrawRest,
      withdraws,
      built.withdrawnBase,
      { kind: LEVER_STEP.withdrawRest, withdrawnBase: built.withdrawnBase.toString() },
      built.tx,
    )
    return {
      step,
      rounds: withdraws,
      tx: built.tx,
      intentId: intent.id,
      expiresAt: intent.expiresAt,
      withdrawNopal: decimalOf(built.withdrawnBase),
    }
  }
  throw new NopalRoundError('nopal-step-unknown', 'The unwind has no step to build.')
}

// The redemption step: the transaction the fresh quote chose, recorded with the USDC baseline it is measured from.
async function unwindRedeemStep({
  wallet,
  position,
  active,
  last,
  amount,
  fresh,
  round,
  groupId,
  step,
  steps,
  intentStore,
  clock,
  buildRedemption,
  redemptionDeps,
  signal,
}) {
  const built = await buildRedemption({
    wallet,
    position,
    amountBase: amount,
    redemption: fresh,
    deps: redemptionDeps,
    signal,
  })
  const intent = issueStepIntent(intentStore, {
    wallet,
    messageBytes: transactionMessageBytesFromBase64(built.tx),
    metadata: {
      kind: built.kind,
      mode: 'unwind',
      groupId,
      step,
      round,
      amountBaseUnits: amount.toString(),
      stepCount: steps.length,
      sequenceCreatedAt: active.createdAt,
      record: {
        kind: 'redeem',
        round,
        mode: built.mode,
        redeemBase: amount.toString(),
        expectedUsdcBase: built.expectedUsdcBase,
        usdcBaselineBase: position.walletUsdcBase.toString(),
        feePpm: built.feePpm,
        settlementHours: built.settlementHours,
        retry: last?.kind === 'redeem',
      },
    },
    expiresAt: clock() + LOOP_SIGNING_WINDOW_MS,
  })
  return {
    step,
    round,
    rounds: round,
    tx: built.tx,
    intentId: intent.id,
    expiresAt: intent.expiresAt,
    mode: built.mode,
    redeemNopal: decimalOf(amount),
    expectedUsdc: decimalOf(built.expectedUsdcBase),
    feeUsdc: decimalOf(built.feeBase),
    feePpm: built.feePpm,
    feeAbovePlan: built.feeAbovePlan,
    settlementHours: built.settlementHours,
    warning:
      built.mode === 'standard'
        ? `Standard redemption: the USDC arrives in about ${settlementDaysOf(built.settlementHours ?? 24)} day(s) (typically 1 to 4). The debt stays until it arrives.`
        : null,
    retry: last?.kind === 'redeem',
    // The figures the user confirms before the wallet is asked to sign (the store shows them and signs only on a confirm).
    redemption: {
      mode: built.mode,
      nopal: decimalOf(amount),
      expectedUsdc: decimalOf(built.expectedUsdcBase),
      feeUsdc: decimalOf(built.feeBase),
      feePpm: built.feePpm,
      feeAbovePlan: built.feeAbovePlan,
      settlementHours: built.settlementHours,
      settlementDays: settlementDaysOf(built.settlementHours),
    },
  }
}

// The unwind's step (the route's mode 'unwind'). Repay and withdraw are open without Plume; a redemption is refused in a
// restricted jurisdiction (plumeBlocked) and needs the Plume kill switch to be on (D7).
export async function nextUnwind({
  wallet,
  intentStore,
  env = process.env,
  now = Date.now(),
  store = nopalLoopStore,
  plumeBlocked = false,
  deps = {},
  signal,
}) {
  const { readPosition = readNopalPosition, reconcile = {}, newId = randomUUID, clock = Date.now } = deps
  await reconcilePending({ wallet, store, now, ...reconcile })
  const position = await readPosition(wallet)
  const sequence = await store.sequence(wallet)
  if (sequence?.pending) throw new NopalRoundError('nopal-step-pending', PENDING_MESSAGE)
  if (sequence?.plan && sequence.kind !== UNWIND_KIND && !isLeverUpFinished(sequence))
    throw new NopalRoundError('nopal-sequence-active', 'Stop the lever-up sequence before unwinding this position.')
  return unwindStep({
    wallet,
    position,
    sequence,
    intentStore,
    env,
    now,
    store,
    plumeBlocked,
    deps,
    newId,
    clock,
    signal,
  })
}
