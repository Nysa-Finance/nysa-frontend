// @ts-nocheck
import { init, track } from '@plausible-analytics/tracker'
import { refusedByUser } from './report.ts'

let enabled = false
let skipPageview = false
const early = [] // events sent before startAnalytics() (e.g. while reading a wallet app's answer on load)

// Cookie-less, self-hosted (Plausible). Production builds only.
// Never send wallet addresses, signatures or amounts: outbound links (Solscan URLs contain both) are reduced to their host.
export function startAnalytics() {
  if (!import.meta.env.PROD) return
  init({
    domain: 'app.nysa.finance',
    endpoint: 'https://analytics.nysa.finance/api/event',
    outboundLinks: true,
    transformRequest: (req) => {
      if (req.n === 'pageview' && skipPageview) {
        skipPageview = false
        return null
      }
      if (req.p?.url) req.p.url = new URL(req.p.url).host
      return req
    },
  })
  enabled = true
  for (const [name, props] of early.splice(0)) track(name, { props })
}

// Coming back from a wallet app (iOS deeplink) reloads the page: that's not a new visit.
export const skipNextPageview = () => {
  skipPageview = true
}

export function event(name, props) {
  if (enabled) track(name, { props })
  else if (import.meta.env?.PROD) early.push([name, props])
}

// Why a transaction failed, in one word. Never the message itself: it can hold amounts. The first match wins, so the
// user's own limits come before the words many messages share ("quote", "expired").
const CAUSES = [
  ['sol', /needs a little SOL/i],
  ['balance', /doesn't hold enough|no shares in this vault|you only hold/i],
  ['paused', /has paused this market|isn't accepting new loans/i],
  ['market-cap', /(?:borrow|deposit) cap|at Kamino's borrowing limit/i],
  [
    'loan-limit',
    /your borrow limit|LTV limit|closer to liquidation|loan liquidatable|needs (?:all of )?this collateral/i,
  ],
  ['liquidity', /enough liquidity|has only|can lend at most|no swap route|move the pool price|more slippage than/i],
  ['amount', /too small|invalid (?:\w+ )?amount|outside the (?:preview|loop) range|loops (?:are capped|go up)/i],
  ['setup', /UserMetadata|account setup|metadata setup/i],
  [
    'wallet',
    /wallet (?:changed|session|did|didn't|could not|returned|cannot|has no)|not been authorized|Connect a Solana/i,
  ],
  [
    'network',
    /busy|congested|not reachable|not confirmed within|reached the network|too many requests|failed to fetch/i,
  ],
  ['price', /slippage|moved|price|quote|preview|oracle|stale|expired/i],
]
export const failureCause = (error) =>
  CAUSES.find(([, words]) => words.test(String(error?.message ?? error)))?.[0] ?? 'other'

// An action still pending has not failed.
const STILL_PENDING = ['PENDING_TRANSACTION', 'ACTION_RESERVATION_LOCK_UNAVAILABLE']
export function trackFailure(action, error) {
  if (STILL_PENDING.includes(error?.code)) return
  if (refusedByUser(error)) event('Transaction failed', { action, reason: 'rejected' })
  else event('Transaction failed', { action, reason: 'error', cause: failureCause(error) })
}
