// Round plan for levering nOPAL in rounds through Plume (spec FR-03, FR-05, FR-13, FR-14, FR-16; plan Phase 4, D2, D3).
// Pure: no I/O. Amounts are exact: money is handled in 6-decimal base units (USDC and nOPAL both have 6 decimals).
import Decimal from 'decimal.js'
import { calculateSwapFeeBaseUnits } from './swap-fees.js'

const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_DOWN })
const BPS = 10_000n
const MAX_BPS = 100

// Plume's fast mint takes CCTP 1 bp of the USDC sent, rounded up (program-evidence.md, Mint; captured 2026-12-15).
export const PLUME_MINT_CCTP_BPS = 1
// Assumed, not measured: FR-16 says a mint takes about a minute or more. A wallet prompt is assumed to take a quarter
// minute. Phase 5 replaces both with measured times.
export const MINUTES_PER_MINT = 1
export const MINUTES_PER_PROMPT = 0.25

// CCTP fee of a Plume mint in base units: 1 bp of the USDC sent, rounded up (10 USDC gives 1000; 999 gives 1).
export function mintCctpBaseUnits(mintBase) {
  const amount = BigInt(mintBase)
  if (amount < 0n) throw new RangeError('Invalid mint amount')
  return (amount * BigInt(PLUME_MINT_CCTP_BPS) + BPS - 1n) / BPS
}

// Limiting reasons (decision D13 kebab-case codes). `null` means the target was reached.
export const LIMIT_RESERVE = 'reserve-utilization'
export const LIMIT_DEBT_CAP = 'nopal-debt-cap'
export const LIMIT_DEPOSIT_CAP = 'nopal-deposit-cap'
export const LIMIT_MIN_ROUND = 'nopal-min-round'

const toDecimal = (value, label) => {
  const text =
    typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint' ? String(value).trim() : ''
  if (!text) throw new TypeError(`Invalid ${label}`)
  try {
    const result = new D(text)
    if (!result.isFinite()) throw new Error('not finite')
    return result
  } catch {
    throw new TypeError(`Invalid ${label}`)
  }
}
const positiveDecimal = (value, label) => {
  const result = toDecimal(value, label)
  if (result.lte(0)) throw new RangeError(`Invalid ${label}: must be positive`)
  return result
}
const nonNegativeDecimal = (value, label) => {
  const result = toDecimal(value, label)
  if (result.isNegative()) throw new RangeError(`Invalid ${label}: must not be negative`)
  return result
}
// Base units of a 6-decimal token amount, rounded down to the base unit.
const baseUnits = (value, label, { positive = false } = {}) => {
  const amount = positive ? positiveDecimal(value, label) : nonNegativeDecimal(value, label)
  return BigInt(amount.mul(1_000_000).toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed())
}
const fromBase = (base) => new D(base.toString()).div(1_000_000).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6)
const floorBig = (decimal) => BigInt(decimal.toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed())
const pct2Down = (decimal) => decimal.mul(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber()

// Plans the rounds that lever `equity` nOPAL toward `targetLeverage` (D2, D3).
//
// Each round n: the Kamino transaction deposits the nOPAL minted by round n-1 (the user's own nOPAL in round 1) and
// borrows B USDC (gross: the wallet receives B). Nysa takes plumeFeeBps of B, rounded down (calculateSwapFeeBaseUnits,
// as every Nysa fee), so the mint is M = B - fee (1,000 USDC borrowed gives a 1 USDC fee and a 999 USDC mint, as in
// Get nOPAL). Plume takes CCTP 1 bp of M (rounded up) and mints (M - CCTP) / mintRate nOPAL.
//
// The debt of a borrow is B plus klend's origination fee, which is exclusive (added on top of the borrow): max(ceil(B x
// borrowFeeRatio), 1) when the ratio is above zero (klend-sdk reserve.js calculateFees). The debt never sits below the
// chain's debt, and the borrow keeps the LTV after borrowing at or below the target LTV, ((L - 1) / L, capped by the
// reserve's maxLtv). Rounds stop when the next borrow is below minRound, or when the USDC reserve capacity, the total
// debt room or the nOPAL deposit room runs out. A final deposit-only step deposits the last minted nOPAL.
//
// Money: equity is nOPAL, price and mintRate are USDC per nOPAL, capacity, debtRoom and minRound are USDC, depositRoom
// is nOPAL (the reserve's deposit limit less its total supply, FR-05). The deposit room caps the nOPAL the loop holds:
// equity plus every minted amount. borrowFeeRatio is the reserve's origination fee ratio (required; use '0' for none).
export function planLeverUp({
  equity,
  price,
  targetLeverage,
  maxLtv,
  capacity,
  debtRoom,
  depositRoom,
  minRound,
  plumeFeeBps = 10,
  mintRate,
  needsSetup = false,
  borrowFeeRatio = 0,
} = {}) {
  const equityBase = baseUnits(equity, 'equity', { positive: true })
  const priceD = positiveDecimal(price, 'price')
  const leverage = positiveDecimal(targetLeverage, 'target leverage')
  if (leverage.lte(1)) throw new RangeError('Invalid target leverage: must be above 1')
  const maxLtvD = positiveDecimal(maxLtv, 'max LTV')
  if (maxLtvD.gt(1)) throw new RangeError('Invalid max LTV: must be at most 1')
  const rateD = positiveDecimal(mintRate, 'mint rate')
  const minBase = baseUnits(minRound, 'minimum round', { positive: true })
  const capBase = baseUnits(capacity, 'reserve capacity')
  const roomBase = baseUnits(debtRoom, 'debt room')
  const depositCapBase = baseUnits(depositRoom, 'deposit room')
  const feeRatio = nonNegativeDecimal(borrowFeeRatio, 'borrow fee ratio')
  if (!Number.isSafeInteger(plumeFeeBps) || plumeFeeBps < 0 || plumeFeeBps > MAX_BPS)
    throw new RangeError(`Invalid plume fee: must be an integer from 0 to ${MAX_BPS} bps`)

  // (L - 1) / L is the target LTV: at 3x, 66.67%. Rounded down, so a borrow never exceeds it.
  const targetLtv = Decimal.min(leverage.minus(1).div(leverage).toDecimalPlaces(18, Decimal.ROUND_DOWN), maxLtvD)
  const capReason = capBase < roomBase ? LIMIT_RESERVE : LIMIT_DEBT_CAP
  let cap = capBase < roomBase ? capBase : roomBase // remaining debt that may be added, in USDC base units

  // klend's origination fee on a borrow of `borrow` base units (exclusive; see above).
  const originationFeeOf = (borrow) => {
    if (borrow <= 0n || feeRatio.isZero()) return 0n
    const raw = BigInt(new D(borrow.toString()).mul(feeRatio).ceil().toFixed())
    return raw > 1n ? raw : 1n
  }
  // The largest borrow whose debt (borrow + origination fee) fits in `room`.
  const maxBorrowWithin = (room) => {
    if (room <= 0n) return 0n
    let borrow = floorBig(new D(room.toString()).div(new D(1).plus(feeRatio)))
    while (borrow > 0n && borrow + originationFeeOf(borrow) > room) borrow -= 1n
    return borrow
  }
  // The round's amounts for a gross borrow of `borrow` base units.
  const mintFor = (borrow) => {
    const feeUsdc = calculateSwapFeeBaseUnits(borrow, plumeFeeBps)
    const mint = borrow - feeUsdc
    const cctp = mintCctpBaseUnits(mint)
    const netMint = mint - cctp
    const minted = floorBig(new D(netMint.toString()).div(rateD))
    return { feeUsdc, mint, cctp, netMint, minted }
  }
  // The largest borrow in [0, upper] whose minted nOPAL fits in `maxMinted` (minted is nondecreasing in the borrow).
  const maxBorrowForDeposit = (maxMinted, upper) => {
    if (mintFor(upper).minted <= maxMinted) return upper
    let lo = 0n
    let hi = upper
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n
      if (mintFor(mid).minted <= maxMinted) lo = mid
      else hi = mid
    }
    return lo
  }

  const rounds = []
  let limit = null
  let collateral = equityBase // nOPAL base units held by the loop (deposited, or about to be)
  let debt = 0n // USDC base units, including the origination fees
  let depositNext = equityBase

  const targetCollateral = floorBig(new D(equityBase.toString()).mul(leverage))
  for (;;) {
    if (collateral >= targetCollateral) break // the target leverage is reached in tokens
    const depositLeft = depositCapBase - collateral // nOPAL the loop may still mint under the reserve's deposit room
    if (depositLeft <= 0n) {
      limit = LIMIT_DEPOSIT_CAP
      break
    }
    const maxDebt = floorBig(new D(collateral.toString()).mul(priceD).mul(targetLtv))
    const headroom = maxDebt - debt
    if (headroom <= 0n) break
    const room = headroom < cap ? headroom : cap
    const debtBorrowMax = maxBorrowWithin(room)
    const depositBorrowMax = maxBorrowForDeposit(depositLeft, debtBorrowMax)
    const depositBinds = depositBorrowMax < debtBorrowMax
    const borrowMax = depositBinds ? depositBorrowMax : debtBorrowMax
    if (borrowMax < minBase) {
      limit = depositBinds ? LIMIT_DEPOSIT_CAP : cap < headroom ? capReason : LIMIT_MIN_ROUND
      break
    }
    const { feeUsdc, mint, cctp, netMint, minted } = mintFor(borrowMax)
    if (minted <= 0n) {
      limit = LIMIT_MIN_ROUND
      break
    }
    const borrow = borrowMax
    const debtAdded = borrow + originationFeeOf(borrow)
    rounds.push({
      index: rounds.length + 1,
      depositNopal: depositNext,
      borrow,
      feeUsdc,
      mint,
      cctp,
      netMint,
      minted,
      ltvAfter: new D(String(debt + debtAdded)).div(new D(collateral.toString()).mul(priceD)),
      debtAdded,
    })
    debt += debtAdded
    cap -= debtAdded
    collateral += minted
    depositNext = minted
  }

  const n = rounds.length
  const totalCollateral = equityBase + rounds.reduce((sum, round) => sum + round.minted, 0n)
  const prompts = (n > 0 ? 2 * n + 1 : 0) + (needsSetup ? 1 : 0)
  const expectedMinutes = Math.round((n * MINUTES_PER_MINT + prompts * MINUTES_PER_PROMPT) * 10) / 10
  const sum = (key) => rounds.reduce((total, round) => total + round[key], 0n)
  const totalDebt = debt

  // Leverage by value at the oracle price: collateral value over equity value (collateral less debt, USDC at $1).
  // With no rounds, debt is 0 and the leverage is 1.
  const collateralValue = new D(totalCollateral.toString()).mul(priceD)
  const equityValue = collateralValue.minus(totalDebt.toString())
  const leverageReached = equityValue.gt(0)
    ? collateralValue.div(equityValue).toDecimalPlaces(2, Decimal.ROUND_DOWN).toNumber()
    : 1

  return {
    rounds: rounds.map((round) => ({
      index: round.index,
      depositNopal: fromBase(round.depositNopal),
      borrowUsdc: fromBase(round.borrow),
      nysaFeeUsdc: fromBase(round.feeUsdc),
      mintUsdc: fromBase(round.mint),
      plumeCctpUsdc: fromBase(round.cctp),
      netMintUsdc: fromBase(round.netMint),
      debtAddedUsdc: fromBase(round.debtAdded),
      nopalMinted: fromBase(round.minted),
      ltvAfterPct: pct2Down(round.ltvAfter),
    })),
    roundCount: n,
    finalDepositNopal: n > 0 ? fromBase(rounds[n - 1].minted) : null,
    prompts,
    setupPrompt: needsSetup,
    expectedMinutes,
    leverageReached,
    targetLtvPct: pct2Down(targetLtv),
    finalLtvPct: n > 0 ? pct2Down(new D(totalDebt.toString()).div(new D(totalCollateral.toString()).mul(priceD))) : 0,
    equityNopal: fromBase(equityBase),
    totalCollateralNopal: fromBase(totalCollateral),
    totalBorrowUsdc: fromBase(sum('borrow')),
    totalDebtUsdc: fromBase(totalDebt),
    totalNysaFeeUsdc: fromBase(sum('feeUsdc')),
    totalPlumeCctpUsdc: fromBase(sum('cctp')),
    totalMintUsdc: fromBase(sum('mint')),
    limit,
  }
}

// ---- Step state machine (plan Phase 5, D3, D8, AC-05.2, AC-06.1) -------------------------------------------------------
// The sequence records confirmed steps only (server/nopal-loop-store.js). `plan.rounds` is the plan stored at start, so a
// resumed sequence keeps its amounts. `chain` is read from the chain and Plume at the time of the call:
//   metadataExists  Kamino UserMetadata exists (default true)
//   setupRequired   the first round does not fit with the obligation init, so a setup step comes first (default false)
//   walletNopalBase nOPAL base units in the wallet (bigint)
//   mintStatus      { [solanaSignature]: 'pending' | 'completed' | 'refunded' | 'failed' } from Plume
// A step is a string. A refusal is `blocked(reason)`: { step: 'blocked', reason } (D13 reason codes).
export const LEVER_STEP = Object.freeze({
  setup: 'setup',
  borrow: 'deposit-and-borrow',
  mint: 'mint',
  awaitMint: 'await-mint',
  finalDeposit: 'final-deposit',
  done: 'done',
  repay: 'repay-from-balance',
  withdrawRest: 'withdraw-rest',
})
export const blocked = (reason) => ({ step: 'blocked', reason })

// The latest mint step recorded for 1-based round `round` (a refunded mint is followed by a retry mint).
export function latestMintOf(steps, round) {
  let found = null
  for (const step of steps) if (step.kind === 'mint' && step.round === round) found = step
  return found
}

// Finished: the final deposit is recorded, or the user stopped the sequence (its position is then closed in Nysa).
// An unwind sequence (kind 'unwind') finishes by its own rule (isUnwindFinished).
export function isLeverUpFinished(sequence) {
  if (sequence?.kind === 'unwind') return isUnwindFinished(sequence)
  return sequence?.stoppedAt != null || (sequence?.steps ?? []).some((step) => step.kind === 'final-deposit')
}

export function nextLeverUpStep(sequence, chain = {}) {
  const rounds = sequence?.plan?.rounds ?? []
  if (rounds.length === 0) return blocked('nopal-sequence-missing')
  const steps = sequence.steps ?? []
  if (chain.setupRequired === true && !steps.some((step) => step.kind === 'setup')) return LEVER_STEP.setup
  if (isLeverUpFinished(sequence)) return LEVER_STEP.done
  const borrows = steps.filter((step) => step.kind === 'deposit-and-borrow').length
  // No borrow yet: round 1 deposits the user's own nOPAL and borrows in one prompt (the obligation init fits, D3).
  if (borrows === 0) return LEVER_STEP.borrow
  if (borrows > rounds.length) return blocked('nopal-sequence-inconsistent')
  // Round `borrows` borrowed USDC that must become nOPAL before anything else. Its mint is the next prompt.
  const mint = latestMintOf(steps, borrows)
  if (!mint) return LEVER_STEP.mint
  const status = chain.mintStatus?.[mint.signature] ?? 'pending'
  if (status === 'refunded') return LEVER_STEP.mint // the USDC is back in the wallet: mint it again, no borrow, no fee
  if (status === 'failed') return blocked('plume-mint-failed')
  const walletNopal = BigInt(chain.walletNopalBase ?? 0)
  const delivered = nopalDeliveredBase(walletNopal, mint.nopalBaselineBase)
  if (status !== 'completed' || delivered < mintArrivedBase(mint.expectedNopalBase)) return LEVER_STEP.awaitMint
  return borrows < rounds.length ? LEVER_STEP.borrow : LEVER_STEP.finalDeposit
}

// Plume's quote of the nOPAL a mint delivers can exceed the delivery by a few base units (rounding in Plume's share
// conversion). A mint has arrived when its delivery is at least the quote less 1 bp and 2 base units.
export function mintArrivedBase(expectedBase) {
  const expected = BigInt(expectedBase)
  return expected - (expected / 10_000n + 2n)
}

// The nOPAL a mint delivered: the wallet's nOPAL above the baseline recorded in the mint's record when the mint was built
// (review round 2). Nopal the wallet already held is not delivery. A mint record without a baseline (written before this
// rule) counts the whole wallet, as it did before; no such record exists outside development.
export function nopalDeliveredBase(walletBase, baselineBase) {
  const wallet = BigInt(walletBase)
  if (baselineBase == null) return wallet
  const delivered = wallet - BigInt(baselineBase)
  return delivered > 0n ? delivered : 0n
}

// The nOPAL a round deposits after its mint: what the mint delivered, capped at the quote (LTV is still checked in simulation).
export function depositAfterMint(expectedBase, walletBase, baselineBase) {
  const expected = BigInt(expectedBase)
  const delivered = nopalDeliveredBase(walletBase, baselineBase)
  return delivered < expected ? delivered : expected
}

// The close: repay from a USDC balance (no fee), then withdraw all nOPAL once the debt is zero (AC-06.1).
export function nextCloseStep(chain = {}) {
  if (BigInt(chain.debtBase ?? 0) > 0n) return LEVER_STEP.repay
  if (BigInt(chain.collateralBase ?? 0) > 0n) return LEVER_STEP.withdrawRest
  return LEVER_STEP.done
}

// ---- Unwind (plan Phase 6, D4, D5, AC-06.2, AC-06.3, FR-11, FR-13) -------------------------------------------------------
// The unwind of an open position without USDC in the wallet: withdraw nOPAL within the LTV ceiling, redeem it through
// Plume (instant when the fresh quote covers it, otherwise standard), repay the USDC that arrives less the Nysa fee, and
// repeat; the last step withdraws the rest once the debt is zero. The sequence records confirmed steps only (D8). The
// chain state (debt, collateral, wallet balances, Plume's status of the redemption) decides the next step at every call.
export const UNWIND_KIND = 'unwind'
export const UNWIND_STEP = Object.freeze({
  withdraw: 'withdraw',
  // A redemption is due. The caller quotes Plume and calls again with instantCovered: redeem-instant or redeem-standard.
  redeem: 'redeem',
  redeemInstant: 'redeem-instant',
  redeemStandard: 'redeem-standard',
  awaitRedeem: 'await-redeem',
  repay: 'repay',
  withdrawRest: 'withdraw-rest',
  done: 'done',
})
const DUST_BASE = 2n // the same klend rounding allowance as the lever-up (nopal-loop.js DUST)
// Plume's instant redeem fee when quoted: 0.15% (1500 ppm, program-evidence.md). A quote above it is shown before signing.
export const INSTANT_REDEEM_FEE_PPM = 1500
// Plume's CCTP fee on a redemption: 2 bps, rounded up (program-evidence.md). Used by the planning estimate only.
const REDEEM_CCTP_BPS = 2n
// The plan stops after this many rounds (it is an estimate; the steps decide at run time).
const PLAN_MAX_ROUNDS = 40

// Plume's smallest redemption, in nOPAL base units: 10 was accepted by both redeem quotes, 1 was refused
// (program-evidence.md, Instant and Standard redeem). A remaining debt that needs less is redeemed at this minimum when the
// collateral and the LTV ceiling allow it; the USDC above the debt stays in the wallet.
export const PLUME_MIN_REDEEM_BASE = 10n
// A limit of the unwind planner and the unwind step (kebab-case codes, D13).
export const LIMIT_UNWIND_ROUNDS = 'nopal-unwind-rounds'
export const UNWIND_LTV_CAP = 'unwind-ltv-cap'
export const UNWIND_DUST = 'nopal-redeem-dust'

// The largest withdrawal, in nOPAL base units, that keeps the LTV at or below maxLtv (a fraction: 0.72 for 72%) at
// priceUsd (USDC per nOPAL). The collateral that must stay is sized from the debt plus the same allowance checkUnwindWithdraw
// gives the simulated debt (debt / 10,000 and DUST), so interest accrued during a slow build cannot lift the simulated LTV
// over the ceiling. The spare collateral above it, less `margin` base units for klend's rounding, is what may be withdrawn.
// Pure; no I/O.
export function maxWithdrawBase({ collateralBase, debtBase, priceUsd, maxLtv, margin = DUST_BASE }) {
  const collateral = BigInt(collateralBase ?? 0)
  const debt = BigInt(debtBase ?? 0)
  if (collateral <= 0n) return 0n
  if (debt <= 0n) return collateral
  const price = positiveDecimal(priceUsd, 'price')
  const ceiling = positiveDecimal(maxLtv, 'max LTV')
  if (ceiling.gte(1)) throw new RangeError('Invalid max LTV: must be below 1')
  const sizedDebt = debt + debt / 10_000n + DUST_BASE
  const keep = BigInt(new D(sizedDebt.toString()).div(ceiling.mul(price)).ceil().toFixed())
  const spare = collateral - keep - BigInt(margin)
  return spare > 0n ? spare : 0n
}
// The nOPAL a redemption needs so that the debt is covered after Plume's fees and the Nysa fee (FR-13): the USDC it must
// deliver is debt / (1 - bps), then the nOPAL whose estimated net (estimatedRedeemNetBase) reaches that, plus a 0.5% margin for
// the estimate's rounding. Planning only; the quote and the chain decide at run time. Pure.
const SIZE_MARGIN_BPS = 50n
export function neededWithdrawBase({ debtBase, priceUsd, plumeFeeBps = 10 }) {
  const debt = BigInt(debtBase ?? 0)
  if (debt <= 0n) return 0n
  const price = positiveDecimal(priceUsd, 'price')
  const keep = 10_000n - BigInt(plumeFeeBps)
  const received = (debt * 10_000n + keep - 1n) / keep
  let nopal = BigInt(new D(String(received)).div(price.mul('0.9983')).ceil().toFixed())
  while (estimatedRedeemNetBase(nopal, priceUsd) < received) nopal += 1n
  return nopal + (nopal * SIZE_MARGIN_BPS) / 10_000n + 1n
}
// The withdrawal of one unwind round: the LTV ceiling's largest, or the nOPAL the debt needs if that is smaller, and never
// more than the collateral. So a partial round redeems about the debt, and the rest of the collateral stays as nOPAL until
// the final withdraw-rest (FR-02, AC-06.2). A withdrawal below Plume's minimum redemption is raised to that minimum when the
// ceiling allows it (the excess USDC stays in the wallet); when it does not, the ceiling blocks the round (0). A result below
// PLUME_MIN_REDEEM_BASE is therefore either 0 or what the collateral holds: see unwindStopReason.
export function unwindWithdrawBase({ collateralBase, debtBase, priceUsd, maxLtv, plumeFeeBps = 10 }) {
  const collateral = BigInt(collateralBase ?? 0)
  const cap = maxWithdrawBase({ collateralBase: collateral, debtBase, priceUsd, maxLtv })
  const need = neededWithdrawBase({ debtBase, priceUsd, plumeFeeBps })
  let sized = need < cap ? need : cap
  if (sized > 0n && sized < PLUME_MIN_REDEEM_BASE) sized = PLUME_MIN_REDEEM_BASE
  if (sized > cap) return 0n
  return sized < collateral ? sized : collateral
}
// Why a round cannot withdraw (its withdrawal is below Plume's minimum): the collateral is too small to redeem at all
// (UNWIND_DUST, repay from a USDC balance), or the LTV ceiling leaves no room (UNWIND_LTV_CAP).
export function unwindStopReason({ collateralBase }) {
  return BigInt(collateralBase ?? 0) < PLUME_MIN_REDEEM_BASE ? UNWIND_DUST : UNWIND_LTV_CAP
}
// The redemption's expected USDC (net of Plume's fee and CCTP) for `nopalBase` at priceUsd. Planning only: the quote decides.
export function estimatedRedeemNetBase(nopalBase, priceUsd) {
  const gross = BigInt(
    new D(String(nopalBase)).mul(positiveDecimal(priceUsd, 'price')).toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(),
  )
  const fee = (gross * BigInt(INSTANT_REDEEM_FEE_PPM)) / 1_000_000n
  const cctp = (gross * REDEEM_CCTP_BPS + 9_999n) / 10_000n
  const net = gross - fee - cctp
  return net > 0n ? net : 0n
}

// The round plan of an unwind (preview and the stored plan). Each round withdraws the nOPAL its debt needs, within the LTV
// ceiling and the collateral (unwindWithdrawBase), redeems it, and repays the net USDC less the Nysa fee on it (FR-13).
// Estimated at one price; a limit (no room to withdraw, or too many rounds) is reported in `limit` and the plan stops there.
// Pure.
export function planUnwind({
  collateralBase,
  debtBase,
  priceUsd,
  maxLtv,
  plumeFeeBps = 10,
  maxRounds = PLAN_MAX_ROUNDS,
}) {
  let collateral = BigInt(collateralBase ?? 0)
  let debt = BigInt(debtBase ?? 0)
  const rounds = []
  let limit = null
  while (debt > 0n) {
    if (rounds.length >= maxRounds) {
      limit = LIMIT_UNWIND_ROUNDS
      break
    }
    const withdraw = unwindWithdrawBase({ collateralBase: collateral, debtBase: debt, priceUsd, maxLtv, plumeFeeBps })
    if (withdraw < PLUME_MIN_REDEEM_BASE) {
      limit = unwindStopReason({ collateralBase: collateral })
      break
    }
    const net = estimatedRedeemNetBase(withdraw, priceUsd)
    const feeUsdc = calculateSwapFeeBaseUnits(net.toString(), plumeFeeBps)
    const received = net
    const repay = received - feeUsdc < debt ? received - feeUsdc : debt
    if (repay <= 0n) {
      limit = 'nopal-min-round'
      break
    }
    collateral -= withdraw
    debt -= repay
    rounds.push({
      index: rounds.length + 1,
      withdrawNopal: withdraw,
      expectedUsdc: received,
      feeUsdc,
      repayUsdc: repay,
      debtAfterUsdc: debt,
      collateralAfterNopal: collateral,
    })
  }
  const finalWithdraw = collateral > 0n ? collateral : 0n
  const sum = (key) => rounds.reduce((total, round) => total + round[key], 0n)
  return {
    rounds: rounds.map((round) => ({
      index: round.index,
      withdrawNopal: fromBase(round.withdrawNopal),
      expectedUsdc: fromBase(round.expectedUsdc),
      nysaFeeUsdc: fromBase(round.feeUsdc),
      repayUsdc: fromBase(round.repayUsdc),
      debtAfterUsdc: fromBase(round.debtAfterUsdc),
    })),
    roundCount: rounds.length,
    finalWithdrawNopal: debt === 0n ? fromBase(finalWithdraw) : null,
    // Each round: withdraw, redeem, repay (three prompts); the last withdraws the rest (one prompt).
    prompts: rounds.length * 3 + (debt === 0n && finalWithdraw > 0n ? 1 : 0),
    totalNysaFeeUsdc: fromBase(sum('feeUsdc')),
    totalRepayUsdc: fromBase(sum('repayUsdc')),
    remainingDebtUsdc: fromBase(debt),
    limit,
  }
}

// Finished: the rest is withdrawn, or the user stopped the sequence.
export function isUnwindFinished(sequence) {
  return (
    sequence?.kind === UNWIND_KIND &&
    (sequence.stoppedAt != null || (sequence.steps ?? []).some((step) => step.kind === LEVER_STEP.withdrawRest))
  )
}

// The latest redemption recorded (a refunded one is followed by its retry).
export function latestRedeemOf(steps) {
  let found = null
  for (const step of steps) if (step.kind === 'redeem') found = step
  return found
}

// USDC delivered to the wallet since a redemption was requested: the balance above its baseline (zero when it fell).
export function usdcDeliveredBase(walletUsdcBase, baselineBase) {
  const wallet = BigInt(walletUsdcBase ?? 0)
  if (baselineBase == null) return wallet
  const delivered = wallet - BigInt(baselineBase)
  return delivered > 0n ? delivered : 0n
}

// Plume's Solana redemption delivers the net USDC over CCTP; the same allowance as a mint's arrival applies.
export const redemptionArrivedBase = mintArrivedBase

const minBigOf = (a, b) => (a < b ? a : b)

// The nOPAL a redemption step would redeem now: the withdrawal recorded on the round, or a refunded redemption's nOPAL, capped
// at what the wallet holds. Null when no redemption is due.
export function unwindRedeemAmount(sequence, chain = {}) {
  const steps = sequence?.steps ?? []
  const last = steps[steps.length - 1]
  const walletNopal = BigInt(chain.walletNopalBase ?? 0)
  if (last?.kind === 'withdraw') return minBigOf(BigInt(last.withdrawBase), walletNopal)
  if (last?.kind === 'redeem') return minBigOf(BigInt(last.redeemBase), walletNopal)
  return null
}
// The next unwind step from the sequence on record and the chain state. Pure.
// chain: debtBase, collateralBase, walletNopalBase, walletUsdcBase (base units), priceUsd (USDC per nOPAL, decimal string),
// maxLtv (a fraction), redeemStatus ({ [solanaSignature]: 'pending' | 'completed' | 'refunded' | 'failed' }, read only when
// the redemption's USDC has not arrived), instantCovered (true, false, or undefined when no fresh quote was taken yet).
export function nextUnwindStep(sequence, chain = {}) {
  if (!sequence?.plan || sequence.kind !== UNWIND_KIND) return blocked('nopal-sequence-missing')
  if (isUnwindFinished(sequence)) return UNWIND_STEP.done
  const steps = sequence.steps ?? []
  const last = steps[steps.length - 1]
  const debt = BigInt(chain.debtBase ?? 0)
  const collateral = BigInt(chain.collateralBase ?? 0)
  const walletNopal = BigInt(chain.walletNopalBase ?? 0)
  const redeemStep = () => {
    if (chain.instantCovered === true) return UNWIND_STEP.redeemInstant
    if (chain.instantCovered === false) return UNWIND_STEP.redeemStandard
    return UNWIND_STEP.redeem
  }
  if (last?.kind === 'redeem') {
    const status = chain.redeemStatus?.[last.signature] ?? 'pending'
    if (status === 'failed') return blocked('plume-redeem-failed')
    if (status === 'refunded') {
      // Plume returned the nOPAL to the wallet: redeem it again. No withdraw, no repay, no second fee.
      if (walletNopal < BigInt(last.redeemBase)) return UNWIND_STEP.awaitRedeem
      return redeemStep()
    }
    const delivered = usdcDeliveredBase(chain.walletUsdcBase, last.usdcBaselineBase)
    if (status !== 'completed' || delivered < redemptionArrivedBase(last.expectedUsdcBase))
      return UNWIND_STEP.awaitRedeem
    // The debt was repaid elsewhere while the USDC was in flight: nothing is repaid, the rest is withdrawn.
    if (debt === 0n) return collateral > 0n ? UNWIND_STEP.withdrawRest : UNWIND_STEP.done
    return UNWIND_STEP.repay
  }
  if (last?.kind === 'withdraw') return redeemStep()
  if (debt > 0n) {
    const withdraw = unwindWithdrawBase({
      collateralBase: collateral,
      debtBase: debt,
      priceUsd: chain.priceUsd,
      maxLtv: chain.maxLtv,
      plumeFeeBps: chain.plumeFeeBps ?? 10,
    })
    if (withdraw < PLUME_MIN_REDEEM_BASE) return blocked(unwindStopReason({ collateralBase: collateral }))
    return UNWIND_STEP.withdraw
  }
  if (collateral > 0n) return UNWIND_STEP.withdrawRest
  return UNWIND_STEP.done
}

// The Nysa fee and the repayment on a redemption of `receivedBase` USDC (AC-06.3): the fee is `bps` of what was received,
// the repayment is the rest, capped at the debt (with the interest allowance of the close, repayFromBalance).
export function unwindRepayOf({ receivedBase, feeBase, debtBase, dust = DUST_BASE }) {
  const received = BigInt(receivedBase)
  const fee = BigInt(feeBase)
  const debt = BigInt(debtBase)
  const available = received - fee
  const cap = debt + debt / 10_000n + BigInt(dust)
  return { repayBase: available < cap ? available : cap, feeBase: fee }
}
