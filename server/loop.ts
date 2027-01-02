import { createHash } from 'node:crypto'
import Decimal from 'decimal.js'
import {
  address,
  createNoopSigner,
  none,
  some,
  type Account,
  type Address,
  type Instruction,
  type Option,
  type TransactionSigner,
} from '@solana/kit'
import { fetchAddressLookupTable, type AddressLookupTable } from '@solana-program/address-lookup-table'
import {
  getDepositWithLeverageIxs,
  getDepositWithLeverageSwapInputs,
  getWithdrawWithLeverageIxs,
  getWithdrawWithLeverageSwapInputs,
  getObligationType,
  KaminoAction,
  KaminoObligation,
  PROGRAM_ID,
  UserMetadata,
  ObligationTypeTag,
  type DepositLeverageCalcsResult,
  type DepositWithLeverageProps,
  type FlashBorrowType,
  type KaminoMarket,
  type KaminoReserve,
  type LedgerInstant,
  type SwapQuote,
  type WithdrawWithLeverageProps,
  type WithdrawWithLeverageSwapInputsProps,
} from '@kamino-finance/klend-sdk'
import { DEFAULT_LOOP_LIMITS, loopExposure, projectedLtvLimitPct } from '../shared/loop-policy.ts'
import { TOKENS, loopByMarket, loopMarket, type Token } from '../shared/config.ts'
import { parseBaseUnits } from '../shared/swap-fees.ts'
import { buildSwap, configuredFeeAccountForMint, FEE_BPS, type SwapBuild, type SwapFee } from './swap.ts'
import { rpc } from './rpc.ts'
import { getLive, reserveOf, refreshMarketForExecution, obligationByWallet } from './market.ts'
import { ataOf } from './account.ts'
import { simulateAtomicTransaction } from './tx.ts'
import { validateProviderSwapInstructions } from './swap-execution.ts'
import { composeAtomicOpenInstructions } from './loop-composition.ts'
import { LOOP_ACK_POLICY_VERSION, type Reason } from './strategy.ts'
import { loopMarketRiskStillCurrent, type Carry } from './loop-preview-validation.ts'
import type { Snapshot } from './market.ts'

// A Jupiter route, marked once the shared validator has accepted it.
export type LoopRoute = SwapBuild & { compositionValidated?: boolean }
type RouteValidator = typeof validateProviderSwapInstructions
type RouteVerifier = (route: LoopRoute) => Promise<boolean>
type Mints = { collateral: string; debt: string }
type TokenAccount = { account: string; mint: string }
type FeeEvent = TokenAccount & { amountBaseUnits: string; bps: number }
type TokenDelta = TokenAccount & { deltaBaseUnits: string }
type MarketRisk = ReturnType<typeof loopSdkMarketRisk>
type LoopContext = ReturnType<typeof loopContext>

type Callbacks = ReturnType<typeof createKaminoSwapCallbacks>
type LoopCallbacks = Pick<Callbacks, 'quoter' | 'swapper'> & Partial<Callbacks>
// Kamino's inputs; the quote and swap callbacks are added when its builder is called.
type OpenInputs = Omit<DepositWithLeverageProps<LoopRoute>, 'quoter' | 'swapper'>
type CloseInputs = Omit<WithdrawWithLeverageProps<LoopRoute>, 'quoter' | 'swapper' | 'referrer'> & {
  referrer?: Option<Address>
}
type OpenBuilder = typeof getDepositWithLeverageIxs<LoopRoute>
type CloseBuilder = typeof getWithdrawWithLeverageIxs<LoopRoute>

type LoopStrategy = { id?: string; enabled?: boolean; unavailableReasons?: Reason[]; carry?: Carry | null }
type RiskInputs = {
  slippageBps: number
  priceImpactPct: number
  quoteAgeSeconds: number
  oracleAgeSeconds: number
  oracleHeartbeatSeconds: number
}
// Amounts and ratios in tokens, as Kamino's SDK returns them.
type SdkPosition = {
  collateralMint: string
  collateralDecimals?: number
  collateralAmount: unknown
  collateralPriceUsd: unknown
  liabilityMint: string
  liabilityDecimals?: number
  debtBorrowAmount: unknown
  borrowFeeRatio?: unknown
  liabilityPriceUsd: unknown
  flashBorrowAmount?: unknown
  flashFeeRatio?: unknown
}
type Cost = {
  action: string
  mint: string | null
  amount?: string
  amountBaseUnits?: string | null
  bps?: number | null
  usd: number | null
}

// What a preview keeps on the server for the build that follows it.
export type ApplicationContext = {
  wallet: string
  marketId: string
  fundingAmount: string
  fundingBaseUnits: string
  leverage: number
  leverageQuote: LoopRoute
  callbacks: LoopCallbacks
}
export type LoopPreview = ReturnType<typeof buildLoopPreview> & {
  quoteStatus: string
  quoteError?: string
  quoteAt?: number
  sdk?: {
    marketRisk: MarketRisk
    flashBorrowFee: string
    collateralToDeposit: string
    debtToBorrow: string
    leverageSwapInputBaseUnits: string
    leverageSwapMinimumOutputBaseUnits: string | null
  }
  borrowCapacity?: number
}
type OpenPreview = Pick<LoopPreview, 'sdk'> & {
  marketId: string
  limits?: Partial<LoopPreview['limits']>
  applicationContext?: ApplicationContext | null
}

// An open Multiply position, as the account reads it (positions.ts).
export type LoopPosition = {
  id?: string
  wallet?: string
  market: { id?: string }
  obligation: { type: string; address: string }
}

// What the simulation of a built loop is checked against.
type PositionContext = {
  kind: 'loop-open' | 'loop-close'
  wallet: string
  collateralMint: string
  debtMint: string
  market: KaminoMarket
  marketAddress: string
  currentLedgerInstant: LedgerInstant
  positionObligationAddress: string
  collateralReserveAddress: string
  liabilityReserveAddress: string
  collateralMintFactor: string
  liabilityMintFactor: string
  fundingBaseUnits?: string // the last three: opens only
  collateralExchangeRate?: string
  authorizedPosition?: {
    collateralAmount: string
    collateralBaseUnits: string
    collateralCTokenBaseUnits: string
    liquidityBaseUnits: string
    debtAmount: string
    debtBaseUnits: string
    collateralPriceUsd: string
    debtPriceUsd: string
    maxProjectedLtvPct: number
    maxLeverage: number
  }
}
type SetupContext = { kind: 'loop-setup'; wallet: string; metadataAddress: string }
export type BuiltLoop = {
  instructions: Instruction[]
  feeEvents: FeeEvent[]
  ownerTokenAccounts: TokenAccount[]
  simulationAccounts: string[]
  simulationContext: PositionContext | SetupContext
}
export type LoopSimulation = Awaited<ReturnType<typeof simulateAtomicTransaction>> & {
  remainingDebtBaseUnits?: string
  positionOwner?: string
  positionCollateralBaseUnits?: string
  positionCollateralCTokenBaseUnits?: string
  positionDebtBaseUnits?: string
  positionCollateralAmount?: string
  positionDebtAmount?: string
  positionClosed?: boolean
  obligationBalances?: ReturnType<typeof obligationSimulationBalances>
}
// The parts of a Kamino obligation read here.
type ObligationReserves = {
  state?: {
    deposits?: readonly { depositReserve: unknown; depositedAmount: unknown }[]
    borrows?: readonly { borrowReserve: unknown; borrowedAmountSf: unknown }[]
  }
}
type ObligationBalances = ObligationReserves & {
  getDepositByReserve(reserve: Address): { amount: unknown } | undefined
  getBorrowByReserve(reserve: Address): { amount: unknown } | undefined
}

export class LoopPreviewError extends Error {}
const PreciseDecimal = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP })
const DEFAULT_RESERVE_ADDRESS = '11111111111111111111111111111111'
const MAX_ROUTER_FEE_ROUNDING_BASE_UNITS = 10n

function loopSdkMarketRisk(collateralReserve: KaminoReserve, liabilityReserve: KaminoReserve) {
  return {
    collateralPriceUsd: String(collateralReserve.getOracleMarketPrice()),
    liabilityPriceUsd: String(liabilityReserve.getOracleMarketPrice()),
    maxBorrowLtvPct: Number(collateralReserve.stats.loanToValue) * 100,
    liquidationLtvPct: Number(collateralReserve.stats.liquidationThreshold) * 100,
    collateralOracleTimestamp: Number(collateralReserve.tokenOraclePrice?.timestamp ?? 0),
    liabilityOracleTimestamp: Number(liabilityReserve.tokenOraclePrice?.timestamp ?? 0),
    collateralOracleHeartbeatSeconds: Number(collateralReserve.state.config.tokenInfo.maxAgePriceSeconds),
    liabilityOracleHeartbeatSeconds: Number(liabilityReserve.state.config.tokenInfo.maxAgePriceSeconds),
  }
}

function assertCurrentLoopMarketRisk(previewRisk: MarketRisk | undefined, fresh: LoopContext) {
  const risk = loopSdkMarketRisk(fresh.collateralReserve, fresh.liabilityReserve)
  const nowSeconds = Number(fresh.currentLedgerInstant?.blockTime)
  if (!loopMarketRiskStillCurrent(previewRisk, risk, nowSeconds)) {
    throw new LoopPreviewError(
      `Fresh oracle or market risk assumptions changed or are outside their reserve heartbeat; build a fresh preview. ${JSON.stringify({ preview: previewRisk, current: risk, nowSeconds })}`,
    )
  }
  return risk
}

function withinOneBaseUnit(left: unknown, right: unknown) {
  if (!/^\d+$/.test(String(left)) || !/^\d+$/.test(String(right))) return false
  const difference = BigInt(left as string) - BigInt(right as string)
  return difference >= -1n && difference <= 1n
}

function loopRoutesMatchWithinRounding(expected: LoopRoute | undefined, built: LoopRoute | undefined) {
  if (
    !expected ||
    !built ||
    expected.inputMint !== built.inputMint ||
    expected.outputMint !== built.outputMint ||
    expected.feeAccount !== built.feeAccount ||
    expected.feeAccountMint !== built.feeAccountMint ||
    expected.fee?.bps !== built.fee?.bps ||
    expected.fee?.mint !== built.fee?.mint ||
    expected.fee?.amountBaseUnits !== built.fee?.amountBaseUnits ||
    expected.fee?.routeDeltaVerified !== true ||
    built.fee?.routeDeltaVerified !== true ||
    expected.feeAccountMintVerified !== true ||
    built.feeAccountMintVerified !== true ||
    !withinOneBaseUnit(expected.inputAmountBaseUnits, built.inputAmountBaseUnits) ||
    !withinOneBaseUnit(expected.outputAmountBaseUnits, built.outputAmountBaseUnits) ||
    !withinOneBaseUnit(expected.minimumOutputBaseUnits, built.minimumOutputBaseUnits) ||
    !Array.isArray(expected.routePlan) ||
    !Array.isArray(built.routePlan) ||
    expected.routePlan.length !== built.routePlan.length
  )
    return false
  return expected.routePlan.every((hop: any, index) => {
    const actual: any = built.routePlan[index]
    return (
      hop.label === actual?.label &&
      hop.ammKey === actual?.ammKey &&
      hop.inputMint === actual?.inputMint &&
      hop.outputMint === actual?.outputMint &&
      hop.percent === actual?.percent
    )
  })
}

// Kamino's `slippagePct` is in percentage points (0.5 means 50 bps), unlike the router's basis-point field.
export function sdkSlippagePctFromBps(slippageBps: number) {
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000)
    throw new LoopPreviewError('Invalid Kamino slippage basis points.')
  return new Decimal(slippageBps).div(100)
}

function rawAmount(value: Decimal.Value | undefined) {
  let amount: Decimal
  try {
    amount = new Decimal(value!).floor()
  } catch {
    throw new LoopPreviewError('Invalid swap amount.')
  }
  if (!amount.isFinite() || amount.lte(0) || !amount.isInteger()) throw new LoopPreviewError('Invalid swap amount.')
  return amount.toFixed(0)
}

function tokenDecimals(mint: string, configured?: Record<string, number>) {
  const decimals = configured?.[mint] ?? Object.values(TOKENS).find((token) => token.mint === mint)?.decimals
  if (!Number.isSafeInteger(decimals) || decimals! < 0) throw new LoopPreviewError('Unsupported loop token mint.')
  return decimals!
}

function positiveDecimal(value: unknown, label: string, allowZero = false) {
  let parsed: Decimal
  try {
    parsed = new PreciseDecimal(String(value))
  } catch {
    throw new LoopPreviewError(`Invalid ${label}.`)
  }
  if (!parsed.isFinite() || (allowZero ? parsed.isNegative() : !parsed.gt(0)))
    throw new LoopPreviewError(`Invalid ${label}.`)
  return parsed
}

function decimalText(value: Decimal) {
  return value.toDecimalPlaces(38, Decimal.ROUND_HALF_UP).toFixed()
}

// Kamino's getDepositByReserve/getBorrowByReserve amounts are raw mint base units.
export function obligationRawAmountBaseUnits(value: unknown) {
  let amount: Decimal
  try {
    amount = new PreciseDecimal(String(value))
  } catch {
    throw new LoopPreviewError('Invalid raw obligation amount.')
  }
  if (!amount.isFinite() || amount.isNegative()) throw new LoopPreviewError('Invalid raw obligation amount.')
  return BigInt(amount.ceil().toFixed(0)).toString()
}

// As Kamino posts them: deposits floored, debt ceiled to mint base units.
export function sdkAmountBaseUnitsWithProtocolRounding(value: unknown, decimals: number, direction: 'floor' | 'ceil') {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18 || !['floor', 'ceil'].includes(direction)) {
    throw new LoopPreviewError('Invalid protocol amount rounding inputs.')
  }
  const scale = new PreciseDecimal(10).pow(decimals)
  const raw = positiveDecimal(value, 'SDK protocol amount').mul(scale)
  const rounded = direction === 'floor' ? raw.floor() : raw.ceil()
  return rounded.toFixed(0)
}

export function sdkAmountWithProtocolRounding(value: unknown, decimals: number, direction: 'floor' | 'ceil') {
  return decimalText(
    new PreciseDecimal(sdkAmountBaseUnitsWithProtocolRounding(value, decimals, direction)).div(
      new PreciseDecimal(10).pow(decimals),
    ),
  )
}

// Same rounding as the installed SDK: raw borrow, exclusive protocol fee, half-up origination fee.
export function sdkBorrowDebtBaseUnitsWithProtocolFee(
  value: unknown,
  decimals: number,
  market: KaminoMarket,
  reserve: KaminoReserve,
  hasReferrer = false,
) {
  if (!market?.state || typeof reserve?.calculateFees !== 'function' || typeof reserve?.getBorrowFee !== 'function') {
    throw new LoopPreviewError('Kamino borrow-fee inputs are unavailable for loop simulation.')
  }
  const receivedBaseUnits = sdkAmountBaseUnitsWithProtocolRounding(value, decimals, 'ceil')
  const debtWithFees = KaminoObligation.getDebtWithFeesForBorrowAmount(
    new PreciseDecimal(receivedBaseUnits),
    market,
    reserve,
    hasReferrer,
  )
  return obligationRawAmountBaseUnits(debtWithFees)
}

// As Kamino on-chain: liquidity_to_collateral + try_to_floor, then the cToken amount through the exchange rate.
export function sdkDepositPositionBaseUnitsWithExchangeRate(value: unknown, decimals: number, exchangeRate: unknown) {
  const rate = positiveDecimal(exchangeRate, 'collateral exchange rate')
  const liquidityBaseUnits = sdkAmountBaseUnitsWithProtocolRounding(value, decimals, 'floor')
  const cTokenBaseUnits = new PreciseDecimal(liquidityBaseUnits).mul(rate).floor().toFixed(0)
  // KaminoObligation.calculateObligationDeposits uses the SDK's default Decimal precision for cTokens / exchangeRate.
  const positionRawAmount = new Decimal(cTokenBaseUnits).div(new Decimal(rate.toString())).toString()
  const positionBaseUnits = obligationRawAmountBaseUnits(positionRawAmount)
  return { liquidityBaseUnits, cTokenBaseUnits, positionRawAmount, positionBaseUnits }
}

function obligationDepositCTokenBaseUnits(obligation: ObligationReserves, reserveAddress: string) {
  const deposit = obligation?.state?.deposits?.find((item) => String(item.depositReserve) === String(reserveAddress))
  if (!deposit) return '0'
  const amount = String(deposit.depositedAmount)
  if (!/^\d+$/.test(amount)) throw new LoopPreviewError('Simulated Multiply cToken amount is invalid.')
  return BigInt(amount).toString()
}

function assertSupportedLoopObligationReserves(
  obligation: ObligationReserves,
  collateralReserveAddress: string,
  liabilityReserveAddress: string,
) {
  if (!Array.isArray(obligation?.state?.deposits) || !Array.isArray(obligation?.state?.borrows)) {
    throw new LoopPreviewError('The selected Multiply obligation’s full reserve state is unavailable.')
  }
  for (const deposit of obligation.state.deposits) {
    const reserve = String(deposit.depositReserve)
    if (reserve === DEFAULT_RESERVE_ADDRESS) continue
    let amount: bigint
    try {
      amount = BigInt(String(deposit.depositedAmount))
    } catch {
      throw new LoopPreviewError('Multiply collateral reserve state is invalid.')
    }
    if (amount > 0n && reserve !== String(collateralReserveAddress)) {
      throw new LoopPreviewError(
        'Full close does not support extra active collateral reserves in this Multiply obligation.',
      )
    }
  }
  for (const borrow of obligation.state.borrows) {
    const reserve = String(borrow.borrowReserve)
    if (reserve === DEFAULT_RESERVE_ADDRESS) continue
    let amount: bigint
    try {
      amount = BigInt(String(borrow.borrowedAmountSf))
    } catch {
      throw new LoopPreviewError('Multiply debt reserve state is invalid.')
    }
    if (amount > 0n && reserve !== String(liabilityReserveAddress)) {
      throw new LoopPreviewError(
        'Full close does not support extra active borrow reserves in this Multiply obligation.',
      )
    }
  }
}

export function obligationSimulationBalances(obligation: ObligationBalances) {
  if (!Array.isArray(obligation?.state?.deposits) || !Array.isArray(obligation?.state?.borrows)) {
    throw new LoopPreviewError('Simulation omitted whole-obligation reserve state.')
  }
  const deposits = obligation.state.deposits.flatMap((deposit) => {
    const reserve = String(deposit.depositReserve)
    if (reserve === DEFAULT_RESERVE_ADDRESS) return []
    const cTokenBaseUnits = String(deposit.depositedAmount)
    if (!/^\d+$/.test(cTokenBaseUnits)) throw new LoopPreviewError('Simulated obligation cToken amount is invalid.')
    const hydrated = obligation.getDepositByReserve(address(reserve))?.amount
    return [
      {
        reserve,
        cTokenBaseUnits: BigInt(cTokenBaseUnits).toString(),
        amountBaseUnits: hydrated == null ? null : new PreciseDecimal(String(hydrated)).toString(),
      },
    ]
  })
  const borrows = obligation.state.borrows.flatMap((borrow) => {
    const reserve = String(borrow.borrowReserve)
    if (reserve === DEFAULT_RESERVE_ADDRESS) return []
    const amountScaled = String(borrow.borrowedAmountSf)
    if (!/^\d+$/.test(amountScaled)) throw new LoopPreviewError('Simulated obligation debt amount is invalid.')
    const hydrated = obligation.getBorrowByReserve(address(reserve))?.amount
    return [
      {
        reserve,
        amountScaled: BigInt(amountScaled).toString(),
        amountBaseUnits: hydrated == null ? null : new PreciseDecimal(String(hydrated)).toString(),
      },
    ]
  })
  return { deposits, borrows }
}

function canonicalize(value: any): any {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .flatMap((key) => (value[key] === undefined ? [] : [[key, canonicalize(value[key])]])),
    )
  return value
}

export function createLoopAcknowledgementKey({
  strategy,
  fundingAmount,
  leverage,
  leverageQuote,
  preview,
  sdkPosition,
  policyVersion = LOOP_ACK_POLICY_VERSION,
}: {
  strategy?: LoopStrategy | null
  fundingAmount: unknown
  leverage: unknown
  leverageQuote?: LoopRoute | null
  // The figures the user acknowledges: hashed as they are.
  preview: Record<'exposure' | 'limits' | 'risk' | 'fees' | 'costs' | 'knownCostsTotalUsd' | 'feeTotalUsd', unknown>
  sdkPosition?: SdkPosition | null
  policyVersion?: string
}) {
  if (!strategy?.carry?.requiresAcknowledgement || !sdkPosition || !leverageQuote) return null
  const fundingBaseUnits = parseBaseUnits(
    String(fundingAmount),
    TOKENS[loopByMarket(strategy.id)?.collateral ?? 'svm-usdc'].decimals,
  ).toString()
  const signedPreview = {
    policyVersion,
    marketId: strategy.id,
    fundingTokenId: loopByMarket(strategy.id)?.collateral,
    fundingAmountBaseUnits: fundingBaseUnits,
    selectedLeverage: String(leverage),
    rateAssumptions: strategy.carry.assumptions ?? null,
    carry: {
      estimatedCarryPct: strategy.carry.estimatedCarryPct ?? null,
      asOf: strategy.carry.asOf ?? null,
    },
    routes: { leverage: leverageQuote },
    sdkPosition,
    economics: {
      exposure: preview.exposure,
      limits: preview.limits,
      risk: preview.risk,
      fees: preview.fees,
      costs: preview.costs,
      knownCostsTotalUsd: preview.knownCostsTotalUsd,
      feeTotalUsd: preview.feeTotalUsd,
    },
  }
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(signedPreview)))
    .digest('hex')
}

function sdkPositionExposure(position: SdkPosition) {
  const collateralAmount = positiveDecimal(position.collateralAmount, 'SDK collateral amount')
  const collateralPriceUsd = positiveDecimal(position.collateralPriceUsd, 'collateral USD price')
  const debtBorrowAmount = positiveDecimal(position.debtBorrowAmount, 'SDK debt amount', true)
  const liabilityPriceUsd = positiveDecimal(position.liabilityPriceUsd, 'liability USD price')
  const borrowFeeRatio = positiveDecimal(position.borrowFeeRatio ?? 0, 'borrow fee ratio', true)
  const collateralValue = collateralAmount.mul(collateralPriceUsd)
  const debtAmount = debtBorrowAmount.mul(new PreciseDecimal(1).add(borrowFeeRatio))
  const debt = debtAmount.mul(liabilityPriceUsd)
  if (!collateralValue.gt(0) || !debt.lt(collateralValue))
    throw new LoopPreviewError('SDK position has no positive collateral equity.')
  const equity = collateralValue.minus(debt)
  const projectedLtvPct = debt.div(collateralValue).mul(100)
  return {
    equity: decimalText(equity),
    grossCollateral: decimalText(collateralValue),
    debt: decimalText(debt),
    leverage: decimalText(collateralValue.div(equity)),
    projectedLtvPct: decimalText(projectedLtvPct),
    source: 'kamino-sdk-net-route',
    collateralAmount: decimalText(collateralAmount),
    borrowAmount: decimalText(debtBorrowAmount),
    debtAmount: decimalText(debtAmount),
    collateralMint: position.collateralMint,
    collateralPriceUsd: decimalText(collateralPriceUsd),
    liabilityMint: position.liabilityMint,
    liabilityPriceUsd: decimalText(liabilityPriceUsd),
  }
}

function estimateSdkCosts(position: SdkPosition & { swapFees?: Cost[] }, feePricesUsd: Record<string, number>) {
  const costs: Cost[] = []
  const debtBorrowAmount = positiveDecimal(position.debtBorrowAmount, 'SDK debt amount', true)
  const borrowFeeRatio = positiveDecimal(position.borrowFeeRatio ?? 0, 'borrow fee ratio', true)
  const debtPrice = positiveDecimal(position.liabilityPriceUsd, 'liability USD price')
  const borrowFee = debtBorrowAmount.mul(borrowFeeRatio)
  costs.push({
    action: 'borrow-origination-fee',
    mint: position.liabilityMint,
    amount: decimalText(borrowFee),
    usd: Number(borrowFee.mul(debtPrice).toString()),
  })

  const flashBorrowAmount = positiveDecimal(position.flashBorrowAmount ?? 0, 'SDK flash borrow amount', true)
  const flashFeeRatio = positiveDecimal(position.flashFeeRatio ?? 0, 'flash fee ratio', true)
  const flashFee = flashBorrowAmount.mul(flashFeeRatio)
  const collateralPrice = positiveDecimal(position.collateralPriceUsd, 'collateral USD price')
  costs.push({
    action: 'flash-loan-fee',
    mint: position.collateralMint,
    amount: decimalText(flashFee),
    usd: Number(flashFee.mul(collateralPrice).toString()),
  })

  for (const fee of position.swapFees ?? []) {
    const amountBaseUnits = positiveDecimal(fee.amountBaseUnits, 'provider swap fee', true)
    const decimals = tokenDecimals(fee.mint!)
    const price = feePricesUsd[fee.mint!]
    costs.push({
      action: fee.action,
      mint: fee.mint,
      amountBaseUnits: amountBaseUnits.toFixed(0),
      usd: Number.isFinite(price)
        ? Number(amountBaseUnits.div(new PreciseDecimal(10).pow(decimals)).mul(price).toString())
        : null,
    })
  }
  const known = costs.every((cost) => Number.isFinite(cost.usd))
  return { costs, knownCostsTotalUsd: known ? costs.reduce((sum, cost) => sum + cost.usd!, 0) : null }
}

type LookupTables = Account<AddressLookupTable>[]
type LookupTableResolver = (
  tables: string[],
  expected: LoopRoute['addressesByLookupTableAddress'],
) => Promise<LookupTables> | LookupTables
async function resolveLookupTables(built: LoopRoute, resolver?: LookupTableResolver) {
  const tables = Object.keys(built.addressesByLookupTableAddress ?? {})
  if (!tables.length) return []
  if (typeof resolver === 'function') return resolver(tables, built.addressesByLookupTableAddress)
  if (!rpc) throw new LoopPreviewError('Lookup table accounts require a configured backend RPC.')
  const accounts = await Promise.all(
    tables.map(async (table) => {
      const account = await fetchAddressLookupTable(rpc!, address(table), { commitment: 'confirmed' })
      const expected = built.addressesByLookupTableAddress[table]
      if (expected.some((item) => !account.data.addresses.includes(item)))
        throw new LoopPreviewError('Swap provider lookup table changed after quote.')
      return account
    }),
  )
  return accounts
}

type SwapInputs = {
  inputMint: string
  outputMint: string
  inputAmountLamports: Decimal
  minOutAmountLamports?: Decimal
}
type CallbackOptions = {
  wallet: string
  buildSwapFn?: typeof buildSwap
  getFeeAccount?: typeof configuredFeeAccountForMint
  tokenDecimals?: Record<string, number>
  lookupTableResolver?: LookupTableResolver
  providerApiKey?: string
  signal?: AbortSignal
  slippageBps?: number
  localForkSimulation?: boolean
  localForkRpcUrl?: string
  localRouteProgramVerifier?: RouteVerifier
  onSwapComposed?: (route: LoopRoute) => void | Promise<void>
  routeQuotes?: LoopRoute[]
  validateRoute?: RouteValidator
}
// Kamino's quote-only preview and its instruction builder share these callbacks.
export function createKaminoSwapCallbacks(
  {
    wallet,
    buildSwapFn = buildSwap,
    getFeeAccount = configuredFeeAccountForMint,
    tokenDecimals: decimals = {},
    lookupTableResolver,
    providerApiKey = process.env.JUPITER_API_KEY,
    signal,
    // The installed SDK budgets 50 bps when sizing flash repayment; quote the route at 49 bps so its provider min-out
    // remains above that repayment amount after 10-bps fee arithmetic and integer-base-unit rounding.
    slippageBps = 49,
    localForkSimulation = false,
    localForkRpcUrl,
    localRouteProgramVerifier,
    onSwapComposed,
    routeQuotes = [],
    validateRoute = validateProviderSwapInstructions,
  }: CallbackOptions = {} as CallbackOptions,
) {
  if (typeof wallet !== 'string' || !wallet)
    throw new LoopPreviewError('Wallet address is required for the loop quote.')
  if (localForkSimulation) {
    let hostname: string
    try {
      hostname = new URL(localForkRpcUrl!).hostname.toLowerCase()
    } catch {
      throw new LoopPreviewError('Local simulation requires a loopback validator URL.')
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) || typeof localRouteProgramVerifier !== 'function') {
      throw new LoopPreviewError(
        'Unapproved route composition requires a loopback RPC and verified deployed programs on the local validator.',
      )
    }
  }
  const routeCache = new Map<string, LoopRoute>()
  const composedRoutes: LoopRoute[] = []
  let pricingQuoteOverride: LoopRoute | null = null
  const routeKey = (inputMint: string, outputMint: string, inputAmountBaseUnits: string) =>
    `${wallet}:${inputMint}:${outputMint}:${inputAmountBaseUnits}`
  for (const quote of routeQuotes) {
    if (quote?.inputMint && quote?.outputMint && quote?.inputAmountBaseUnits) {
      routeCache.set(routeKey(quote.inputMint, quote.outputMint, quote.inputAmountBaseUnits), quote)
    }
  }
  let quotesSealed = false
  const prepare = async (inputs: SwapInputs) => {
    const inputMint = String(inputs?.inputMint ?? '')
    const outputMint = String(inputs?.outputMint ?? '')
    const inputAmountBaseUnits = rawAmount(inputs?.inputAmountLamports)
    const feeDestination = await getFeeAccount(outputMint)
    if (
      !feeDestination ||
      feeDestination.mint !== outputMint ||
      (FEE_BPS && typeof feeDestination.account !== 'string')
    ) {
      throw new LoopPreviewError('A validated output-mint Nysa fee account is not configured for this swap.')
    }
    const key = routeKey(inputMint, outputMint, inputAmountBaseUnits)
    let built = routeCache.get(key)
    if (!built) {
      if (quotesSealed) throw new LoopPreviewError('Swap amount changed after the loop preview; build a fresh preview.')
      built = await buildSwapFn({
        inputMint,
        outputMint,
        inputAmountBaseUnits,
        wallet,
        feeAccount: feeDestination.account,
        feeAccountMint: outputMint,
        providerApiKey,
        slippageBps,
        signal,
      })
      routeCache.set(key, built)
    } else if (FEE_BPS && (built.feeAccount !== feeDestination.account || built.feeAccountMint !== outputMint)) {
      throw new LoopPreviewError('The fee destination changed after the loop preview; build a fresh preview.')
    }
    if (
      !built ||
      !built.fee?.routeDeltaVerified ||
      !built.programPolicy ||
      built.feeAccountMintVerified !== true ||
      !Array.isArray(built.instructions) ||
      built.instructions.length === 0 ||
      typeof validateRoute !== 'function'
    ) {
      throw new LoopPreviewError('Swap route did not verify its Nysa fee and provider route.')
    }
    if (!localForkSimulation && !built.programPolicy.approved) {
      throw new LoopPreviewError('Swap route programs and fee-account mint are not approved for composition.')
    }
    try {
      await validateRoute(
        {
          wallet,
          inputMint,
          outputMint,
          amountBaseUnits: inputAmountBaseUnits,
          slippageBps: built.slippageBps,
        },
        built,
      )
    } catch (error: any) {
      throw new LoopPreviewError(
        `Swap route failed the shared router validator: ${error?.message ?? 'unsupported route.'}`,
      )
    }
    if (built.compositionValidated !== true) built = { ...built, compositionValidated: true }
    routeCache.set(key, built)
    return { built, inputMint, outputMint, inputAmountBaseUnits }
  }

  const quoter = async (inputs: SwapInputs): Promise<SwapQuote<LoopRoute>> => {
    const inputMint = String(inputs?.inputMint ?? '')
    const outputMint = String(inputs?.outputMint ?? '')
    if (
      pricingQuoteOverride &&
      (pricingQuoteOverride.inputMint !== inputMint || pricingQuoteOverride.outputMint !== outputMint)
    ) {
      throw new LoopPreviewError('Pinned leverage quote does not match the SDK swap token pair.')
    }
    const quoteInputs = pricingQuoteOverride
      ? { ...inputs, inputAmountLamports: new Decimal(pricingQuoteOverride.inputAmountBaseUnits) }
      : inputs
    const { built, inputAmountBaseUnits } = await prepare(quoteInputs)
    const inDecimals = tokenDecimals(inputMint, decimals)
    const outDecimals = tokenDecimals(outputMint, decimals)
    const inputTokens = new Decimal(inputAmountBaseUnits).div(new Decimal(10).pow(inDecimals))
    const outputTokens = new Decimal(built.outputAmountBaseUnits).div(new Decimal(10).pow(outDecimals))
    if (inputTokens.lte(0) || outputTokens.lte(0)) throw new LoopPreviewError('Swap quote returned no usable output.')
    return { priceAInB: outputTokens.div(inputTokens), quoteResponse: built }
  }

  const swapper = async (inputs: SwapInputs, _klendAccounts: unknown, quote: SwapQuote<LoopRoute>) => {
    const inputMint = String(inputs?.inputMint ?? '')
    const outputMint = String(inputs?.outputMint ?? '')
    const inputAmountBaseUnits = rawAmount(inputs?.inputAmountLamports)
    let built = quote?.quoteResponse
    if (
      !built ||
      built.inputMint !== inputMint ||
      built.outputMint !== outputMint ||
      built.inputAmountBaseUnits !== inputAmountBaseUnits
    ) {
      ;({ built } = await prepare(inputs))
    }
    if (built.fee?.bps !== FEE_BPS || (FEE_BPS && built.fee?.mint !== outputMint))
      throw new LoopPreviewError('Kamino swapper requires the same fee-aware output-mint policy as its route quote.')
    if (
      !Number.isFinite(built.quoteAt) ||
      Date.now() - built.quoteAt < 0 ||
      Date.now() - built.quoteAt > LOOP_COMPOSE_WINDOW_MS
    ) {
      throw new LoopPreviewError('Kamino swap quote expired before instruction composition.')
    }
    if (built.compositionValidated !== true)
      throw new LoopPreviewError('Swap route was not validated for atomic composition.')
    if (localForkSimulation) {
      if (
        !built.fee.routeDeltaVerified ||
        !built.feeAccountMintVerified ||
        !(await localRouteProgramVerifier!(built))
      ) {
        throw new LoopPreviewError(
          'Local route must have a verified fee account and deployed local route programs before simulation.',
        )
      }
    } else if (!built.programPolicy.approved || !built.feeAccountMintVerified || !built.fee?.routeDeltaVerified) {
      throw new LoopPreviewError('Swap route or fee account is not approved for atomic composition.')
    }
    if (
      inputs.minOutAmountLamports != null &&
      BigInt(built.minimumOutputBaseUnits) < BigInt(rawAmount(new Decimal(inputs.minOutAmountLamports).ceil()))
    ) {
      throw new LoopPreviewError(
        `Swap provider minimum output ${built.minimumOutputBaseUnits} is below Kamino’s required flash-repayment amount ${rawAmount(new Decimal(inputs.minOutAmountLamports).ceil())}.`,
      )
    }
    composedRoutes.push(built)
    if (typeof onSwapComposed === 'function') await onSwapComposed(built)
    const lookupTables = await resolveLookupTables(built, lookupTableResolver)
    return [{ preActionIxs: [], swapIxs: built.instructions, lookupTables, quote }]
  }

  return {
    quoter,
    swapper,
    sealQuotes() {
      quotesSealed = true
    },
    beginComposition() {
      quotesSealed = false
    },
    setPricingQuote(route: LoopRoute | null) {
      pricingQuoteOverride = route ?? null
    },
    composedQuotes() {
      return composedRoutes.slice()
    },
    async authorizeComposedRoute(route: LoopRoute) {
      if (!localForkSimulation) return route?.programPolicy?.approved === true
      return (
        route?.fee?.routeDeltaVerified === true &&
        route?.feeAccountMintVerified === true &&
        typeof localRouteProgramVerifier === 'function' &&
        (await localRouteProgramVerifier(route))
      )
    },
  }
}

type PreviewInputs = {
  fundingAmount: string | number
  leverage: string | number
  strategy?: LoopStrategy | null
  maxBorrowLtvPct: number
  liquidationLtvPct: number
  tighterProjectedLtvPct?: number | null
  riskInputs?: RiskInputs | null
  leverageQuote?: LoopRoute | null
  feePricesUsd?: Record<string, number>
  sdkPosition?: SdkPosition | null
  fundingPriceUsd?: string | number
  collateralPriceUsd?: string | number | null
}
export function buildLoopPreview(
  {
    fundingAmount,
    leverage,
    strategy = null,
    maxBorrowLtvPct,
    liquidationLtvPct,
    tighterProjectedLtvPct = null,
    riskInputs = null,
    leverageQuote = null,
    feePricesUsd = {},
    sdkPosition = null,
    fundingPriceUsd = 1,
    collateralPriceUsd = null,
  }: PreviewInputs = {} as PreviewInputs,
) {
  const parsedFundingPrice = Number(fundingPriceUsd)
  const fundingAmountUsd = new Decimal(String(fundingAmount))
    .mul(Number.isFinite(parsedFundingPrice) && parsedFundingPrice > 0 ? String(parsedFundingPrice) : '1')
    .toString()
  const exposure = sdkPosition
    ? sdkPositionExposure(sdkPosition)
    : { ...loopExposure(fundingAmountUsd, leverage), source: 'target-estimate' }
  const ltvLimitPct = projectedLtvLimitPct(maxBorrowLtvPct, liquidationLtvPct, tighterProjectedLtvPct)
  const violations: string[] = []
  if (Number(exposure.projectedLtvPct) > ltvLimitPct) violations.push('projected-ltv-cap')
  if (Number(exposure.leverage) > DEFAULT_LOOP_LIMITS.maxLeverage) violations.push('leverage-cap')
  if (!riskInputs) violations.push('risk-data-unavailable')
  else {
    if (!Number.isFinite(riskInputs.slippageBps) || riskInputs.slippageBps > DEFAULT_LOOP_LIMITS.maxSlippageBps)
      violations.push('slippage-cap')
    if (
      !Number.isFinite(riskInputs.priceImpactPct) ||
      riskInputs.priceImpactPct > DEFAULT_LOOP_LIMITS.maxPriceImpactPct
    )
      violations.push('price-impact-cap')
    if (
      !Number.isFinite(riskInputs.quoteAgeSeconds) ||
      riskInputs.quoteAgeSeconds > DEFAULT_LOOP_LIMITS.maxQuoteAgeSeconds
    )
      violations.push('stale-quote')
    if (
      !Number.isFinite(riskInputs.oracleAgeSeconds) ||
      !Number.isFinite(riskInputs.oracleHeartbeatSeconds) ||
      riskInputs.oracleHeartbeatSeconds <= 0 ||
      riskInputs.oracleAgeSeconds > riskInputs.oracleHeartbeatSeconds
    )
      violations.push('stale-oracle')
  }
  const fees: Cost[] = leverageQuote
    ? [{ action: 'leverage-swap', fee: leverageQuote.fee as SwapFee | undefined }].map(({ action, fee }) => ({
        action,
        mint: fee?.mint ?? null,
        amountBaseUnits: fee?.amountBaseUnits ?? null,
        bps: fee?.bps ?? null,
        usd:
          fee?.bps === 0
            ? 0
            : fee?.mint && fee?.amountBaseUnits && Number.isFinite(feePricesUsd[fee.mint])
              ? (Number(fee.amountBaseUnits) / 10 ** tokenDecimals(fee.mint)) * feePricesUsd[fee.mint]
              : null,
      }))
    : []
  const estimatedCosts = sdkPosition
    ? estimateSdkCosts({ ...sdkPosition, swapFees: fees.filter((fee) => fee.bps! > 0) }, feePricesUsd)
    : {
        costs: fees,
        knownCostsTotalUsd: fees.every((fee) => fee.usd != null) ? fees.reduce((sum, fee) => sum + fee.usd!, 0) : null,
      }
  const projectedLtv = new PreciseDecimal(exposure.projectedLtvPct)
  const liquidationLimit = positiveDecimal(liquidationLtvPct, 'liquidation LTV')
  // Without an SDK quote, from the target exposure at the oracle price (it read $0 before).
  const collateralPrice = sdkPosition
    ? positiveDecimal(sdkPosition.collateralPriceUsd, 'collateral USD price')
    : positiveDecimal(String(collateralPriceUsd ?? fundingPriceUsd), 'collateral USD price')
  const collateralAmount = sdkPosition
    ? positiveDecimal(sdkPosition.collateralAmount, 'SDK collateral amount')
    : new Decimal(exposure.grossCollateral).div(collateralPrice)
  const debtAmountUsd = new Decimal(exposure.debt)
  const liquidationPriceUsd =
    collateralAmount && collateralPrice ? debtAmountUsd.div(collateralAmount.mul(liquidationLimit.div(100))) : null
  const liquidationPriceDeclinePct =
    liquidationPriceUsd && collateralPrice
      ? new PreciseDecimal(1).minus(liquidationPriceUsd.div(collateralPrice)).mul(100)
      : null
  const unavailableReasons = [...(strategy?.unavailableReasons ?? [])]
  const strategyExecutionEligible =
    strategy?.enabled === true ||
    (strategy?.carry?.requiresAcknowledgement === true &&
      unavailableReasons.length > 0 &&
      unavailableReasons.every((item) => item?.code === 'carry-acknowledgement-required'))
  const riskMessages: Record<string, string> = {
    'projected-ltv-cap': `At this leverage the loan would pass Kamino's ${Number(ltvLimitPct)}% LTV limit once swap costs are counted. Lower the leverage a little.`,
    'leverage-cap': `Loops go up to ${DEFAULT_LOOP_LIMITS.maxLeverage}x.`,
    'price-impact-cap': `This size would move the pool price by more than ${DEFAULT_LOOP_LIMITS.maxPriceImpactPct}%. Try a smaller amount or lower leverage.`,
    'slippage-cap': 'The swap needs more slippage than loops allow right now. Try a smaller amount or lower leverage.',
    'stale-quote': 'The quote is refreshing. Try again in a moment.',
    'stale-oracle': "Kamino's price feed for this market is refreshing. Try again in a few seconds.",
    'risk-data-unavailable': 'Market risk data is still loading. Try again in a few seconds.',
  }
  for (const violation of violations) unavailableReasons.push({ code: violation, message: riskMessages[violation] })
  if (fees.length !== 1)
    unavailableReasons.push({
      code: 'swap-quotes-unavailable',
      message: 'The loop swap needs a fee-aware provider quote.',
    })
  const preview = {
    available: strategyExecutionEligible && violations.length === 0 && fees.length === 1,
    executionEnabled: false,
    executionPlan: {
      atomicTransactions: 1,
      routerSwaps: fees.length,
      loopPasses: 1,
      description:
        'Kamino builds the target leverage in one flash-loan Multiply transaction; the leverage value is not a count of repeated wallet transactions.',
    },
    exposure,
    limits: { maxLeverage: DEFAULT_LOOP_LIMITS.maxLeverage, projectedLtvPct: ltvLimitPct },
    risk: {
      projectedLtvPct: exposure.projectedLtvPct,
      liquidationLtvPct: Number(liquidationLimit.toString()),
      healthFactor: projectedLtv.gt(0) ? decimalText(liquidationLimit.div(projectedLtv)) : null,
      liquidationPriceUsd: liquidationPriceUsd ? decimalText(liquidationPriceUsd) : null,
      liquidationPriceDeclinePct: liquidationPriceDeclinePct ? decimalText(liquidationPriceDeclinePct) : null,
      violations,
    },
    carry: {
      ...(strategy?.carry ?? { estimatedCarryPct: null }),
      acknowledgementKey: null as string | null,
      ...(strategy?.carry?.requiresAcknowledgement ? { acknowledgementPolicyVersion: LOOP_ACK_POLICY_VERSION } : {}),
    },
    fees,
    costs: estimatedCosts.costs,
    knownCostsTotalUsd: estimatedCosts.knownCostsTotalUsd,
    feeTotalUsd: fees.every((fee) => fee.usd != null) ? fees.reduce((sum, fee) => sum + fee.usd!, 0) : null,
    unavailableReasons,
  }
  preview.carry.acknowledgementKey = createLoopAcknowledgementKey({
    strategy,
    fundingAmount,
    leverage,
    leverageQuote,
    preview,
    sdkPosition,
  })
  return preview
}

type QuoteCallbacks = Pick<Callbacks, 'quoter'>
export function quoteMultiplyOpen(inputs: OpenInputs, callbacks: QuoteCallbacks) {
  return getDepositWithLeverageSwapInputs({ ...inputs, quoter: callbacks.quoter })
}

// A loop preview lives 90s (read it, click); a built loop transaction 45s from its quote (approve it in the wallet).
// The build reuses the preview's swap quote (the app refreshes the preview on click, so it is seconds old): it must be
// at most 30s old when composed. The signed transaction's own minimum output still binds the price.
export const LOOP_PREVIEW_TTL_MS = 90_000
export const LOOP_SIGNING_WINDOW_MS = 45_000
export const LOOP_COMPOSE_WINDOW_MS = 30_000

export async function quoteMultiplyOpenAtFinalAmount(
  inputs: OpenInputs,
  callbacks: Pick<Callbacks, 'quoter' | 'setPricingQuote'>,
  quoteSdk = quoteMultiplyOpen,
  { maxIterations = 6 }: { maxIterations?: number } = {},
) {
  if (
    typeof quoteSdk !== 'function' ||
    typeof callbacks?.quoter !== 'function' ||
    typeof callbacks?.setPricingQuote !== 'function' ||
    !Number.isSafeInteger(maxIterations) ||
    maxIterations < 1 ||
    maxIterations > 12
  ) {
    throw new LoopPreviewError('Cannot converge the final SDK swap quote.')
  }
  let sdkPreview: Awaited<ReturnType<typeof quoteMultiplyOpen>> | undefined
  const attempts: { quotedAmountBaseUnits: string | null; sdkAmountBaseUnits: string }[] = []
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    sdkPreview = await quoteSdk(inputs, callbacks)
    const route = sdkPreview?.initialInputs?.swapQuote?.quoteResponse
    const swapInputs = sdkPreview?.swapInputs
    const finalAmount = rawAmount(swapInputs?.inputAmountLamports)
    attempts.push({ quotedAmountBaseUnits: route?.inputAmountBaseUnits ?? null, sdkAmountBaseUnits: finalAmount })
    const inputMint = String(swapInputs?.inputMint ?? route?.inputMint ?? '')
    const outputMint = String(swapInputs?.outputMint ?? route?.outputMint ?? '')
    if (!route || !inputMint || !outputMint || route.inputMint !== inputMint || route.outputMint !== outputMint) {
      throw new LoopPreviewError('Kamino SDK returned an invalid final swap quote.')
    }
    if (route.inputAmountBaseUnits === finalAmount) {
      callbacks.setPricingQuote(route)
      return { sdkPreview, leverageQuote: route }
    }
    if (iteration === maxIterations - 1) break
    callbacks.setPricingQuote(null)
    const finalQuote = await callbacks.quoter({
      inputMint,
      outputMint,
      inputAmountLamports: new Decimal(finalAmount),
    })
    const exactRoute = finalQuote?.quoteResponse
    if (
      !exactRoute ||
      exactRoute.inputMint !== inputMint ||
      exactRoute.outputMint !== outputMint ||
      exactRoute.inputAmountBaseUnits !== finalAmount
    ) {
      throw new LoopPreviewError('Router could not quote the SDK final swap amount exactly.')
    }
    callbacks.setPricingQuote(exactRoute)
  }
  // Jupiter's integer output rounding can make the SDK's derived input alternate between adjacent base units: re-quote
  // the final input, ignoring the first estimate, and accept it once three re-quotes settle within one base unit.
  // The economic builder still re-quotes that amount, and its simulation stays the authority.
  const finalAttempts = attempts.slice(-3)
  const adjacentRoundingOnly =
    attempts.length === maxIterations &&
    finalAttempts.length === 3 &&
    finalAttempts.every(
      ({ quotedAmountBaseUnits, sdkAmountBaseUnits }) =>
        quotedAmountBaseUnits != null &&
        /^\d+$/.test(quotedAmountBaseUnits) &&
        /^\d+$/.test(sdkAmountBaseUnits) &&
        BigInt(quotedAmountBaseUnits) - BigInt(sdkAmountBaseUnits) <= 1n &&
        BigInt(sdkAmountBaseUnits) - BigInt(quotedAmountBaseUnits) <= 1n,
    )
  if (adjacentRoundingOnly && sdkPreview) {
    const swapInputs = sdkPreview.swapInputs
    const finalAmount = rawAmount(swapInputs?.inputAmountLamports)
    const inputMint = String(swapInputs?.inputMint ?? '')
    const outputMint = String(swapInputs?.outputMint ?? '')
    callbacks.setPricingQuote(null)
    const finalQuote = await callbacks.quoter({ inputMint, outputMint, inputAmountLamports: new Decimal(finalAmount) })
    const route = finalQuote?.quoteResponse
    if (
      route?.inputMint === inputMint &&
      route?.outputMint === outputMint &&
      route?.inputAmountBaseUnits === finalAmount
    ) {
      callbacks.setPricingQuote(route)
      const priorSwapQuote = sdkPreview.initialInputs?.swapQuote
      const normalizedPreview = priorSwapQuote
        ? {
            ...sdkPreview,
            initialInputs: { ...sdkPreview.initialInputs, swapQuote: { ...priorSwapQuote, quoteResponse: route } },
          }
        : sdkPreview
      return { sdkPreview: normalizedPreview, leverageQuote: route }
    }
  }
  throw new LoopPreviewError(
    `Kamino SDK final swap quote did not converge within ${maxIterations} iterations: ${JSON.stringify(attempts)}.`,
  )
}

export function quoteMultiplyFullClose(inputs: CloseInputs, callbacks: QuoteCallbacks) {
  return getWithdrawWithLeverageSwapInputs({
    ...inputs,
    quoter: callbacks.quoter,
  } as WithdrawWithLeverageSwapInputsProps<LoopRoute>)
}

export function buildMultiplyOpenIxs(
  inputs: OpenInputs,
  callbacks: LoopCallbacks,
  builder: OpenBuilder = getDepositWithLeverageIxs,
) {
  if (typeof callbacks?.quoter !== 'function' || typeof callbacks?.swapper !== 'function')
    throw new LoopPreviewError('Open requires fee-aware quote and swap callbacks.')
  if (inputs?.obligation) {
    const deposits = inputs.obligation.refreshedStats?.userTotalDeposit
    const borrows = inputs.obligation.refreshedStats?.userTotalBorrow
    if (deposits == null || borrows == null)
      throw new LoopPreviewError(
        'Cannot verify that the target Multiply obligation is empty; opening cannot top up an existing position.',
      )
    if (
      positiveDecimal(deposits, 'existing obligation deposits', true).gt(0) ||
      positiveDecimal(borrows, 'existing obligation debt', true).gt(0)
    ) {
      throw new LoopPreviewError('A Multiply position already exists for this pair; opening cannot top it up.')
    }
  }
  const leverage = positiveDecimal(inputs?.targetLeverage, 'target leverage')
  if (leverage.lte(1) || leverage.gt(DEFAULT_LOOP_LIMITS.maxLeverage))
    throw new LoopPreviewError(`Target leverage must be above 1 and at most ${DEFAULT_LOOP_LIMITS.maxLeverage}.`)
  return builder({
    ...inputs,
    obligationTypeTagOverride: ObligationTypeTag.Multiply,
    quoter: callbacks.quoter,
    swapper: callbacks.swapper,
  })
}

export function buildMultiplyFullCloseIxs(
  inputs: CloseInputs,
  callbacks: LoopCallbacks,
  builder: CloseBuilder = getWithdrawWithLeverageIxs,
) {
  if (inputs?.isClosingPosition !== true) throw new LoopPreviewError('Full close requires the SDK full close branch.')
  if (!inputs.obligation || typeof callbacks?.quoter !== 'function' || typeof callbacks?.swapper !== 'function') {
    throw new LoopPreviewError('Full close requires the live obligation and fee-aware quote and swap callbacks.')
  }
  const deposited = positiveDecimal(inputs.deposited, 'obligation collateral amount')
  positiveDecimal(inputs.borrowed, 'obligation debt amount')
  return builder({
    ...inputs,
    withdrawAmount: deposited,
    isClosingPosition: true,
    quoter: callbacks.quoter,
    swapper: callbacks.swapper,
  } as WithdrawWithLeverageProps<LoopRoute>)
}

async function assertComposableFeeRoute(
  route: LoopRoute | undefined,
  inputMint: string,
  outputMint: string,
  {
    wallet,
    validateRoute = validateProviderSwapInstructions,
    authorizeRoute = async (candidate) => candidate?.programPolicy?.approved === true,
    now = Date.now(),
  }: {
    wallet: string
    validateRoute?: RouteValidator
    authorizeRoute?: RouteVerifier
    now?: number
  },
) {
  if (
    !route ||
    route.inputMint !== inputMint ||
    route.outputMint !== outputMint ||
    route.fee?.bps !== FEE_BPS ||
    route.fee?.routeDeltaVerified !== true ||
    route.feeAccountMintVerified !== true ||
    (FEE_BPS &&
      (route.fee?.mint !== outputMint ||
        route.feeAccountMint !== outputMint ||
        typeof route.feeAccount !== 'string')) ||
    !Array.isArray(route.instructions) ||
    route.instructions.length === 0
  ) {
    throw new LoopPreviewError('Loop swap does not satisfy the shared router composition fee and route policy.')
  }
  if (typeof authorizeRoute !== 'function' || (await authorizeRoute(route)) !== true) {
    throw new LoopPreviewError('Loop swap route programs are not approved for this execution environment.')
  }
  if (!Number.isFinite(route.quoteAt) || now < route.quoteAt || now - route.quoteAt > LOOP_COMPOSE_WINDOW_MS) {
    throw new LoopPreviewError('Loop swap quote expired before atomic composition.')
  }
  if (typeof validateRoute !== 'function') throw new LoopPreviewError('Shared router route validation is unavailable.')
  try {
    await validateRoute(
      {
        wallet,
        inputMint,
        outputMint,
        amountBaseUnits: route.inputAmountBaseUnits,
        slippageBps: route.slippageBps,
      },
      route,
    )
  } catch (error: any) {
    throw new LoopPreviewError(
      `Loop swap failed the shared router validator: ${error?.message ?? 'unsupported route.'}`,
    )
  }
  return route.compositionValidated === true ? route : { ...route, compositionValidated: true }
}

function mergeApplicationParts({
  routes,
  instructionGroups,
  lookupTables = [],
  simulationAccounts = [],
}: {
  routes: LoopRoute[]
  instructionGroups: Instruction[][]
  lookupTables?: (string | { address?: unknown })[]
  simulationAccounts?: (string | undefined)[]
}) {
  const feeEvents: FeeEvent[] = routes
    .filter((route) => route.fee.bps > 0)
    .map((route) => ({
      account: route.feeAccount!,
      mint: route.fee.mint!,
      amountBaseUnits: String(route.fee.amountBaseUnits),
      bps: route.fee.bps,
    }))
  const routePrograms = routes.flatMap((route) => route.programIds ?? [])
  const routeLabels = [...new Set(routes.flatMap((route) => route.routeLabels ?? []))]
  const routeProgramIdsByLabel: Record<string, string[]> = {}
  const addressesByLookupTableAddress: Record<string, string[]> = {}
  for (const route of routes)
    for (const [label, programs] of Object.entries(route.routeProgramIdsByLabel ?? {})) {
      routeProgramIdsByLabel[label] = [...new Set([...(routeProgramIdsByLabel[label] ?? []), ...programs.map(String)])]
    }
  for (const route of routes)
    for (const [table, addresses] of Object.entries(route.addressesByLookupTableAddress ?? {})) {
      addressesByLookupTableAddress[table] = [
        ...new Set([...(addressesByLookupTableAddress[table] ?? []), ...addresses.map(String)]),
      ]
    }
  const instructionPrograms = instructionGroups.flat().map((instruction) => String(instruction.programAddress))
  const routeTables = routes.flatMap((route) => Object.keys(route.addressesByLookupTableAddress ?? {}))
  const sdkTables = lookupTables.map((table) => (typeof table === 'string' ? table : String(table?.address ?? '')))
  const instructions = instructionGroups.flat()
  if (instructions.length === 0 || instructions.length > 160)
    throw new LoopPreviewError('Atomic loop transaction has an invalid instruction count.')
  return {
    atomic: true,
    instructions,
    lookupTables: [...new Set([...routeTables, ...sdkTables].filter(Boolean))],
    feeEvents,
    programIds: [...new Set([...routePrograms, ...instructionPrograms].filter(Boolean))],
    routeLabels,
    routeProgramIdsByLabel,
    addressesByLookupTableAddress,
    simulationAccounts: [
      ...new Set([...feeEvents.map((fee) => fee.account), ...simulationAccounts].filter(Boolean)),
    ] as string[],
    expiresAt: Math.min(...routes.map((route) => route.quoteAt + LOOP_SIGNING_WINDOW_MS)),
  }
}

type OpenApplicationInputs = {
  wallet: string
  sdkInputs: OpenInputs & { multiplyObligationAddress?: string }
  mints: Mints
  callbacks: LoopCallbacks
  validateRoute?: RouteValidator
  builder?: OpenBuilder
  now?: number
}
export async function buildAtomicMultiplyOpenApplication(
  {
    wallet,
    sdkInputs,
    mints, // { collateral, debt }
    callbacks,
    validateRoute = validateProviderSwapInstructions,
    builder = getDepositWithLeverageIxs,
    now = Date.now(),
  }: OpenApplicationInputs = {} as OpenApplicationInputs,
) {
  if (typeof wallet !== 'string' || !wallet || !sdkInputs || !callbacks)
    throw new LoopPreviewError('Open application builder inputs are incomplete.')
  const leverageTransactions = await buildMultiplyOpenIxs(sdkInputs, callbacks, builder)
  if (!Array.isArray(leverageTransactions) || leverageTransactions.length !== 1) {
    throw new LoopPreviewError('Open requires one Kamino SDK transaction; split economic fallback is disabled.')
  }
  const leverage = leverageTransactions[0]
  const leverageInputBaseUnits = leverage?.swapInputs?.inputAmountLamports?.toString() ?? null
  const capturedRoutes = typeof callbacks.composedQuotes === 'function' ? callbacks.composedQuotes() : []
  const composedLeverageRoute = capturedRoutes
    .filter(
      (candidate) =>
        candidate.inputMint === mints.debt &&
        candidate.outputMint === mints.collateral &&
        (leverageInputBaseUnits == null || candidate.inputAmountBaseUnits === leverageInputBaseUnits),
    )
    .at(-1)
  if (typeof callbacks.composedQuotes === 'function' && !composedLeverageRoute) {
    throw new LoopPreviewError('The exact fee-aware leverage route composed by Kamino could not be identified.')
  }
  const route = await assertComposableFeeRoute(composedLeverageRoute ?? leverage?.quote, mints.debt, mints.collateral, {
    wallet,
    validateRoute,
    authorizeRoute: callbacks.authorizeComposedRoute,
    now: Math.max(now, Date.now()),
  })
  const instructions = composeAtomicOpenInstructions([], leverage.ixs ?? [])
  const application = mergeApplicationParts({
    routes: [route],
    instructionGroups: [instructions],
    lookupTables: leverage.lookupTables ?? [],
    simulationAccounts: [sdkInputs.multiplyObligationAddress],
  })
  return {
    ...application,
    quotePlan: {
      acquisitionQuote: null as LoopRoute | null,
      leverageQuote: route,
      leverageSwapInputBaseUnits: leverageInputBaseUnits,
      leverageSwapMinimumOutputBaseUnits: leverage.swapInputs?.minOutAmountLamports?.toString() ?? null,
      flashBorrowFee: leverage.flashLoanInfo?.flashLoanFee?.toString() ?? null,
      collateralToDeposit: leverage.initialInputs?.calcs?.collTokenToDeposit?.toString() ?? null,
      debtToBorrow: leverage.initialInputs?.calcs?.debtTokenToBorrow?.toString() ?? null,
    },
  }
}

type CloseApplicationInputs = {
  sdkInputs: CloseInputs & { positionObligationAddress?: string }
  mints: Mints
  callbacks: LoopCallbacks
  wallet?: string
  validateRoute?: RouteValidator
  builder?: CloseBuilder
  now?: number
}
export async function buildAtomicMultiplyFullCloseApplication(
  {
    sdkInputs,
    mints, // { collateral, debt }
    callbacks,
    wallet,
    validateRoute = validateProviderSwapInstructions,
    builder = getWithdrawWithLeverageIxs,
    now = Date.now(),
  }: CloseApplicationInputs = {} as CloseApplicationInputs,
) {
  if (!sdkInputs || !callbacks) throw new LoopPreviewError('Full-close application builder inputs are incomplete.')
  const leverageTransactions = await buildMultiplyFullCloseIxs(sdkInputs, callbacks, builder)
  if (!Array.isArray(leverageTransactions) || leverageTransactions.length !== 1) {
    throw new LoopPreviewError('Full close requires one Kamino SDK transaction; split economic fallback is disabled.')
  }
  const leverage = leverageTransactions[0]
  const leverageInputBaseUnits = leverage?.swapInputs?.inputAmountLamports?.toString() ?? null
  const capturedRoutes = typeof callbacks.composedQuotes === 'function' ? callbacks.composedQuotes() : []
  const composedCloseRoute = capturedRoutes
    .filter(
      (candidate) =>
        candidate.inputMint === mints.collateral &&
        candidate.outputMint === mints.debt &&
        (leverageInputBaseUnits == null || candidate.inputAmountBaseUnits === leverageInputBaseUnits),
    )
    .at(-1)
  if (typeof callbacks.composedQuotes === 'function' && !composedCloseRoute) {
    throw new LoopPreviewError('The exact fee-aware close route composed by Kamino could not be identified.')
  }
  const route = await assertComposableFeeRoute(composedCloseRoute ?? leverage?.quote, mints.collateral, mints.debt, {
    wallet: wallet ?? String(sdkInputs.owner?.address ?? sdkInputs.owner ?? ''),
    validateRoute,
    now: Math.max(now, Date.now()),
    authorizeRoute: callbacks.authorizeComposedRoute,
  })
  const application = mergeApplicationParts({
    routes: [route],
    instructionGroups: [leverage.ixs ?? []],
    lookupTables: leverage.lookupTables ?? [],
    simulationAccounts: [sdkInputs.positionObligationAddress],
  })
  return {
    ...application,
    quotePlan: {
      closeQuote: route,
      closeSwapInputBaseUnits: leverageInputBaseUnits,
      closeSwapMinimumOutputBaseUnits: leverage.swapInputs?.minOutAmountLamports?.toString() ?? null,
      flashBorrowFee: leverage.flashLoanInfo?.flashLoanFee?.toString() ?? null,
    },
  }
}

export function verifyAtomicLoopFeeDeltas(feeEvents: FeeEvent[], tokenDeltas: TokenDelta[]) {
  // No Nysa fee: no fee events, so there is no fee account delta to check.
  if (!FEE_BPS && Array.isArray(feeEvents) && !feeEvents.length && Array.isArray(tokenDeltas) && !tokenDeltas.length)
    return
  if (!Array.isArray(feeEvents) || !feeEvents.length || !Array.isArray(tokenDeltas)) {
    throw new LoopPreviewError('Atomic loop fee balance deltas are unavailable.')
  }
  const expected = new Map<string, bigint>()
  const eventCounts = new Map<string, number>()
  for (const fee of feeEvents) {
    if (
      typeof fee?.account !== 'string' ||
      typeof fee.mint !== 'string' ||
      !/^[1-9]\d*$/.test(String(fee.amountBaseUnits)) ||
      fee.bps !== FEE_BPS
    ) {
      throw new LoopPreviewError('Atomic loop contains an invalid router fee event.')
    }
    const key = `${fee.account}:${fee.mint}`
    expected.set(key, (expected.get(key) ?? 0n) + BigInt(fee.amountBaseUnits))
    eventCounts.set(key, (eventCounts.get(key) ?? 0) + 1)
  }
  const actual = new Map<string, bigint>()
  for (const delta of tokenDeltas) {
    if (
      typeof delta?.account !== 'string' ||
      typeof delta.mint !== 'string' ||
      !/^[1-9]\d*$/.test(String(delta.deltaBaseUnits))
    ) {
      throw new LoopPreviewError('Atomic loop fee account balance delta is invalid.')
    }
    const key = `${delta.account}:${delta.mint}`
    if (actual.has(key)) throw new LoopPreviewError('Atomic loop fee account balance delta is duplicated.')
    actual.set(key, BigInt(delta.deltaBaseUnits))
  }
  if (
    expected.size !== actual.size ||
    [...expected].some(([key, amount]) => {
      const collected = actual.get(key)
      const roundingAllowance = BigInt(eventCounts.get(key) ?? 0) * MAX_ROUTER_FEE_ROUNDING_BASE_UNITS
      return collected == null || collected > amount + roundingAllowance || amount > collected + roundingAllowance
    })
  ) {
    throw new LoopPreviewError('Atomic loop simulated fee account balance delta does not match the router fee.')
  }
  return [...expected].map(([key, amount]) => {
    const separator = key.lastIndexOf(':')
    return { account: key.slice(0, separator), mint: key.slice(separator + 1), deltaBaseUnits: String(actual.get(key)) }
  })
}

function loopContext(wallet: string, marketId: string) {
  const owner = address(wallet)
  const loop = loopByMarket(marketId)
  const marketConfig = loop && loopMarket(loop)
  if (!marketConfig) throw new LoopPreviewError('This loop market is not configured.')
  const { market, now: currentLedgerInstant } = getLive(marketConfig)
  const collateral = TOKENS[loop!.collateral]
  const liability = TOKENS[loop!.debt]
  const collateralReserve = reserveOf(market, collateral)
  const liabilityReserve = reserveOf(market, liability)
  return {
    owner,
    marketConfig,
    market,
    currentLedgerInstant,
    collateral,
    liability,
    collateralReserve,
    liabilityReserve,
  }
}

// Metadata-only setup through Kamino's own builder, never mixed with economic actions.
type SetupInputs = {
  kaminoMarket: KaminoMarket
  owner: TransactionSigner
  payer?: TransactionSigner
  referrer?: Option<Address>
  sdkBuilder?: (args: object) => Promise<{ ixs: Instruction[]; luts?: unknown[] }>
}
export async function buildLoopMetadataSetupBundle(
  { kaminoMarket, owner, payer = owner, referrer = none(), sdkBuilder }: SetupInputs = {} as SetupInputs,
): Promise<
  | { required: false; metadataAddress: string; ixs?: undefined }
  | { required: true; metadataAddress: string; ixs: Instruction[] }
> {
  if (!kaminoMarket || !owner?.address || typeof kaminoMarket.getUserMetadata !== 'function') {
    throw new LoopPreviewError('Kamino metadata setup dependencies are incomplete.')
  }
  const [metadataAddress, existing] = await kaminoMarket.getUserMetadata(owner.address)
  if (existing) return { required: false, metadataAddress: String(metadataAddress) }
  const buildSetup = sdkBuilder ?? ((args) => (KaminoAction as any).buildUserMetadataSetupIxs(args))
  const setupBundle = await buildSetup({
    kaminoMarket,
    owner,
    payer,
    referrer,
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
  })
  if (
    !Array.isArray(setupBundle?.ixs) ||
    setupBundle.ixs.length !== 1 ||
    String(setupBundle.ixs[0]?.programAddress) !== String(PROGRAM_ID)
  ) {
    throw new LoopPreviewError(
      'Kamino metadata setup did not produce the expected single SDK initialization instruction.',
    )
  }
  if ((setupBundle.luts ?? []).length)
    throw new LoopPreviewError('Kamino metadata setup unexpectedly requires lookup-table creation.')
  return { required: true, metadataAddress: String(metadataAddress), ixs: setupBundle.ixs }
}

type WalletMarket = { wallet: string; market: string }
export async function loopMetadataStatus({ wallet, market }: WalletMarket = {} as WalletMarket) {
  if (typeof wallet !== 'string' || !wallet)
    throw new LoopPreviewError('Wallet address is required for Kamino metadata status.')
  await refreshMarketForExecution()
  const fresh = loopContext(wallet, market)
  const [metadataAddress, metadata] = await fresh.market.getUserMetadata(fresh.owner)
  if (metadata && String(metadata.owner) !== wallet)
    throw new LoopPreviewError('Kamino UserMetadata owner does not match this wallet.')
  return { required: !metadata, metadataAddress: String(metadataAddress) }
}

export async function buildLoopMetadataSetupApplication({ wallet, market }: WalletMarket = {} as WalletMarket) {
  if (typeof wallet !== 'string' || !wallet)
    throw new LoopPreviewError('Wallet address is required for Kamino metadata setup.')
  await refreshMarketForExecution()
  const fresh = loopContext(wallet, market)
  const owner = createNoopSigner(fresh.owner)
  const [, existing] = await fresh.market.getUserMetadata(fresh.owner)
  if (existing && String(existing.owner) !== wallet)
    throw new LoopPreviewError('Kamino UserMetadata owner does not match this wallet.')
  const setup = await buildLoopMetadataSetupBundle({ kaminoMarket: fresh.market, owner, payer: owner })
  if (!setup.required) return { required: false, metadataAddress: setup.metadataAddress }
  return {
    required: true,
    atomic: true,
    kind: 'loop-setup',
    instructions: setup.ixs,
    lookupTables: [],
    programIds: [String(PROGRAM_ID)],
    simulationAccounts: [setup.metadataAddress],
    feeEvents: [],
    ownerTokenAccounts: [],
    expiresAt: Date.now() + 15_000,
    simulationContext: { kind: 'loop-setup' as const, wallet, metadataAddress: setup.metadataAddress },
  }
}

// Setup must create the exact owner-bound Kamino UserMetadata PDA before it is offered to the wallet.
export function verifyLoopMetadataSetupSimulation({
  built,
  simulation,
}: {
  built?: Pick<BuiltLoop, 'simulationContext'>
  simulation?: Pick<LoopSimulation, 'ok' | 'accountData'>
} = {}) {
  const context = built?.simulationContext
  if (!context || context.kind !== 'loop-setup' || simulation?.ok !== true) return false
  const data = simulation.accountData?.get(context.metadataAddress)
  if (!(data instanceof Uint8Array)) return false
  try {
    const metadata = UserMetadata.decode(Buffer.from(data))
    return String(metadata.owner) === context.wallet
  } catch {
    return false
  }
}

type BuildOpenInputs = {
  wallet: string
  amount: string
  leverage: string | number
  preview: OpenPreview
  now?: number
  flashBorrowType?: FlashBorrowType
  validateRoute?: RouteValidator
  refreshMarket?: () => Promise<unknown>
  contextReader?: typeof loopContext
  applicationBuilder?: typeof buildAtomicMultiplyOpenApplication
  readObligation?: typeof obligationByWallet
}
export async function buildLoopOpenApplication(
  {
    wallet,
    amount,
    leverage,
    preview,
    now = Date.now(),
    flashBorrowType = 'coll',
    validateRoute = validateProviderSwapInstructions,
    refreshMarket = refreshMarketForExecution,
    contextReader = loopContext,
    applicationBuilder = buildAtomicMultiplyOpenApplication,
    readObligation = obligationByWallet,
  }: BuildOpenInputs = {} as BuildOpenInputs,
) {
  const application = preview?.applicationContext
  if (
    !application ||
    application.wallet !== wallet ||
    application.fundingAmount !== amount ||
    Number(application.leverage) !== Number(leverage)
  ) {
    throw new LoopPreviewError('The exact server-side loop preview is unavailable; build a fresh preview.')
  }
  await refreshMarket()
  const fresh = contextReader(wallet, preview.marketId)
  const freshRisk = assertCurrentLoopMarketRisk(preview.sdk?.marketRisk, fresh)
  const [, userMetadata] = await fresh.market.getUserMetadata(fresh.owner)
  if (!userMetadata || String(userMetadata.owner) !== wallet) {
    throw new LoopPreviewError(
      'Initialize this wallet’s Kamino UserMetadata account before opening a Multiply position.',
    )
  }
  const multiplyType = getObligationType(
    fresh.market,
    ObligationTypeTag.Multiply,
    some(fresh.collateralReserve.address),
    some(fresh.liabilityReserve.address),
  )
  const existing = await readObligation(fresh.market, fresh.owner, multiplyType, fresh.currentLedgerInstant)
  if (existing) {
    const deposits = existing.refreshedStats?.userTotalDeposit
    const debt = existing.refreshedStats?.userTotalBorrow
    if (
      deposits == null ||
      debt == null ||
      positiveDecimal(deposits, 'existing Multiply deposits', true).gt(0) ||
      positiveDecimal(debt, 'existing Multiply debt', true).gt(0)
    ) {
      throw new LoopPreviewError('A Multiply position already exists for this pair; opening cannot top it up.')
    }
  }
  const multiplyObligationAddress = await multiplyType.toPda(address(fresh.marketConfig.kaminoMarket), fresh.owner)
  // The loop is funded in the collateral itself: only the borrowed debt is swapped into more collateral.
  const fundingBaseUnits = parseBaseUnits(String(amount), fresh.collateral.decimals).toString()
  if (fundingBaseUnits !== application.fundingBaseUnits) {
    throw new LoopPreviewError('Funding amount changed after preview; build a fresh preview before opening.')
  }
  const funding = new Decimal(fundingBaseUnits).div(new Decimal(10).pow(fresh.collateral.decimals))
  const collateralPrice = positiveDecimal(freshRisk.collateralPriceUsd, 'collateral oracle price')
  const liabilityPrice = positiveDecimal(freshRisk.liabilityPriceUsd, 'debt oracle price')
  const sdkInputs = {
    owner: createNoopSigner(fresh.owner),
    kaminoMarket: fresh.market,
    debtReserveAddress: fresh.liabilityReserve.address,
    collReserveAddress: fresh.collateralReserve.address,
    depositAmount: funding,
    priceDebtToColl: liabilityPrice.div(collateralPrice),
    slippagePct: sdkSlippagePctFromBps(50),
    obligation: existing,
    referrer: none<Address>(),
    currentLedgerInstant: fresh.currentLedgerInstant,
    targetLeverage: new Decimal(String(leverage)),
    flashBorrowType,
    selectedTokenMint: address(fresh.collateral.mint),
    obligationTypeTagOverride: ObligationTypeTag.Multiply,
    scopeRefreshIx: [],
    budgetAndPriorityFeeIxs: [],
    quoteBufferBps: new Decimal(0),
    useV2Ixs: true,
    logger: () => {},
    multiplyObligationAddress: String(multiplyObligationAddress),
  }
  application.callbacks?.beginComposition?.()
  let built: Awaited<ReturnType<typeof applicationBuilder>>
  try {
    built = await applicationBuilder({
      wallet,
      sdkInputs,
      mints: { collateral: fresh.collateral.mint, debt: fresh.liability.mint },
      callbacks: application.callbacks,
      validateRoute,
      now,
    })
  } finally {
    application.callbacks?.sealQuotes?.()
  }
  if (
    built.quotePlan.acquisitionQuote != null ||
    !loopRoutesMatchWithinRounding(application.leverageQuote, built.quotePlan.leverageQuote) ||
    !withinOneBaseUnit(built.quotePlan.leverageSwapInputBaseUnits, preview.sdk?.leverageSwapInputBaseUnits) ||
    built.quotePlan.leverageSwapMinimumOutputBaseUnits !== preview.sdk?.leverageSwapMinimumOutputBaseUnits ||
    built.quotePlan.flashBorrowFee !== preview.sdk?.flashBorrowFee ||
    built.quotePlan.collateralToDeposit !== preview.sdk?.collateralToDeposit ||
    !withinOneBaseUnit(
      sdkAmountBaseUnitsWithProtocolRounding(
        built.quotePlan.debtToBorrow,
        fresh.liabilityReserve.stats.decimals,
        'ceil',
      ),
      sdkAmountBaseUnitsWithProtocolRounding(preview.sdk?.debtToBorrow, fresh.liabilityReserve.stats.decimals, 'ceil'),
    )
  ) {
    throw new LoopPreviewError(
      `Loop economics changed after preview; build a fresh preview before opening. ${JSON.stringify({
        expectedInput: application.leverageQuote?.inputAmountBaseUnits,
        builtInput: built.quotePlan.leverageQuote?.inputAmountBaseUnits,
        expectedDebt: preview.sdk?.debtToBorrow,
        builtDebt: built.quotePlan.debtToBorrow,
      })}`,
    )
  }
  const [walletUsdc, walletUsdy] = await Promise.all([
    ataOf(fresh.owner, address(fresh.liability.mint), fresh.liabilityReserve.getLiquidityTokenProgram()),
    ataOf(fresh.owner, address(fresh.collateral.mint), fresh.collateralReserve.getLiquidityTokenProgram()),
  ])
  const collateralExchangeRate = fresh.collateralReserve.getEstimatedCollateralExchangeRate(
    fresh.currentLedgerInstant,
    fresh.market.state.referralFeeBps,
  )
  const authorizedCollateral = sdkDepositPositionBaseUnitsWithExchangeRate(
    built.quotePlan.collateralToDeposit,
    fresh.collateralReserve.stats.decimals,
    collateralExchangeRate,
  )
  const authorizedDebtBaseUnits = sdkBorrowDebtBaseUnitsWithProtocolFee(
    built.quotePlan.debtToBorrow,
    fresh.liabilityReserve.stats.decimals,
    fresh.market,
    fresh.liabilityReserve,
    false,
  )
  const maxProjectedLtvPct = projectedLtvLimitPct(
    freshRisk.maxBorrowLtvPct,
    freshRisk.liquidationLtvPct,
    Number(preview.limits?.projectedLtvPct),
  )
  return {
    ...built,
    ownerTokenAccounts: [
      { account: String(walletUsdc), mint: fresh.liability.mint },
      { account: String(walletUsdy), mint: fresh.collateral.mint },
    ],
    simulationAccounts: [...built.simulationAccounts, String(multiplyObligationAddress)],
    simulationContext: {
      kind: 'loop-open' as const,
      wallet,
      collateralMint: fresh.collateral.mint,
      debtMint: fresh.liability.mint,
      market: fresh.market,
      marketAddress: fresh.marketConfig.kaminoMarket,
      currentLedgerInstant: fresh.currentLedgerInstant,
      positionObligationAddress: String(multiplyObligationAddress),
      collateralReserveAddress: String(fresh.collateralReserve.address),
      liabilityReserveAddress: String(fresh.liabilityReserve.address),
      collateralMintFactor: String(fresh.collateralReserve.getMintFactor()),
      liabilityMintFactor: String(fresh.liabilityReserve.getMintFactor()),
      fundingBaseUnits: application.fundingBaseUnits,
      collateralExchangeRate: String(collateralExchangeRate),
      authorizedPosition: {
        collateralAmount: decimalText(
          new PreciseDecimal(authorizedCollateral.positionRawAmount).div(
            positiveDecimal(fresh.collateralReserve.getMintFactor(), 'collateral mint factor'),
          ),
        ),
        collateralBaseUnits: authorizedCollateral.positionBaseUnits,
        collateralCTokenBaseUnits: authorizedCollateral.cTokenBaseUnits,
        liquidityBaseUnits: authorizedCollateral.liquidityBaseUnits,
        debtAmount: decimalText(
          new PreciseDecimal(authorizedDebtBaseUnits).div(
            positiveDecimal(fresh.liabilityReserve.getMintFactor(), 'liability mint factor'),
          ),
        ),
        debtBaseUnits: authorizedDebtBaseUnits,
        collateralPriceUsd: freshRisk.collateralPriceUsd,
        debtPriceUsd: freshRisk.liabilityPriceUsd,
        maxProjectedLtvPct,
        maxLeverage: Math.min(Number(preview.limits?.maxLeverage), DEFAULT_LOOP_LIMITS.maxLeverage),
      },
    },
  }
}

// Which token Kamino lends for a moment to close a loop. Lending the collateral takes about the debt's worth of it out of
// the reserve, and the position's own collateral leaves that same reserve before the loan is returned: a loop holding
// about half of a collateral-only reserve can't close that way (Kamino 6008). Lending the debt needs only the debt free.
export function closeFlashBorrowType({
  deposited,
  borrowed,
  priceCollToDebt,
  collateralAvailable,
  debtAvailable,
  collateralName,
  debtName,
}: {
  deposited: Decimal
  borrowed: Decimal
  priceCollToDebt: Decimal
  collateralAvailable: Decimal.Value
  debtAvailable: Decimal.Value
  collateralName: string
  debtName: string
}): FlashBorrowType {
  const amount = (value: Decimal.Value) => Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 })
  const only = (available: Decimal.Value, name: string) =>
    `this market has only ${amount(available)} ${name} available right now. Try again later.`
  // The last loop in a market holds all of its collateral: a rounding difference must not refuse it.
  if (deposited.gt(new Decimal(collateralAvailable).mul('1.0001')))
    throw new LoopPreviewError(
      `Closing this loop returns ${amount(deposited)} ${collateralName}, and ${only(collateralAvailable, collateralName)}`,
    )
  const room = new Decimal(collateralAvailable).minus(deposited)
  const loan = borrowed.div(priceCollToDebt)
  // 0.5% slippage plus up to 1% of price impact on top of the oracle price.
  if (room.gte(loan.mul('1.015'))) return 'coll'
  // The SDK adds a few seconds of interest to the debt it borrows.
  if (borrowed.mul('1.0001').lte(debtAvailable)) return 'debt'
  if (room.gte(loan)) return 'coll' // may still fit: the simulation decides
  throw new LoopPreviewError(
    `To close this loop Kamino lends ${amount(borrowed)} ${debtName} for a moment, and ${only(debtAvailable, debtName)}`,
  )
}

type BuildCloseInputs = {
  wallet: string
  position: LoopPosition
  flashBorrowType?: FlashBorrowType
  validateRoute?: RouteValidator
  localForkSimulation?: boolean
  localForkRpcUrl?: string
  localRouteProgramVerifier?: RouteVerifier
  refreshMarket?: () => Promise<unknown>
  contextReader?: typeof loopContext
  callbacks?: LoopCallbacks
  applicationBuilder?: typeof buildAtomicMultiplyFullCloseApplication
  readObligation?: typeof obligationByWallet
}
// Only for the exact wallet-owned Nysa Multiply PDA.
export async function buildLoopCloseApplication(
  {
    wallet,
    position,
    flashBorrowType: requestedFlashBorrowType,
    validateRoute = validateProviderSwapInstructions,
    localForkSimulation = false,
    localForkRpcUrl,
    localRouteProgramVerifier,
    refreshMarket = refreshMarketForExecution,
    contextReader = loopContext,
    callbacks: suppliedCallbacks,
    applicationBuilder = buildAtomicMultiplyFullCloseApplication,
    readObligation = obligationByWallet,
  }: BuildCloseInputs = {} as BuildCloseInputs,
) {
  if (
    !position ||
    position.wallet !== wallet ||
    !loopByMarket(position.market?.id) ||
    position.obligation?.type !== 'multiply'
  )
    throw new LoopPreviewError('The selected Multiply position is not owned by this wallet.')
  await refreshMarket()
  const fresh = contextReader(wallet, position.market.id!)
  const multiplyType = getObligationType(
    fresh.market,
    ObligationTypeTag.Multiply,
    some(fresh.collateralReserve.address),
    some(fresh.liabilityReserve.address),
  )
  const obligationAddress = await multiplyType.toPda(address(fresh.marketConfig.kaminoMarket), fresh.owner)
  if (String(obligationAddress) !== position.obligation.address)
    throw new LoopPreviewError('Multiply obligation identity changed; refresh the selected position.')
  const obligation = await readObligation(fresh.market, fresh.owner, multiplyType, fresh.currentLedgerInstant)
  if (
    !obligation ||
    String(obligation.obligationAddress) !== position.obligation.address ||
    String(obligation.state.owner) !== wallet
  ) {
    throw new LoopPreviewError('The selected Multiply obligation is no longer owned by this wallet.')
  }
  assertSupportedLoopObligationReserves(obligation, fresh.collateralReserve.address, fresh.liabilityReserve.address)
  const depositedRaw = obligation.getDepositByReserve(fresh.collateralReserve.address)?.amount ?? 0
  const borrowedRaw = obligation.getBorrowByReserve(fresh.liabilityReserve.address)?.amount ?? 0
  const deposited = new Decimal(String(depositedRaw)).div(String(fresh.collateralReserve.getMintFactor()))
  const borrowed = new Decimal(String(borrowedRaw)).div(String(fresh.liabilityReserve.getMintFactor()))
  if (!deposited.gt(0)) throw new LoopPreviewError('The selected Multiply obligation has no collateral to close.')
  const collateralPrice = positiveDecimal(fresh.collateralReserve.getOracleMarketPrice(), 'collateral oracle price')
  const liabilityPrice = positiveDecimal(fresh.liabilityReserve.getOracleMarketPrice(), 'debt oracle price')
  const priceCollToDebt = collateralPrice.div(liabilityPrice)
  const available = (reserve: KaminoReserve) =>
    new Decimal(String(reserve.getLiquidityAvailableAmount())).div(String(reserve.getMintFactor()))
  const flashBorrowType =
    requestedFlashBorrowType ??
    closeFlashBorrowType({
      deposited,
      borrowed,
      priceCollToDebt,
      collateralAvailable: available(fresh.collateralReserve),
      debtAvailable: available(fresh.liabilityReserve),
      collateralName: fresh.collateral.name,
      debtName: fresh.liability.name,
    })
  const callbacks =
    suppliedCallbacks ??
    createKaminoSwapCallbacks({
      wallet,
      validateRoute,
      localForkSimulation,
      localForkRpcUrl,
      localRouteProgramVerifier,
    })
  const sdkInputs = {
    owner: createNoopSigner(fresh.owner),
    kaminoMarket: fresh.market,
    debtReserveAddress: fresh.liabilityReserve.address,
    collReserveAddress: fresh.collateralReserve.address,
    obligation,
    deposited,
    borrowed,
    withdrawAmount: deposited,
    priceCollToDebt,
    slippagePct: sdkSlippagePctFromBps(50),
    isClosingPosition: true,
    selectedTokenMint: address(fresh.collateral.mint), // only the collateral that repays the debt is swapped; the rest returns to the wallet as collateral
    budgetAndPriorityFeeIxs: [],
    scopeRefreshIx: [],
    quoteBufferBps: new Decimal(0),
    currentLedgerInstant: fresh.currentLedgerInstant,
    userSolBalanceLamports: 0,
    useV2Ixs: true,
    flashBorrowType,
    positionObligationAddress: String(obligationAddress),
  }
  callbacks.setPricingQuote?.(null)
  callbacks.beginComposition?.()
  let built: Awaited<ReturnType<typeof applicationBuilder>>
  try {
    built = await applicationBuilder({
      sdkInputs,
      mints: { collateral: fresh.collateral.mint, debt: fresh.liability.mint },
      callbacks,
      wallet,
      validateRoute,
    })
  } finally {
    callbacks.sealQuotes?.()
  }
  const [walletUsdc, walletUsdy] = await Promise.all([
    ataOf(fresh.owner, address(fresh.liability.mint), fresh.liabilityReserve.getLiquidityTokenProgram()),
    ataOf(fresh.owner, address(fresh.collateral.mint), fresh.collateralReserve.getLiquidityTokenProgram()),
  ])
  return {
    ...built,
    ownerTokenAccounts: [
      { account: String(walletUsdc), mint: fresh.liability.mint },
      { account: String(walletUsdy), mint: fresh.collateral.mint },
    ],
    simulationAccounts: [...built.simulationAccounts, String(obligationAddress)],
    simulationContext: {
      kind: 'loop-close' as const,
      wallet,
      collateralMint: fresh.collateral.mint,
      debtMint: fresh.liability.mint,
      market: fresh.market,
      marketAddress: fresh.marketConfig.kaminoMarket,
      currentLedgerInstant: fresh.currentLedgerInstant,
      positionObligationAddress: String(obligationAddress),
      collateralReserveAddress: String(fresh.collateralReserve.address),
      liabilityReserveAddress: String(fresh.liabilityReserve.address),
      collateralMintFactor: String(fresh.collateralReserve.getMintFactor()),
      liabilityMintFactor: String(fresh.liabilityReserve.getMintFactor()),
    },
  }
}

type SimulateInputs = {
  built: BuiltLoop
  compiled: { tx: string }
  simulate?: typeof simulateAtomicTransaction
}
export async function simulateLoopApplication(
  { built, compiled, simulate = simulateAtomicTransaction }: SimulateInputs = {} as SimulateInputs,
) {
  if (!built?.simulationContext) throw new LoopPreviewError('Loop simulation context is unavailable.')
  const tokenAccounts = [
    ...new Map(
      [...built.feeEvents, ...built.ownerTokenAccounts].map((item) => [
        `${item.account}:${item.mint}`,
        { account: item.account, mint: item.mint },
      ]),
    ).values(),
  ]
  const simulated: LoopSimulation = await simulate({ compiled, accounts: built.simulationAccounts, tokenAccounts })
  const context = built.simulationContext
  if (context.kind === 'loop-setup') return simulated
  const accountData = simulated.accountData.get(context.positionObligationAddress)
  const accountOwner = simulated.accountOwners?.get(context.positionObligationAddress)
  if (
    context.kind === 'loop-close' &&
    accountData instanceof Uint8Array &&
    accountData.length === 0 &&
    accountOwner === DEFAULT_RESERVE_ADDRESS
  ) {
    // Kamino may close the Multiply PDA on a full close: its system-owned empty post-state is the protocol's zero
    // position (the pre-build path already verified PDA ownership).
    simulated.remainingDebtBaseUnits = '0'
    simulated.positionOwner = context.wallet
    simulated.positionCollateralBaseUnits = '0'
    simulated.positionCollateralCTokenBaseUnits = '0'
    simulated.positionDebtBaseUnits = '0'
    simulated.obligationBalances = { deposits: [], borrows: [] }
    simulated.positionCollateralAmount = '0'
    simulated.positionDebtAmount = '0'
    simulated.positionClosed = true
    return simulated
  }
  if (!(accountData instanceof Uint8Array))
    throw new LoopPreviewError('Simulation did not return the selected Multiply obligation account.')
  let obligation: KaminoObligation | null
  try {
    obligation = KaminoObligation.fromAccountData(
      new Map([[address(context.marketAddress), context.market]]),
      address(context.positionObligationAddress),
      Buffer.from(accountData),
      context.currentLedgerInstant,
    )
  } catch {
    throw new LoopPreviewError(
      `Simulated Multiply obligation could not be decoded (kind=${context.kind}, owner=${accountOwner ?? 'missing'}, dataLength=${accountData.length}).`,
    )
  }
  if (!obligation || String(obligation.state.owner) !== context.wallet)
    throw new LoopPreviewError('Simulated Multiply obligation owner did not verify.')
  const collateral = obligation.getDepositByReserve(address(context.collateralReserveAddress))?.amount ?? 0
  const debt = obligation.getBorrowByReserve(address(context.liabilityReserveAddress))?.amount ?? 0
  const collateralBaseUnits = obligationRawAmountBaseUnits(collateral)
  const collateralCTokenBaseUnits = obligationDepositCTokenBaseUnits(
    obligation,
    address(context.collateralReserveAddress),
  )
  const debtBaseUnits = obligationRawAmountBaseUnits(debt)
  simulated.remainingDebtBaseUnits = debtBaseUnits
  simulated.positionOwner = String(obligation.state.owner)
  simulated.positionCollateralBaseUnits = collateralBaseUnits
  simulated.positionCollateralCTokenBaseUnits = collateralCTokenBaseUnits
  simulated.positionDebtBaseUnits = debtBaseUnits
  simulated.obligationBalances = obligationSimulationBalances(obligation)
  simulated.positionCollateralAmount = decimalText(
    new PreciseDecimal(String(collateral)).div(positiveDecimal(context.collateralMintFactor, 'collateral mint factor')),
  )
  simulated.positionDebtAmount = decimalText(new Decimal(debtBaseUnits).div(context.liabilityMintFactor))
  return simulated
}

// The debt accrues interest between the preview and the simulation (it read 1 base unit more seconds later): it may differ by
// 0.01% plus 2 base units. Collateral stays exact; LTV and leverage are still checked on the simulated debt.
export function debtWithinAccrual(simulated: string | bigint, authorized: string | bigint) {
  const delta = BigInt(simulated) - BigInt(authorized)
  return (delta < 0n ? -delta : delta) <= 2n + BigInt(authorized) / 10_000n
}

export function verifyLoopApplicationSimulation({
  kind,
  built,
  simulation,
}: {
  kind?: string
  built?: Pick<BuiltLoop, 'feeEvents' | 'ownerTokenAccounts' | 'simulationContext'>
  simulation?: LoopSimulation
} = {}) {
  const context = built?.simulationContext as PositionContext | undefined
  if (!context || context.kind !== kind || simulation?.ok !== true || simulation.positionOwner !== context.wallet)
    return false
  const feeAccounts = new Set(built!.feeEvents.map((fee) => `${fee.account}:${fee.mint}`))
  const feeDeltas = simulation.tokenDeltas.filter((delta) => feeAccounts.has(`${delta.account}:${delta.mint}`))
  try {
    verifyAtomicLoopFeeDeltas(built!.feeEvents, feeDeltas)
  } catch {
    return false
  }
  if (kind === 'loop-open') {
    // Funded in the collateral: the wallet's collateral account pays it, the debt account is never charged.
    const fundingAccount = built!.ownerTokenAccounts.find((item) => item.mint === context.collateralMint)
    const debtAccount = built!.ownerTokenAccounts.find((item) => item.mint === context.debtMint)
    // An unchanged account has no delta entry: read it as 0.
    const deltaOf = (account: TokenAccount | undefined, mint: string) =>
      simulation.tokenDeltas.find((item) => item.account === account?.account && item.mint === mint)?.deltaBaseUnits ??
      '0'
    const fundingDelta = deltaOf(fundingAccount, context.collateralMint)
    const debtDelta = deltaOf(debtAccount, context.debtMint)
    const authorized = context.authorizedPosition
    if (
      !authorized ||
      !fundingAccount ||
      !debtAccount ||
      !/^-?\d+$/.test(String(fundingDelta)) ||
      !/^-?\d+$/.test(String(debtDelta))
    )
      return false
    try {
      const fundingBaseUnits = BigInt(context.fundingBaseUnits!)
      const fundingChange = BigInt(fundingDelta)
      // The wallet pays at most the approved funding (a swap surplus may come back); no debt token is ever taken.
      if (fundingBaseUnits <= 0n || -fundingChange > fundingBaseUnits || BigInt(debtDelta) < 0n) return false
    } catch {
      return false
    }
    try {
      if (
        !/^\d+$/.test(String(simulation.positionCollateralBaseUnits)) ||
        !/^\d+$/.test(String(simulation.positionCollateralCTokenBaseUnits)) ||
        !/^\d+$/.test(String(simulation.positionDebtBaseUnits)) ||
        !/^\d+$/.test(String(authorized.collateralBaseUnits)) ||
        !/^\d+$/.test(String(authorized.collateralCTokenBaseUnits)) ||
        !/^\d+$/.test(String(authorized.debtBaseUnits)) ||
        simulation.positionCollateralBaseUnits !== authorized.collateralBaseUnits ||
        simulation.positionCollateralCTokenBaseUnits !== authorized.collateralCTokenBaseUnits ||
        !debtWithinAccrual(simulation.positionDebtBaseUnits!, authorized.debtBaseUnits)
      )
        return false
      const collateralAmount = positiveDecimal(simulation.positionCollateralAmount, 'simulated collateral amount')
      const debtAmount = positiveDecimal(
        new PreciseDecimal(simulation.positionDebtBaseUnits!).div(
          positiveDecimal(context.liabilityMintFactor, 'liability mint factor'),
        ),
        'simulated debt amount',
      )
      const expectedCollateral = positiveDecimal(authorized.collateralAmount, 'approved collateral amount')
      const expectedDebt = positiveDecimal(
        new PreciseDecimal(authorized.debtBaseUnits).div(
          positiveDecimal(context.liabilityMintFactor, 'liability mint factor'),
        ),
        'approved debt amount',
      )
      const collateralPrice = positiveDecimal(authorized.collateralPriceUsd, 'approved collateral price')
      const debtPrice = positiveDecimal(authorized.debtPriceUsd, 'approved debt price')
      const collateralUsd = collateralAmount.mul(collateralPrice)
      const debtUsd = debtAmount.mul(debtPrice)
      const ltvPct = debtUsd.div(collateralUsd).mul(100)
      const leverage = collateralUsd.div(collateralUsd.minus(debtUsd))
      return (
        collateralAmount.eq(expectedCollateral) &&
        debtAmount.minus(expectedDebt).abs().lte(expectedDebt.mul('0.0001').plus('0.000002')) &&
        debtUsd.lt(collateralUsd) &&
        ltvPct.lte(positiveDecimal(authorized.maxProjectedLtvPct, 'approved projected LTV')) &&
        leverage.lte(positiveDecimal(authorized.maxLeverage, 'approved leverage'))
      )
    } catch {
      return false
    }
  }
  if (kind === 'loop-close') {
    const ownerDeltas = simulation.tokenDeltas.filter((item) =>
      built!.ownerTokenAccounts.some((account) => account.account === item.account && account.mint === item.mint),
    )
    const balances = simulation.obligationBalances
    const exactZero = (value: unknown) =>
      typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && !/[1-9]/.test(value)
    const allCollateralZero =
      Array.isArray(balances?.deposits) &&
      balances.deposits.every(
        (item) =>
          typeof item?.reserve === 'string' && exactZero(item.cTokenBaseUnits) && exactZero(item.amountBaseUnits),
      )
    const allDebtZero =
      Array.isArray(balances?.borrows) &&
      balances.borrows.every(
        (item) => typeof item?.reserve === 'string' && exactZero(item.amountScaled) && exactZero(item.amountBaseUnits),
      )
    return (
      simulation.remainingDebtBaseUnits === '0' &&
      new Decimal(String(simulation.positionCollateralAmount ?? '-1')).isZero() &&
      allCollateralZero &&
      allDebtZero &&
      ownerDeltas.every((item) => /^-?\d+$/.test(item.deltaBaseUnits) && BigInt(item.deltaBaseUnits) >= 0n) &&
      ownerDeltas.some((item) => item.mint === context.collateralMint && BigInt(item.deltaBaseUnits) > 0n)
    )
  }
  return false
}

// Quote only: never returns instructions, never simulates an economic transaction, never offers a signer path.
// Jupiter reports a 100% impact when it has no USD price for a token (oTFY). Then the cap reads the swap's loss against
// Kamino's oracle prices instead: how far the quoted output's value falls below the input's.
export function leverageImpactPct(
  quote: Pick<LoopRoute, 'priceImpactPct' | 'inputAmountBaseUnits' | 'outputAmountBaseUnits'> | null | undefined,
  input: Pick<Token, 'decimals'>,
  output: Pick<Token, 'decimals'>,
  marketRisk: { liabilityPriceUsd: string | number; collateralPriceUsd: string | number },
) {
  if (!quote) return Infinity
  if (quote.priceImpactPct < 100) return quote.priceImpactPct
  const paid = (Number(quote.inputAmountBaseUnits) / 10 ** input.decimals) * Number(marketRisk.liabilityPriceUsd)
  const got = (Number(quote.outputAmountBaseUnits) / 10 ** output.decimals) * Number(marketRisk.collateralPriceUsd)
  return paid > 0 && got > 0 ? Math.max(0, (1 - got / paid) * 100) : Infinity
}

// What Kamino will still lend from a reserve right now, in token units: its free liquidity, its borrow cap and its
// "no borrowing above X% utilization" limit (0 = none). A loop asking for more fails its simulation (6008 / 6098), so
// the preview says so before the click.
export function borrowCapacity({
  available,
  borrowed,
  totalSupply,
  borrowLimit,
  utilizationLimitPct,
}: Record<'available' | 'borrowed' | 'totalSupply' | 'borrowLimit' | 'utilizationLimitPct', number>) {
  let capacity = available
  if (borrowLimit > 0) capacity = Math.min(capacity, borrowLimit - borrowed)
  if (utilizationLimitPct > 0) capacity = Math.min(capacity, (totalSupply * utilizationLimitPct) / 100 - borrowed)
  return Math.max(0, capacity)
}

// The leverage whose debt fits `capacity`, for the same funding: debt grows with (L - 1). Floored to 0.1x.
export function leverageWithin(capacity: number, needed: number, leverage: number) {
  if (!(needed > 0) || !(leverage > 1)) return null
  return Math.floor((1 + ((leverage - 1) * capacity) / needed) * 10) / 10
}

type ReadOnlyPreviewInputs = {
  marketId: string
  wallet?: string | null
  fundingAmount: string
  leverage: number
  snapshot?: Pick<Snapshot, 'reserves'> | null
  strategy?: LoopStrategy | null
  now?: number
  signal?: AbortSignal
  onApplicationContext?: (context: ApplicationContext) => void | Promise<void>
  localForkSimulation?: boolean
  localForkRpcUrl?: string
  localRouteProgramVerifier?: RouteVerifier
}
export async function buildReadOnlyLoopPreview(
  {
    marketId,
    wallet,
    fundingAmount,
    leverage,
    snapshot,
    strategy,
    now = Date.now(),
    signal,
    onApplicationContext,
    localForkSimulation = false,
    localForkRpcUrl,
    localRouteProgramVerifier,
  }: ReadOnlyPreviewInputs = {} as ReadOnlyPreviewInputs,
): Promise<LoopPreview> {
  const loop = loopByMarket(marketId)
  if (!loop) throw new LoopPreviewError('Unknown loop strategy.')
  const collateral = TOKENS[loop.collateral]
  const liability = TOKENS[loop.debt]
  const fundingBaseUnits = parseBaseUnits(String(fundingAmount), collateral.decimals).toString() // funded in the collateral
  const feeAccount = configuredFeeAccountForMint(collateral.mint)
  const strategyView = strategy ?? { enabled: false, unavailableReasons: [], carry: { estimatedCarryPct: null } }
  const reserves = snapshot?.reserves?.[marketId] ?? {}
  const snapshotPrice = (token: Token) =>
    Number(reserves[token.token_id]?.price) > 0 ? Number(reserves[token.token_id].price) : token.price
  const limits = {
    fundingPriceUsd: snapshotPrice(collateral),
    collateralPriceUsd: snapshotPrice(collateral),
    maxBorrowLtvPct: reserves[collateral.token_id]?.maxLtv,
    liquidationLtvPct: reserves[collateral.token_id]?.liqLtv,
  }
  if (!feeAccount)
    return {
      ...buildLoopPreview({ fundingAmount, leverage, strategy: strategyView, ...limits }),
      quoteStatus: 'fee-account-unavailable',
      quoteError: `The ${collateral.name} fee account is not configured.`,
    }
  if (!rpc)
    return {
      ...buildLoopPreview({ fundingAmount, leverage, strategy: strategyView, ...limits }),
      quoteStatus: 'rpc-unavailable',
      quoteError: 'Backend RPC is not configured.',
    }

  const live = getLive({ id: marketId })
  const market = live.market
  const collReserve = reserveOf(market, collateral)
  const debtReserve = reserveOf(market, liability)
  const marketRisk = loopSdkMarketRisk(collReserve, debtReserve)
  const marketBlockTime = Number(live.now?.blockTime)
  const taker = wallet || '11111111111111111111111111111111'
  const validatePreviewRoute: RouteValidator = async (request, built) => {
    if (!localForkSimulation) return validateProviderSwapInstructions(request, built)
    if (typeof localRouteProgramVerifier !== 'function' || !(await localRouteProgramVerifier(built))) {
      throw new LoopPreviewError(
        'The local route does not use only the approved DEX and executable programs cloned into Surfpool.',
      )
    }
    return validateProviderSwapInstructions(request, { ...built, programPolicy: { approved: true, unreviewed: [] } })
  }
  const funding = new Decimal(fundingBaseUnits).div(new Decimal(10).pow(collateral.decimals))
  const callbacks = createKaminoSwapCallbacks({
    wallet: taker,
    slippageBps: 49,
    signal,
    localForkSimulation,
    localForkRpcUrl,
    localRouteProgramVerifier,
    validateRoute: validatePreviewRoute,
  })
  const sdkQuote = await quoteMultiplyOpenAtFinalAmount(
    {
      owner: createNoopSigner(address(taker)),
      kaminoMarket: market,
      debtReserveAddress: debtReserve.address,
      collReserveAddress: collReserve.address,
      depositAmount: funding,
      priceDebtToColl: new Decimal(marketRisk.liabilityPriceUsd).div(marketRisk.collateralPriceUsd),
      slippagePct: sdkSlippagePctFromBps(50),
      obligation: null,
      referrer: none(),
      currentLedgerInstant: live.now,
      targetLeverage: new Decimal(String(leverage)),
      selectedTokenMint: address(collateral.mint),
      obligationTypeTagOverride: ObligationTypeTag.Multiply,
      scopeRefreshIx: [],
      budgetAndPriorityFeeIxs: [],
      quoteBufferBps: new Decimal(0),
      useV2Ixs: true,
      logger: () => {},
    },
    callbacks,
  )
  const sdkPreview = sdkQuote.sdkPreview
  const leverageQuote = sdkQuote.leverageQuote
  callbacks.sealQuotes()
  const oracleAges = [marketRisk.collateralOracleTimestamp, marketRisk.liabilityOracleTimestamp].map(
    (timestamp) => marketBlockTime - timestamp,
  )
  const heartbeats = [marketRisk.collateralOracleHeartbeatSeconds, marketRisk.liabilityOracleHeartbeatSeconds]
  const quoteTimes = [leverageQuote?.quoteAt]
  const riskInputs = {
    slippageBps: 50,
    priceImpactPct: leverageImpactPct(leverageQuote, liability, collateral, marketRisk),
    quoteAgeSeconds: Math.max(...quoteTimes.map((at) => (at == null ? Infinity : (now - at) / 1000))),
    oracleAgeSeconds: Math.max(...oracleAges),
    oracleHeartbeatSeconds: Math.min(...heartbeats),
  }
  const feePricesUsd = {
    [collateral.mint]: Number(marketRisk.collateralPriceUsd),
    [liability.mint]: Number(marketRisk.liabilityPriceUsd),
  }
  const freshLimits = {
    maxBorrowLtvPct: marketRisk.maxBorrowLtvPct,
    liquidationLtvPct: marketRisk.liquidationLtvPct,
  }
  const result: LoopPreview = {
    ...buildLoopPreview({
      fundingAmount,
      leverage,
      strategy: strategyView,
      fundingPriceUsd: marketRisk.collateralPriceUsd,
      collateralPriceUsd: marketRisk.collateralPriceUsd,
      ...freshLimits,
      riskInputs,
      leverageQuote,
      feePricesUsd,
      sdkPosition: {
        collateralMint: collateral.mint,
        collateralDecimals: collReserve.stats.decimals,
        collateralAmount: sdkPreview.initialInputs.calcs.collTokenToDeposit,
        collateralPriceUsd: marketRisk.collateralPriceUsd,
        liabilityMint: liability.mint,
        liabilityDecimals: debtReserve.stats.decimals,
        debtBorrowAmount: sdkPreview.initialInputs.calcs.debtTokenToBorrow,
        borrowFeeRatio: debtReserve.getBorrowFee(),
        liabilityPriceUsd: marketRisk.liabilityPriceUsd,
        flashBorrowAmount: (sdkPreview.initialInputs.calcs as DepositLeverageCalcsResult).flashBorrowInCollToken,
        flashFeeRatio: sdkPreview.flashLoanInfo.flashLoanFee,
      },
    }),
    quoteStatus: 'quoted',
    quoteAt: Math.min(...quoteTimes),
    sdk: {
      marketRisk,
      flashBorrowFee: sdkPreview.flashLoanInfo.flashLoanFee.toString(),
      collateralToDeposit: sdkPreview.initialInputs.calcs.collTokenToDeposit.toString(),
      debtToBorrow: sdkPreview.initialInputs.calcs.debtTokenToBorrow.toString(),
      leverageSwapInputBaseUnits: sdkPreview.swapInputs.inputAmountLamports.toString(),
      leverageSwapMinimumOutputBaseUnits: sdkPreview.swapInputs.minOutAmountLamports?.toString() ?? null,
    },
  }
  const n = (value: unknown) => (typeof value === 'number' ? value : Number(String(value)))
  const tokens = (value: unknown) => n(value) / n(debtReserve.getMintFactor())
  const capacity = borrowCapacity({
    available: tokens(debtReserve.getLiquidityAvailableAmount()),
    borrowed: tokens(debtReserve.getBorrowedAmount()),
    totalSupply: tokens(debtReserve.getTotalSupply()),
    borrowLimit: tokens(debtReserve.stats.reserveBorrowLimit),
    utilizationLimitPct: n(debtReserve.state.config.utilizationLimitBlockBorrowingAbovePct),
  })
  const needed = n(sdkPreview.initialInputs.calcs.debtTokenToBorrow) * (1 + n(debtReserve.getBorrowFee()))
  result.borrowCapacity = capacity
  // Multiply flash-borrows the collateral itself (flashBorrowType 'coll'), so the collateral reserve must hold that much
  // right now too: a collateral-only reserve holds just its depositors' tokens (Kamino 6008 otherwise, at the build).
  const flashAvailable = n(collReserve.getLiquidityAvailableAmount()) / n(collReserve.getMintFactor())
  const flashNeeded = n((sdkPreview.initialInputs.calcs as DepositLeverageCalcsResult).flashBorrowInCollToken)
  const blocked = (code: string, have: number, need: number, name: string, intro: string) => {
    // Swap costs grow a little faster than leverage: suggest against 98% of what is there, so the suggestion fits.
    const fits = leverageWithin(have * 0.98, need, Number(leverage))
    result.available = false
    result.unavailableReasons = [
      ...(result.unavailableReasons ?? []),
      {
        code,
        message: `${intro} ${have.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${name} in this market right now${fits! >= 1.1 ? `: try ${fits}× or less, or a smaller amount.` : '. Try again later.'}`,
      },
    ]
  }
  if (needed > capacity)
    blocked('borrow-capacity-exceeded', capacity, needed, liability.name, 'Kamino can lend at most')
  else if (flashNeeded > flashAvailable)
    blocked(
      'flash-liquidity-exceeded',
      flashAvailable,
      flashNeeded,
      collateral.name,
      'To build this loop Kamino lends the collateral for a moment, and it has only',
    )
  if (typeof onApplicationContext === 'function' && wallet) {
    await onApplicationContext({
      wallet,
      marketId,
      fundingAmount: String(fundingAmount),
      fundingBaseUnits,
      leverage: Number(leverage),
      leverageQuote,
      callbacks,
    })
  }
  return result
}
