import assert from 'node:assert/strict'
import { createTxErrorLog, type Context } from './tx-errors.ts'
import { relaySignedTransaction } from './send-safety.ts'
import { resolveTransactionStatus, UserError } from './tx.ts'

const KLEND = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD'
const WALLET = 'So11111111111111111111111111111111111111112'
const OTHER = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const failed = (program, code) => `Program ${program} failed: custom program error: 0x${code.toString(16)}`
const chainFailure = (logs, err = null) => new UserError('refused', { cause: { logs, err } })

let clock = Date.UTC(2026, 11, 23)
const log = createTxErrorLog({ path: ':memory:', release: 'abc1234', now: () => clock, retryMs: 0 })
const build: Context = { phase: 'build', action: 'borrow', market: 'm', token: 't', amount: '5', wallet: WALLET }
const fail = (error, context = build) =>
  assert.rejects(
    log.watch(context, async () => {
      throw error
    }),
    (e) => e === error, // the route must see the very same error
  )
const kindOf = (cause) => log.groups({ all: true }).find((g) => cause.test(g.cause))?.kind

// What is the user's or the network's is kept, but not listed as something to investigate.
await fail(new UserError('Invalid amount'))
await fail(new Error('fetch failed'))
await fail(chainFailure(['Program log: Error: insufficient funds', failed(OTHER, 1)]))
assert.equal(kindOf(/Invalid amount/), 'expected')
assert.equal(kindOf(/fetch failed/), 'network')
assert.equal(kindOf(/^Token.* 1$/), 'expected')
assert.deepEqual(log.groups(), [])

// Our own bugs are listed: stale market data, an oversized transaction, an exception.
await fail(chainFailure([failed(KLEND, 6009)], { InstructionError: [2, { Custom: 6009n }] }))
assert.match(log.groups()[0].cause, /^KLend\w+ 6009 ReserveStale$/)
await fail(new UserError('Transaction is 1300 bytes', { cause: { err: 'TransactionTooLarge' } }))
assert.equal(kindOf(/TransactionTooLarge/), 'investigate')
await fail(new TypeError('boom at https://rpc.example/v2/SECRET\u001b[2J'))
const [boom] = log.failures(log.groups({ all: true }).find((g) => /boom/.test(g.cause)).grp)
assert.doesNotMatch(JSON.stringify(boom), /SECRET|\\u001b/, 'provider URLs and control characters are not stored')
assert.match(boom.detail, /tx-errors\.test\.ts/, 'an unexpected error keeps its stack')

// The same cause with other amounts and wallets is one group.
await fail(new Error('Bad route for 12.5 to ' + OTHER))
await fail(new Error('Bad route for 7 to ' + WALLET), { ...build, wallet: OTHER })
const route = log.groups().find((g) => /Bad route/.test(g.cause))
assert.deepEqual([route.times, route.wallets, route.release], [2, 2, 'abc1234'])

// A landed failure is recorded once, with the action of the wallet's last build, and only if it was built here.
await log.watch(build, async () => 'built')
const landed = (signature, wallet, blockTime = clock / 1000) =>
  resolveTransactionStatus(signature, {
    getSignatureStatuses: async () => ({ value: [{ slot: 1n, err: { InstructionError: [2, { Custom: 6013n }] } }] }),
    getTransaction: async () => ({
      blockTime: BigInt(blockTime),
      transaction: { message: { accountKeys: [wallet] } },
      meta: { logMessages: [failed(KLEND, 6013)] },
    }),
    onFailed: log.landed,
  } as any) // tx.ts still lacks its types
assert.equal((await landed('sig', WALLET)).status, 'failed')
await landed('sig', WALLET)
await landed('stranger', OTHER)
await landed('old', WALLET, clock / 1000 - 3600)
const chain = log.groups().filter((g) => g.phase === 'chain')
assert.deepEqual([chain.length, chain[0].times, chain[0].action], [1, 1, 'borrow'])
assert.equal(log.failures(chain[0].grp)[0].signature, 'sig')

// The status came before the details: looked up once more.
const details = { transaction: { message: { accountKeys: [WALLET] } }, meta: { logMessages: [failed(KLEND, 6013)] } }
await log.landed({ signature: 'early', err: 'x', logs: [], transaction: null }, async () => details)
assert.deepEqual(
  log.failures(chain[0].grp).map((f) => f.signature),
  ['early', 'sig'],
)

// Relaying: only the wallet is known, the rest comes from its last build.
await assert.rejects(
  log.watch({ phase: 'send', wallet: WALLET }, () =>
    relaySignedTransaction({ tx: 'x', wallet: WALLET, refuse: async () => 'Not ours', send: async () => '' }),
  ),
)
const sent = log.failures(log.groups().find((g) => g.phase === 'send').grp)[0]
assert.deepEqual([sent.action, sent.market, sent.amount], ['borrow', 'm', '5'])

// What only the page saw: its own group, and nothing the server has already recorded.
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15'
const page = {
  action: 'vault-withdraw',
  amount: '2',
  wallet: OTHER,
  walletApp: 'WalletConnect',
  page: '/earn/rwa-prime',
}
const reported = (report) => {
  log.reported({ ...page, ...report }, SAFARI)
  return log.groups({ all: true }).find((g) => g.phase === 'browser' && g.cause.includes(report.message))
}
const unclear = reported({ message: 'No answer', cause: 'Internal error at https://rpc.example/SECRET\u001b[2J' })
assert.deepEqual([unclear.kind, unclear.action], ['investigate', 'vault-withdraw'])
const [row] = log.failures(unclear.grp)
assert.doesNotMatch(JSON.stringify(row), /SECRET|\\u001b/)
assert.match(row.detail, /Safari on Macintosh/)
assert.equal(reported({ message: 'Load failed' }).kind, 'network')
assert.equal(reported({ message: 'This wallet needs a little SOL' }).kind, 'expected')
clock += 3 * 60_000
assert.equal(reported({ message: 'Invalid request', status: 400 }).kind, 'investigate', 'a refusal the server missed')
await fail(new UserError('Above your limit'), { ...build, wallet: OTHER })
assert.equal(reported({ message: 'Above your limit', status: 400 }), undefined, 'a refusal it has')
assert.equal(log.failures(unclear.grp).length, 1)

// Made-up reports can't push out what the server recorded.
const flooded = createTxErrorLog({ path: ':memory:' })
await assert.rejects(flooded.watch(build, () => Promise.reject(new Error('real'))))
for (let i = 0; i < 2_100; i++) flooded.reported({ message: 'fake', wallet: null })
assert.deepEqual(
  flooded.groups().map((g) => [g.phase, g.times]),
  [
    ['browser', 2_000],
    ['build', 1],
  ],
)

// Nothing outlives 90 days, and a broken log never touches the transaction.
clock += 91 * 86_400_000
log.prune()
assert.deepEqual(log.groups({ all: true }), [])
const errors = console.error
console.error = () => {}
const broken = createTxErrorLog({ path: '/dev/null/errors.db' })
await assert.rejects(
  broken.watch(build, async () => {
    throw new Error('original')
  }),
  /original/,
)
assert.equal(await broken.watch(build, async () => 'fine'), 'fine')
console.error = errors

console.log('transaction error log ok')
