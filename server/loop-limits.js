// Beta funding cap and price yields of the loops, one implementation shared by server/routes/loop.js and
// server/nopal-loop.js. Messages and rules are the ones the route had before this module existed.
import { TOKENS, loopMarket } from '../shared/config.js'
import { priceApy } from '../shared/finance.js'
import { HISTORY, read } from './storage.js'

// LOOP_MAX_FUNDING: the dollar value of collateral one loop may be funded with. Unset, empty or not above zero means
// no cap. Callers choose when to read it: routes/loop.js reads process.env once at load (as before); nopal-loop.js reads
// the env it is given on each preview. process.env does not change while the server runs, so both give the same value.
export function loopMaxFunding(env = process.env) {
  const value = Number(env.LOOP_MAX_FUNDING)
  return value > 0 ? value : null
}

export const loopCapError = (maxFunding) => `Loops are capped at $${maxFunding} during the beta.`

// Loops are funded in their collateral, so the cap is its dollar value at the oracle price: the snapshot's price, or
// the token's configured price when the snapshot has none (a positive snapshot price only).
export function loopCollateralPrice(marketId, collateral, snapshot) {
  const price = Number(snapshot?.reserves?.[marketId]?.[collateral]?.price)
  return price > 0 ? price : TOKENS[collateral].price
}

// True when `amount` of collateral at `price` (dollars per token) is above the cap. No cap means never over.
export function overLoopCap({ amount, price, maxFunding }) {
  if (maxFunding == null) return false
  return Number(amount) * price > maxFunding
}

// A priceYield collateral (USDY, nOPAL) earns through its price, so its loop's carry adds the annualized rise of the oracle
// price. <TOKEN>_APY (e.g. NOPAL_APY, the issuer's published rate) is the fallback until a week of prices exists.
export function envApy(loop, env = process.env) {
  const value = env[`${TOKENS[loop.collateral].name.toUpperCase()}_APY`]
  return value && Number.isFinite(Number(value)) ? { apy: Number(value), source: 'env' } : null
}

// The price yield of one priceYield loop from a parsed market history: measured ({ apy, source: 'price' }) when a week of
// prices exists, else envApy, else null. A null is left out of the carry by routes/loop.js; nopal-loop.js refuses on it.
export function priceYieldOf(loop, history, env = process.env) {
  const points = history?.tokens?.[loopMarket(loop).reserves[loop.collateral]]?.points ?? []
  const measured = priceApy(points)
  return measured != null ? { apy: measured, source: 'price' } : envApy(loop, env)
}

// Price yields of every priceYield loop in `loops`, keyed by market id. Throws when the history cannot be read or parsed.
export async function readPriceYields(loops, { env = process.env, readFile = read } = {}) {
  const history = JSON.parse((await readFile(HISTORY)) ?? '{}')
  return new Map(loops.filter((loop) => loop.priceYield).map((loop) => [loop.market, priceYieldOf(loop, history, env)]))
}
