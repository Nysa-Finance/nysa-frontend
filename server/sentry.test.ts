import assert from 'node:assert/strict'
import { sentryView } from './sentry.ts'
import { TOKENS } from '../shared/config.ts'

const NOW = 1_800_000_000
const USDY = TOKENS['svm-usdy'].mint
const NOPAL = TOKENS['svm-nopal'].mint
const vault = [
  { market: 'M1', marketName: 'USDY', collateral: ['svm-usdy'] },
  { market: 'M2', marketName: 'Plume', collateral: ['svm-nopal'] },
]
const open = { reservePaused: false, borrowPaused: false, liquidationsPaused: false, paused: false }
const healthy = () => ({
  checkedAt: { market: NOW - 3, price: NOW - 8, counterparty: NOW - 5, squads: NOW - 4 },
  markets: { M1: { ...open }, M2: { ...open } },
  squads: { M1: { pausePending: false }, M2: { pausePending: false } },
  tokens: { [USDY]: { locked: false, minting: false }, [NOPAL]: { locked: false, minting: false } },
  feeds: {
    [USDY]: { breaker: false, deviates: false, expected: 1.138, current: 1.138 },
    [NOPAL]: { breaker: false, deviates: false, expected: 1.129, current: 1.129 },
  },
})
const view = (edit: (raw: any) => unknown = () => {}, now = NOW) => {
  const raw = healthy()
  edit(raw)
  return sentryView(raw, vault, now)
}
const statuses = (v) => [v.markets, v.tokens, v.feeds].flatMap((t) => t.rows.flatMap((r) => Object.values(r.checks)))

const ok = view()
assert.equal(ok.live, true)
assert.equal(ok.ageSec, 8)
assert.equal(ok.status, 'ok')
assert.ok(statuses(ok).every((s) => s === 'ok'))

// Nothing that could not be read is ever green: no file, garbage, or a Sentry that stopped.
for (const v of [
  sentryView(null, vault, NOW),
  sentryView({}, vault, NOW),
  sentryView('nonsense' as any, vault, NOW),
  view(() => {}, NOW + 3600),
]) {
  assert.equal(v.live, false)
  assert.equal(v.status, 'off')
  assert.equal(v.markets.rows.length, 2)
  assert.ok(statuses(v).every((s) => s === 'off'))
}
assert.equal(view((r) => (r.tokens[USDY].minting = null)).tokens.rows[0].checks.minting, 'off')
assert.equal(view((r) => (r.markets.M1.borrowPaused = 0)).markets.rows[0].checks.borrow, 'off')

assert.equal(sentryView(healthy(), [], NOW).markets.status, 'off') // nothing to check is not a pass

// One stopped loop greys its own checks and takes the live badge away; the others stay.
const noPrices = view((r) => (r.checkedAt.price = NOW - 600))
assert.equal(noPrices.live, false)
assert.equal(noPrices.feeds.status, 'off')
assert.equal(noPrices.feeds.rows[0].current, null)
assert.equal(noPrices.markets.status, 'ok')

// A market the vault holds and Sentry doesn't watch is grey, not missing.
const unwatched = view((r) => delete r.markets.M2 && delete r.squads.M2)
assert.equal(unwatched.markets.rows[1].status, 'off')

// One unread check keeps its row and table from reading healthy.
const partial = view((r) => (r.tokens[USDY].minting = null)).tokens
assert.deepEqual([partial.rows[0].status, partial.rows[1].status, partial.status], ['off', 'ok', 'off'])

// An alert reaches the row, the table and the page.
const paused = view((r) => (r.markets.M2.borrowPaused = true))
assert.deepEqual([paused.markets.rows[1].status, paused.markets.status, paused.status], ['alert', 'alert', 'alert'])
assert.equal(paused.markets.rows[0].status, 'ok')
assert.equal(paused.markets.rows[1].checks.readOnly, 'ok')

const readOnly = view((r) => Object.assign(r.markets.M1, { borrowPaused: true, liquidationsPaused: true }))
assert.equal(readOnly.markets.rows[0].checks.readOnly, 'alert')

// Multisig pause: proposed or executed, and unknown when the proposals could not be read.
const multisig = (edit) => view(edit).markets.rows[0].checks.multisig
assert.equal(
  multisig((r) => (r.squads.M1.pausePending = true)),
  'alert',
)
assert.equal(
  multisig((r) => (r.markets.M1.paused = true)),
  'alert',
)
assert.equal(
  multisig((r) => delete r.squads.M1),
  'off',
)

// No multisig: nothing to watch, so it doesn't hold back "healthy"; a pause already executed still alerts.
const wallet = (edit: (raw: any) => unknown = () => {}) =>
  view((r) => {
    r.squads.M2 = { pausePending: null, noMultisig: true }
    edit(r)
  })
assert.equal(wallet().markets.rows[1].checks.multisig, 'none')
assert.deepEqual([wallet().markets.rows[1].status, wallet().status], ['ok', 'ok'])
assert.equal(wallet((r) => (r.markets.M2.paused = true)).markets.rows[1].checks.multisig, 'alert')
assert.equal(wallet((r) => (r.markets.M2.paused = null)).markets.rows[1].checks.multisig, 'off')
assert.equal(wallet((r) => (r.checkedAt.squads = NOW - 600)).markets.rows[1].checks.multisig, 'off')
