// @ts-nocheck
import { loopByMarket } from '../shared/config.ts'
import { healthFactor } from '../shared/finance.ts'

// Multiply positions stay separate from the vanilla and vault totals: no token-key collisions.
// `rates` by market id, then token id (a token borrowed in two markets has two rates).
export function loopPortfolioTotals(positions = [], prices = {}, rates = {}) {
  const seen = new Set()
  let suppliedUsd = 0
  let borrowedUsd = 0
  let netAprUsd = 0
  let healthFactor = null
  let hasActiveDebt = false
  let hasUnknownHealth = false
  for (const position of positions ?? []) {
    if (!position || typeof position.id !== 'string' || !position.id || seen.has(position.id)) continue
    seen.add(position.id)
    const collateralAmount = Number(position.collateral?.amount)
    const collateralPrice = Number(prices[position.collateral?.tokenId])
    const liabilityAmount = Number(position.liability?.amount)
    const liabilityPrice = Number(prices[position.liability?.tokenId])
    if (Number.isFinite(liabilityAmount) && liabilityAmount > 0) hasActiveDebt = true
    if (
      Number.isFinite(collateralAmount) &&
      collateralAmount >= 0 &&
      Number.isFinite(collateralPrice) &&
      collateralPrice >= 0
    ) {
      const value = collateralAmount * collateralPrice
      suppliedUsd += value
      const supplyApr = Number(rates[position.market?.id]?.[position.collateral?.tokenId]?.supplyAPR)
      if (Number.isFinite(supplyApr)) netAprUsd += value * supplyApr
    }
    if (
      Number.isFinite(liabilityAmount) &&
      liabilityAmount >= 0 &&
      Number.isFinite(liabilityPrice) &&
      liabilityPrice >= 0
    ) {
      const value = liabilityAmount * liabilityPrice
      borrowedUsd += value
      const borrowApr = Number(rates[position.market?.id]?.[position.liability?.tokenId]?.borrowAPR)
      if (Number.isFinite(borrowApr)) netAprUsd -= value * borrowApr
    }
    const factor = Number(position.healthFactor)
    if (Number.isFinite(factor) && factor > 0)
      healthFactor = healthFactor == null ? factor : Math.min(healthFactor, factor)
    else if (Number.isFinite(liabilityAmount) && liabilityAmount > 0) hasUnknownHealth = true
  }
  return {
    suppliedUsd,
    borrowedUsd,
    netAprUsd,
    healthFactor: hasUnknownHealth ? null : healthFactor,
    healthFactorKnown: !hasActiveDebt || !hasUnknownHealth,
  }
}

// One open loop as the Loop page and Portfolio both show it. `hold` (what the collateral earns) and `borrow` are yearly
// percentages, null when unknown; `fall` is how far the collateral's price can drop, in %, before liquidation.
export function loopPositionView(position, { collateralPrice, debtPrice, hold, borrow, liqLtv }) {
  const coll = Number(position.collateral.amount)
  const collUsd = coll * collateralPrice
  const debtUsd = Number(position.liability.amount) * debtPrice
  const net = collUsd - debtUsd
  const hf = healthFactor(collUsd, liqLtv, debtUsd)
  const netApy = net > 0 && hold != null && borrow != null ? (hold * collUsd - borrow * debtUsd) / net : null
  return {
    coll,
    collUsd,
    debtUsd,
    net,
    leverage: net > 0 ? collUsd / net : null,
    netApy,
    monthlyUsd: netApy == null ? null : (net * netApy) / 1200,
    borrow,
    collateralPrice,
    liqPrice: debtUsd > 0 ? collateralPrice / hf : null,
    fall: (1 - 1 / hf) * 100,
    hf,
    ltv: collUsd > 0 ? (debtUsd / collUsd) * 100 : 0,
    liqLtv,
  }
}

// A token that earns through its price (USDY) shows 0 as Kamino's supply rate: its own yield is added here.
export function reservesWithYield(reserves = {}, yields = {}) {
  const withYield = ([id, reserve]) => [id, { ...reserve, supplyAPR: reserve.supplyAPR + (yields[id] ?? 0) }]
  return Object.fromEntries(
    Object.entries(reserves).map(([market, tokens]) => [
      market,
      Object.fromEntries(Object.entries(tokens).map(withYield)),
    ]),
  )
}

// On your own money (deposits minus debt), like the loops' Net APY and Kamino's; null when none is left.
export const netApyOnEquity = (earnedUsd, suppliedUsd, borrowedUsd) =>
  suppliedUsd > borrowedUsd ? earnedUsd / (suppliedUsd - borrowedUsd) : null

// Unknown health stays distinct from an infinite factor, which means no debt at all.
export function portfolioHealthFactor(loanHealthFactors = [], loopTotals = {}) {
  if (loopTotals.healthFactorKnown === false) return null
  const factors = loanHealthFactors.filter(Number.isFinite)
  if (Number.isFinite(loopTotals.healthFactor)) factors.push(loopTotals.healthFactor)
  return factors.length ? Math.min(...factors) : Infinity
}

export function selectedLoopCloseReadiness(readiness, position, wallet, loopPositionReadStatus) {
  if (!readiness) return null
  const identityVerified =
    typeof wallet === 'string' &&
    position?.wallet === wallet &&
    !!loopByMarket(position?.market?.id) &&
    position?.obligation?.type === 'multiply' &&
    typeof position?.obligation?.address === 'string' &&
    position.obligation.address.length > 0 &&
    typeof position.id === 'string' &&
    /^multiply:[a-f0-9]{64}$/.test(position.id) &&
    loopPositionReadStatus?.[position.market.id] === 'verified'
  const exactRawAmount = (value) => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)
  const balances = position?.obligation?.balances
  const balancesVerified =
    Array.isArray(balances?.deposits) &&
    balances.deposits.every(
      (item) =>
        typeof item?.reserve === 'string' &&
        exactRawAmount(item.cTokenBaseUnits) &&
        exactRawAmount(item.amountBaseUnits),
    ) &&
    Array.isArray(balances?.borrows) &&
    balances.borrows.every(
      (item) =>
        typeof item?.reserve === 'string' && exactRawAmount(item.amountScaled) && exactRawAmount(item.amountBaseUnits),
    )
  const unsupportedReserves = position?.obligation?.unsupportedReserves
  const noUnsupportedReserves = Array.isArray(unsupportedReserves) && unsupportedReserves.length === 0
  const verified = identityVerified && balancesVerified && noUnsupportedReserves
  const unavailableReasons = (readiness.unavailableReasons ?? []).filter(
    (item) => !(identityVerified && item?.code === 'loop-position-identity-required'),
  )
  if (!identityVerified && !unavailableReasons.some((item) => item?.code === 'loop-position-owner-unverified')) {
    unavailableReasons.push({
      code: 'loop-position-owner-unverified',
      message: 'Select a Multiply position verified for this wallet.',
    })
  }
  if (identityVerified && !balancesVerified)
    unavailableReasons.push({
      code: 'loop-position-balances-unverified',
      message: 'The complete Multiply reserve balances could not be verified.',
    })
  if (identityVerified && balancesVerified && !noUnsupportedReserves)
    unavailableReasons.push({
      code: 'loop-position-extra-reserves',
      message: 'This Multiply position has active reserves outside its loop pair.',
    })
  return { ...readiness, unavailableReasons, executionEnabled: verified && unavailableReasons.length === 0 }
}

// A full close is complete only when the identified obligation is absent or has no debt or collateral.
export function loopPositionFullyClosed(positions, positionId, loopPositionReadStatus, market) {
  if (typeof positionId !== 'string' || !positionId) return false
  if (loopPositionReadStatus?.[market] !== 'verified') return false
  const position = (positions ?? []).find((item) => item?.id === positionId)
  if (!position) return true
  const isExactRawZero = (value) => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && !/[1-9]/.test(value)
  const balances = position.obligation?.balances
  return (
    isExactRawZero(position.liability?.amountBaseUnits) &&
    isExactRawZero(position.collateral?.amountBaseUnits) &&
    Array.isArray(balances?.deposits) &&
    balances.deposits.every(
      (item) =>
        typeof item?.reserve === 'string' &&
        isExactRawZero(item.cTokenBaseUnits) &&
        isExactRawZero(item.amountBaseUnits),
    ) &&
    Array.isArray(balances?.borrows) &&
    balances.borrows.every(
      (item) =>
        typeof item?.reserve === 'string' && isExactRawZero(item.amountScaled) && isExactRawZero(item.amountBaseUnits),
    )
  )
}
