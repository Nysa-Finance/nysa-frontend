// @ts-nocheck
// The Sentry page: what Sentry (github.com/Nysa-Finance/sentry) last read, joined with what the vault holds now.
// Sentry rewrites status.json after every cycle (temp file + rename); this server only reads it:
// {
//   "checkedAt": { "market": <unix sec>, "price": <unix sec>, "counterparty": <unix sec>, "squads": <unix sec> },
//   "markets": { "<market>": { "reservePaused", "borrowPaused", "liquidationsPaused", "paused" } },
//   "squads":  { "<market>": { "pausePending", "noMultisig" } },
//   "tokens":  { "<mint>": { "symbol", "locked", "minting" } },
//   "feeds":   { "<mint>": { "symbol", "breaker", "deviates", "expected", "current" } }
// }
// Checks are booleans, true = alert. Null, missing or stale is "off" (grey): never read as passed.
// "none" = there is nothing to check (no multisig on that market): shown, but out of every summary.
import { readFile } from 'node:fs/promises'
import { TOKENS } from '../shared/config.ts'

const FILE = process.env.SENTRY_STATUS_FILE || '/sentry/status.json'
const MAX_AGE_SEC = 60 // its loops run every 4 to 8 seconds

const check = (value) => (value === true ? 'alert' : value === false ? 'ok' : 'off')
// One alert is an alert; healthy only if every check was read and passed.
const worst = (all) => {
  const statuses = all.filter((s) => s !== 'none')
  return statuses.includes('alert') ? 'alert' : statuses.includes('off') || !statuses.length ? 'off' : 'ok'
}
const row = (id, checks) => ({ ...id, checks, status: worst(Object.values(checks)) })
const table = (rows) => ({ rows, status: worst(rows.map((r) => r.status)) })
const num = (value) => (Number.isFinite(value) && value > 0 ? value : null)

export function sentryView(raw, allocations, nowSec) {
  const age = (loop) => {
    const at = raw?.checkedAt?.[loop]
    return Number.isFinite(at) ? Math.max(0, nowSec - at) : Infinity
  }
  const fresh = (loop, entries) => (age(loop) <= MAX_AGE_SEC ? (entries ?? {}) : {})
  const markets = fresh('market', raw?.markets)
  const squads = fresh('squads', raw?.squads)
  const tokens = fresh('counterparty', raw?.tokens)
  const feeds = fresh('price', raw?.feeds)

  // The rows come from the vault, so a market Sentry doesn't watch yet shows grey instead of missing.
  const held = allocations.flatMap((a) => a.collateral.map((id) => ({ mint: TOKENS[id].mint, name: TOKENS[id].name })))
  const rowsOf = (entries) => {
    const extra = Object.entries(entries).map(([mint, e]) => ({ mint, name: e.symbol ?? mint.slice(0, 4) }))
    return [...new Map([...held, ...extra].map((t) => [t.mint, t])).values()]
  }

  const views = {
    markets: table(
      allocations.map((a) => {
        const m = markets[a.market] ?? {}
        const both = [check(m.borrowPaused), check(m.liquidationsPaused)]
        const s = squads[a.market] ?? {}
        const pause = worst([check(m.paused), s.noMultisig === true ? 'none' : check(s.pausePending)])
        return row(
          { market: a.market, name: a.marketName ?? `Market ${a.market.slice(0, 4)}…`, collateral: a.collateral },
          {
            reserve: check(m.reservePaused),
            // no borrows and no liquidations; passed as soon as one of the two is open
            readOnly: both.includes('ok') ? 'ok' : both.includes('off') ? 'off' : 'alert',
            borrow: both[0],
            liquidations: both[1],
            // proposed or executed; an executed pause is an alert with or without a multisig
            multisig: pause === 'ok' && s.noMultisig === true ? 'none' : pause,
          },
        )
      }),
    ),
    tokens: table(
      rowsOf(tokens).map((t) =>
        row(t, { locks: check(tokens[t.mint]?.locked), minting: check(tokens[t.mint]?.minting) }),
      ),
    ),
    feeds: table(
      rowsOf(feeds).map((t) => {
        const f = feeds[t.mint] ?? {}
        return {
          ...row(t, { breaker: check(f.breaker), expected: check(f.deviates) }),
          expected: num(f.expected),
          current: num(f.current),
        }
      }),
    ),
  }
  const oldest = Math.max(...['market', 'price', 'counterparty', 'squads'].map(age))
  return {
    ...views,
    live: oldest <= MAX_AGE_SEC, // every loop is reporting
    ageSec: Number.isFinite(oldest) ? Math.round(oldest) : null,
    status: worst(Object.values(views).map((v) => v.status)),
  }
}

let warned = false
export async function readSentry(allocations) {
  let raw = null
  try {
    raw = JSON.parse(await readFile(FILE, 'utf8'))
    warned = false
  } catch (e) {
    if (!warned) console.warn('[sentry] status unavailable:', e.code ?? e.message)
    warned = true
  }
  return sentryView(raw, allocations, Date.now() / 1000)
}
