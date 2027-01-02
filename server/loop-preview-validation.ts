import Decimal from 'decimal.js'
import { loopByMarket } from '../shared/config.ts'
import type { ReserveMetrics } from './market.ts'

export const LOOP_PREVIEW_MAX_AGE_MS = 150_000 // a preview lives 90s, and its snapshot may be older than the preview

export type Carry = {
  estimatedCarryPct?: string | number | null
  assumptions?: Record<string, unknown> | null
  requiresAcknowledgement?: boolean
  asOf?: string | null
}
type RiskReserve = Pick<ReserveMetrics, 'price' | 'maxLtv' | 'liqLtv' | 'oracleTs' | 'maxAge'>
type MarketRisk = Record<keyof NonNullable<ReturnType<typeof loopMarketRiskFromSnapshot>>, string | number>

const decimal = (value: unknown) => {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null
  try {
    const parsed = new Decimal(String(value))
    return parsed.isFinite() ? parsed : null
  } catch {
    return null
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  )
}

function carryTimestamp(value: unknown) {
  if (typeof value !== 'string' || !value) return NaN
  return Date.parse(value)
}

// Rates move with every snapshot (the USDC borrow APR follows utilization), so the carry survives a refresh while its
// sources stay the same, it moves by at most 0.25 percentage points, its acknowledgement need is unchanged and both
// reads stay fresh.
const RATE_FIELDS = ['collateralSupplyAprPct', 'collateralNativeApyPct', 'liabilityBorrowAprPct']
const sources = (assumptions: Record<string, unknown> | null) =>
  assumptions && Object.fromEntries(Object.entries(assumptions).filter(([key]) => !RATE_FIELDS.includes(key)))
export function loopCarryStillCurrent(
  previewCarry: Carry | null | undefined,
  currentCarry: Carry | null | undefined,
  now = Date.now(),
) {
  if (!previewCarry || !currentCarry || !Number.isFinite(now)) return false
  const previewPct = decimal(previewCarry.estimatedCarryPct)
  const currentPct = decimal(currentCarry.estimatedCarryPct)
  if (
    JSON.stringify(canonical(sources(previewCarry.assumptions ?? null))) !==
      JSON.stringify(canonical(sources(currentCarry.assumptions ?? null))) ||
    !previewPct ||
    !currentPct ||
    previewPct.minus(currentPct).abs().gt(0.25) ||
    (previewCarry.requiresAcknowledgement === true) !== (currentCarry.requiresAcknowledgement === true)
  )
    return false
  const previewAt = carryTimestamp(previewCarry.asOf)
  const currentAt = carryTimestamp(currentCarry.asOf)
  return (
    Number.isFinite(previewAt) &&
    Number.isFinite(currentAt) &&
    previewAt > 0 &&
    currentAt >= previewAt &&
    previewAt <= now &&
    currentAt <= now &&
    now - previewAt <= LOOP_PREVIEW_MAX_AGE_MS &&
    now - currentAt <= LOOP_PREVIEW_MAX_AGE_MS
  )
}

export function loopMarketRiskFromSnapshot(
  snapshot: { reserves: Record<string, Record<string, RiskReserve>> } | null | undefined,
  marketId: string,
) {
  const loop = loopByMarket(marketId)
  const collateral = snapshot?.reserves?.[marketId]?.[loop?.collateral!]
  const liability = snapshot?.reserves?.[marketId]?.[loop?.debt!]
  if (!collateral || !liability) return null
  return {
    collateralPriceUsd: collateral.price,
    liabilityPriceUsd: liability.price,
    maxBorrowLtvPct: collateral.maxLtv,
    liquidationLtvPct: collateral.liqLtv,
    collateralOracleTimestamp: collateral.oracleTs,
    liabilityOracleTimestamp: liability.oracleTs,
    collateralOracleHeartbeatSeconds: collateral.maxAge,
    liabilityOracleHeartbeatSeconds: liability.maxAge,
  }
}

function validOracle(timestamp: unknown, heartbeat: unknown, nowSeconds: number) {
  const ts = decimal(timestamp)
  const age = decimal(heartbeat)
  return (
    !!ts &&
    !!age &&
    age.gt(0) &&
    Number.isFinite(nowSeconds) &&
    ts.lte(nowSeconds) &&
    new Decimal(nowSeconds).minus(ts).lte(age)
  )
}

// Both live reserve oracles must be inside their heartbeats.
export function loopMarketRiskStillCurrent(
  previewRisk: MarketRisk | null | undefined,
  currentRisk: MarketRisk | null | undefined,
  nowSeconds: number,
) {
  if (!previewRisk || !currentRisk || !Number.isFinite(nowSeconds)) return false
  const identityFields: (keyof MarketRisk)[] = [
    'collateralPriceUsd',
    'liabilityPriceUsd',
    'maxBorrowLtvPct',
    'liquidationLtvPct',
    'collateralOracleHeartbeatSeconds',
    'liabilityOracleHeartbeatSeconds',
  ]
  for (const field of identityFields) {
    const previewValue = decimal(previewRisk[field])
    const currentValue = decimal(currentRisk[field])
    if (!previewValue || !currentValue) return false
    if (field.endsWith('PriceUsd')) {
      // Oracles update every ~30s, so a preview rarely meets an identical price at build. Up to 0.1% is accepted: the
      // build rechecks LTV, slippage and the swap's minimum output against current prices anyway.
      if (previewValue.minus(currentValue).abs().gt(previewValue.abs().mul(0.001))) return false
    } else if (!previewValue.eq(currentValue)) return false
  }
  if (!decimal(currentRisk.collateralPriceUsd)?.gt(0) || !decimal(currentRisk.liabilityPriceUsd)?.gt(0)) return false
  if (
    !decimal(currentRisk.maxBorrowLtvPct)?.gt(0) ||
    !decimal(currentRisk.liquidationLtvPct)?.gt(0) ||
    !decimal(currentRisk.maxBorrowLtvPct)?.lte(100) ||
    !decimal(currentRisk.liquidationLtvPct)?.lte(100)
  )
    return false
  return (
    validOracle(currentRisk.collateralOracleTimestamp, currentRisk.collateralOracleHeartbeatSeconds, nowSeconds) &&
    validOracle(currentRisk.liabilityOracleTimestamp, currentRisk.liabilityOracleHeartbeatSeconds, nowSeconds)
  )
}
