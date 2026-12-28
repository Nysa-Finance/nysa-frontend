// @ts-nocheck
import assert from 'node:assert/strict'
import { installMockWebLocks } from '../tests/utils/mock-web-locks.ts'

const owner = '11111111111111111111111111111111'
const values = new Map()
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: (key) => values.delete(key),
}
installMockWebLocks()
globalThis.location = { origin: 'https://nysa.test', pathname: '/earn/rwa-prime', search: '?amount=2' }
const reports = []
const ok = (body) => ({ ok: true, status: 200, json: async () => body })
let build = () => ok({ tx: 'AQ==', minContextSlot: 1, final: true })
globalThis.fetch = async (path, init) => {
  if (path === '/api/page-error') return (reports.push(JSON.parse(init.body)), ok({}))
  if (path === '/api/tx') return build()
  return ok({ balances: {}, positions: {}, claimable: {} })
}

const store = await import('./store.ts')
let failure
const wallet = {
  name: 'Phantom',
  chains: ['solana:mainnet'],
  features: {
    'standard:connect': { connect: async () => ({ accounts: [{ address: owner, chains: ['solana:mainnet'] }] }) },
    'solana:signAndSendTransaction': {
      signAndSendTransaction: async () => {
        throw failure
      },
    },
  },
}
await store.connectWallet(wallet)
const { run, tx } = store.useTx()
const withdraw = async () => {
  values.delete('nysaPendingTx')
  await run([
    {
      label: 'Withdraw USDC',
      run: () => store.sendVaultAction('vault-withdraw', { id: 'rwa-prime' }, { amount: '2' }),
    },
  ])
  assert.equal(tx.status, 'error')
  return reports.splice(0)
}

failure = new Error('User rejected the request.')
assert.deepEqual(await withdraw(), [], 'the user saying no is nobody else’s business')

failure = new Error('Internal JSON-RPC error')
const [report] = await withdraw()
assert.match(report.message, /didn't confirm/)
assert.deepEqual(
  [report.action, report.market, report.amount, report.wallet, report.walletApp, report.page, report.cause],
  ['vault-withdraw', 'rwa-prime', '2', owner, 'Phantom', '/earn/rwa-prime', 'Internal JSON-RPC error'],
)
assert.deepEqual(await withdraw(), [], 'the same error is sent once a minute')

build = () => ({ ok: false, status: 400, json: async () => ({ error: 'Invalid request' }) })
assert.equal((await withdraw())[0].status, 400, 'the server decides whether it already has a refusal')

wallet.features['standard:connect'].connect = async () => {
  throw new Error('No pairing link')
}
await assert.rejects(store.connectWallet(wallet), /No pairing link/)
assert.equal(reports.splice(0)[0].action, 'connect')

// Crashes: our own code only, once, still visible in the console.
const { reportCrashes } = await import('./report.ts')
const listeners = {}
globalThis.addEventListener = (type, listener) => (listeners[type] = listener)
const app = { config: {} }
reportCrashes(app, store.reporter)
const crash = (message, script) => Object.assign(new TypeError(message), { stack: `f@${script}:1:2` })
listeners.error({ error: crash('extension', 'webkit-extension://x/inject.js') })
listeners.unhandledrejection({ reason: undefined })
assert.deepEqual(reports, [])
listeners.unhandledrejection({ reason: crash('ours', 'https://nysa.test/assets/index-1.js') })
const logged = console.error
let printed = 0
console.error = () => printed++
app.config.errorHandler(crash('render', 'https://nysa.test/assets/index-1.js'))
console.error = logged
assert.deepEqual([reports.map((r) => r.message), printed], [['ours', 'render'], 1])

assert.equal(reports[0].stack, 'f@/assets/index-1.js:1:2', 'the file and line survive')

console.log('page errors are reported')
process.exit(0)
