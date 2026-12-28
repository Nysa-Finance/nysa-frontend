// @ts-nocheck
// WalletConnect end to end: the real store and adapter, against the server's real build intent and relay checks. Only the
// WalletConnect library, the phone and the RPC are fake.
import assert from 'node:assert/strict'
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { UniversalProvider } from '@walletconnect/universal-provider'
import { createLendingTransactionIntentService } from '../server/lending-intents.ts'
import { createLendingTransactionIntentStore } from '../server/tx-intent.ts'
import { noteBuilt, relayRefusal } from '../server/relay.ts'
import { DefiniteSendRefusal, relaySignedTransaction } from '../server/send-safety.ts'
import { installMockWebLocks } from '../tests/utils/mock-web-locks.ts'

const base58 = getBase58Decoder()
const signer = await generateKeyPairSigner()
const owner = String(signer.address)
const values = new Map([['connectedWallet', 'WalletConnect']])
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: (key) => values.delete(key),
}
installMockWebLocks()
navigator.userAgent = 'Macintosh'
navigator.maxTouchPoints = 0
globalThis.location = { href: 'https://nysa.test/earn', origin: 'https://nysa.test', search: '' }
globalThis.EventSource = class {
  addEventListener() {}
}
const timers = []
globalThis.setInterval = (callback, delay) => timers.push({ callback, delay })
globalThis.clearInterval = () => {}
const pending = () => JSON.parse(values.get('nysaPendingTx') ?? 'null')
const waitFor = async (check, message) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(message)
}

// The phone: signs what it is shown, and answers in one of the two shapes wallets use.
let answer = 'transaction'
const phoneRequests = []
UniversalProvider.init = async () => ({
  session: { namespaces: { solana: { accounts: [`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${owner}`] } } },
  on() {},
  async request({ method, params }) {
    phoneRequests.push(method)
    if (answer === 'rejected') throw Object.assign(new Error('User rejected.'), { code: 5000 })
    const tx = answer === 'another transaction' ? transaction(9) : params.transaction
    const signed = await partiallySignTransaction(
      [signer.keyPair],
      getTransactionDecoder().decode(Uint8Array.from(Buffer.from(tx, 'base64'))),
    )
    if (answer === 'signature') return { signature: base58.decode(signed.signatures[owner]) }
    return { transaction: getBase64EncodedWireTransaction(signed) }
  },
})

const transaction = (data) =>
  pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayer(signer.address, tx),
    (tx) =>
      setTransactionMessageLifetimeUsingBlockhash({ blockhash: address('1'.repeat(32)), lastValidBlockHeight: 1n }, tx),
    (tx) =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: address('KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd'),
            accounts: [{ address: signer.address, role: AccountRole.WRITABLE_SIGNER }],
            data: Uint8Array.of(data),
          },
        ],
        tx,
      ),
    (tx) => getBase64EncodedWireTransaction(compileTransaction(tx)),
  )

let builds = 0
let finals = [true]
let chain = { status: 'confirmed', slot: 3 }
const sent = []
const server = createLendingTransactionIntentService({
  intentStore: createLendingTransactionIntentStore({ ttlMs: 60_000 }),
  build: async () => {
    noteBuilt(owner)
    return { tx: transaction(++builds), minContextSlot: 1, final: finals.shift() ?? true }
  },
  relay: ({ tx, wallet, ...intent }) =>
    relaySignedTransaction({
      tx,
      wallet,
      refuse: (signed, from) => relayRefusal(signed, from, intent),
      send: async (signed) => {
        const { signatures } = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(signed, 'base64')))
        sent.push(base58.decode(signatures[owner]))
        return sent.at(-1)
      },
    }),
})
const ok = (body) => ({ ok: true, status: 200, json: async () => body })
globalThis.fetch = async (path, init = {}) => {
  const body = init.body && JSON.parse(init.body)
  if (path === '/api/tx') return ok(await server.build(body))
  if (path === '/api/tx/send') {
    try {
      return ok(await server.send(body))
    } catch (error) {
      assert.ok(error instanceof DefiniteSendRefusal, `the relay needs everything the page has: ${error.message}`)
      return { ok: false, status: 400, json: async () => ({ error: error.message, outcome: 'rejected' }) }
    }
  }
  if (String(path).startsWith('/api/tx/')) return ok(chain)
  return ok({ balances: {}, positions: {}, claimable: {} })
}

const store = await import('./store.ts')
globalThis.document = { visibilityState: 'visible', addEventListener() {} } // after Vue, which would take it for a real one
store.start()
await waitFor(() => store.state.address === owner, 'the saved WalletConnect session is restored')
const reconcile = () =>
  timers
    .filter((t) => t.delay === 5_000)
    .at(-1)
    .callback()
const withdraw = () => store.sendVaultAction('vault-withdraw', { id: 'rwa-prime' }, { amount: '2' })

for (answer of ['transaction', 'signature']) {
  const signature = await withdraw()
  assert.equal(signature, sent.at(-1), `a wallet that returns the ${answer} gets it sent by the server`)
  assert.equal(pending(), null, 'nothing is left to block the next action')
}
assert.deepEqual(new Set(phoneRequests), new Set(['solana_signTransaction']))

finals = [false, true]
await withdraw()
assert.equal(sent.length, 4, 'an action in two steps signs and sends twice')

answer = 'another transaction'
await assert.rejects(
  withdraw,
  /match|differ|changed|intent/i,
  'a transaction changed by the wallet is refused, with the reason',
)
assert.equal(sent.length, 4, 'and never sent')
assert.equal(pending(), null, 'a refusal leaves the user free to retry')

answer = 'rejected'
await assert.rejects(withdraw, /rejected/i)
assert.equal(pending(), null)

// Sent, but dropped by the network.
answer = 'transaction'
const realNow = Date.now
const later = (minutes) => (Date.now = () => realNow() + minutes * 60_000)
const record = {
  reservationId: 'left-over',
  wallet: owner,
  params: { kind: 'vault-withdraw', vault: 'rwa-prime', wallet: owner },
  kind: 'vault-withdraw',
  final: true,
}
const leave = (values_) =>
  values.set('nysaPendingTx', JSON.stringify({ ...record, createdAt: realNow(), updatedAt: realNow(), ...values_ }))
const settled = async () => {
  reconcile()
  await new Promise((resolve) => setTimeout(resolve, 30))
  return pending() === null
}
const signature = sent[0]
chain = { status: 'pending' }
leave({ status: 'submitted', signature })
later(2)
assert.equal(await settled(), false, 'a transaction that can still land keeps blocking')
later(4)
chain = { status: 'pending', historyUnavailable: true }
assert.equal(await settled(), false, 'not knowing is not the same as not landed')
chain = { status: 'pending' }
assert.equal(await settled(), true, 'an expired transaction stops blocking')
assert.match(store.state.handoff.error, /^The transaction expired before landing/)

// No signature: the wallet failed without an answer, or the page was reloaded during its prompt.
for (const status of ['relay-unknown', 'wallet-prompt']) {
  Date.now = realNow
  leave({ status, signature: null })
  assert.equal(await settled(), false, `${status} blocks while the transaction could still land`)
  later(4)
  assert.equal(await settled(), true, `${status} is released once it can't`)
}
// Records saved before updatedAt existed.
Date.now = realNow
leave({ status: 'relay-unknown', signature: null, updatedAt: undefined, createdAt: realNow() - 10 * 60_000 })
assert.equal(await settled(), true, 'users blocked by the old version are released')

console.log('WalletConnect signs on the phone and sends through the server')
process.exit(0)
