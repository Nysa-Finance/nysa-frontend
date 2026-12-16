import assert from 'node:assert/strict'
import { installMockWebLocks } from '../tests/utils/mock-web-locks.js'

const values = new Map()
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: (key) => values.delete(key),
}
installMockWebLocks()

const WALLET = '11111111111111111111111111111112'
const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW'
const account = { address: WALLET, chains: ['solana:mainnet'] }
const bytes = (text) => new TextEncoder().encode(text)
const b64 = (u8) => Buffer.from(u8).toString('base64')

// The server's answers, one set per scenario.
const requests = []
const events = []
let build = null
let sendReply = null
let statusReply = null
globalThis.fetch = async (path, init = {}) => {
  const p = String(path)
  if (p === '/api/plume/mint/build' && init.method === 'POST') {
    requests.push({ path: p, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => build }
  }
  if (p === '/api/plume/send' && init.method === 'POST') {
    const body = JSON.parse(init.body)
    requests.push({ path: p, body })
    events.push('send')
    const reply = sendReply(body)
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body }
  }
  if (p.startsWith('/api/plume/status/')) {
    requests.push({ path: p })
    return { ok: true, status: 200, json: async () => statusReply }
  }
  if (p.startsWith('/api/account/'))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        balances: {},
        balancesBaseUnits: {},
        positions: {},
        positionsBaseUnits: {},
        loopPositions: [],
        loopPositionReadStatus: {},
        claimable: {},
      }),
    }
  throw new Error(`Unexpected test fetch: ${p}`)
}

const buildResponse = (overrides = {}) => ({
  groupId: 'group-1',
  signing: 'split',
  promptCount: 2,
  mintUsdc: '999',
  feeUsdc: '1',
  feeBps: 10,
  expectedNopal: '888',
  expiresAt: Date.now() + 90_000,
  mint: { tx: b64(bytes('mint-unsigned')), intentId: 'mint-intent', expiresAt: Date.now() + 90_000 },
  fee: { tx: b64(bytes('fee-unsigned')), intentId: 'fee-intent', expiresAt: Date.now() + 90_000 },
  ...overrides,
})
const signedFor = (input) => bytes(`signed:${b64(input.transaction)}`)

// The wallet: each scenario sets how it answers a signTransaction call.
let signCalls = []
let signImpl = null
const wallet = {
  name: 'Plume test wallet',
  chains: ['solana:mainnet'],
  features: {
    'standard:connect': { connect: async () => ({ accounts: [account] }) },
    'solana:signTransaction': {
      signTransaction: async (...inputs) => {
        signCalls.push(inputs.map((i) => b64(i.transaction)))
        events.push('sign')
        return signImpl(inputs)
      },
    },
  },
}

const store = await import('./store.js')
await store.connectWallet(wallet)
const sendBodies = () => requests.filter((r) => r.path === '/api/plume/send').map((r) => r.body)
const reset = () => {
  requests.length = 0
  events.length = 0
  signCalls = []
  store.dismissPlumeMint()
}
const bothSigned = (inputs) => inputs.map((i) => ({ signedTransaction: signedFor(i) }))
const sentOk = () => ({ status: 200, body: { mintSignature: SIG, groupId: 'group-1', fee: 'held' } })

// 1. One wallet call carries both transactions; the mint is relayed with the fee after both are signed.
reset()
build = buildResponse()
signImpl = bothSigned
sendReply = sentOk
const first = await store.startPlumeMint('1000')
assert.deepEqual(first, { status: 'sent', signature: SIG })
assert.equal(requests[0].body.signing, 'split', 'a standard wallet builds with the two-prompt windows')
assert.equal(requests[0].body.amountUsdc, '1000')
assert.equal(signCalls.length, 1, 'one signTransaction call')
assert.equal(signCalls[0].length, 2, 'the call carries the mint and the fee')
assert.deepEqual(events, ['sign', 'send'], 'nothing is sent before both are signed')
const [sent1] = sendBodies()
assert.equal(sent1.mint.intentId, 'mint-intent')
assert.equal(sent1.fee.intentId, 'fee-intent')
assert.equal(sent1.mint.tx, b64(signedFor({ transaction: bytes('mint-unsigned') })))
assert.equal(sent1.fee.tx, b64(signedFor({ transaction: bytes('fee-unsigned') })))
assert.equal(store.state.plumeMint.stage, 'sent')
assert.equal(store.state.plumeMint.signature, SIG)
assert.equal(store.state.plumeMint.signedMint, undefined, 'signed transactions are not kept after the relay')

// 2. A wallet that signs only the first input: the fee gets its own prompt, and still nothing is sent before both.
reset()
build = buildResponse({ groupId: 'group-2' })
signImpl = (inputs) => bothSigned(inputs).slice(0, 1)
sendReply = () => ({ status: 200, body: { mintSignature: SIG, groupId: 'group-2', fee: 'held' } })
await store.startPlumeMint('1000')
assert.equal(signCalls.length, 2, 'a second prompt for the fee')
assert.equal(signCalls[1].length, 1)
assert.deepEqual(events, ['sign', 'sign', 'send'])
assert.equal(sendBodies()[0].fee.tx, b64(signedFor({ transaction: bytes('fee-unsigned') })))

// 3. The user refuses a prompt: nothing is sent and the request is dropped.
reset()
build = buildResponse({ groupId: 'group-3' })
signImpl = () => {
  const error = new Error('User rejected the request.')
  error.code = 4001
  throw error
}
await assert.rejects(store.startPlumeMint('1000'), /rejected/)
assert.equal(store.state.plumeMint, null)
assert.equal(sendBodies().length, 0)

// 4. The server refuses the send (4xx): nothing was sent, so the request is dropped.
reset()
build = buildResponse({ groupId: 'group-4' })
signImpl = bothSigned
sendReply = () => ({
  status: 409,
  body: { error: 'This Get nOPAL request expired. Start it again.' },
})
await assert.rejects(store.startPlumeMint('1000'), /expired/)
assert.equal(store.state.plumeMint, null)

// 5. The send's outcome is unknown (5xx): the request stays as unknown, to be checked by hand, not sent again.
reset()
build = buildResponse({ groupId: 'group-5' })
signImpl = bothSigned
sendReply = () => ({
  status: 502,
  body: { error: 'The mint may or may not have been sent.', mintSignature: SIG },
})
await assert.rejects(store.startPlumeMint('1000'))
assert.equal(store.state.plumeMint.stage, 'unknown')
assert.equal(store.state.plumeMint.signature, SIG, 'the mint signature from the 502 is kept')
assert.equal(store.state.plumeMint.signedMint, undefined, 'the signed bytes are not kept once the send was attempted')
store.dismissPlumeMint()

// 6. A pending request blocks another one.
reset()
values.set(
  'nysaPlumeMint',
  JSON.stringify({ stage: 'awaiting-signature', wallet: WALLET, expiresAt: Date.now() + 60_000 }),
)
store.reconcilePlumeMint()
build = buildResponse({ groupId: 'group-6' })
signImpl = bothSigned
await assert.rejects(store.startPlumeMint('1000'), /still be pending/)
assert.equal(requests.length, 0, 'no build while one is pending')
store.dismissPlumeMint()

// 7. A build that has run out of time is never signed.
reset()
build = buildResponse({ groupId: 'group-7', expiresAt: Date.now() - 1 })
signImpl = bothSigned
await assert.rejects(store.startPlumeMint('1000'), /expired/)
assert.equal(store.state.plumeMint, null)
assert.equal(signCalls.length, 0)

// 8. Status after the send: the fee sent while Plume is still pending does not settle the request; Plume's completed does.
reset()
build = buildResponse({ groupId: 'group-8' })
signImpl = bothSigned
sendReply = sentOk
await store.startPlumeMint('1000')
statusReply = {
  status: 'pending',
  overallStatus: 'in_progress',
  solana: { mint: 'confirmed' },
  fee: { state: 'sent', signature: 'feeSig' },
}
const midway = await store.refreshPlumeMint()
assert.equal(midway.feeState, 'sent')
assert.equal(midway.plumeStatus, 'in_progress')
assert.equal(store.plumeMintSettled(store.state.plumeMint), false, 'a sent fee is not the end: Plume decides')
statusReply = {
  status: 'completed',
  overallStatus: 'completed',
  solana: { mint: 'confirmed' },
  fee: { state: 'sent', signature: 'feeSig' },
}
const status = await store.refreshPlumeMint()
assert.equal(status.feeState, 'sent')
assert.equal(status.feeSignature, 'feeSig')
assert.equal(store.plumeMintSettled(store.state.plumeMint), true)
assert.match(requests.at(-1).path, new RegExp(`^/api/plume/status/${SIG}\\?wallet=`))

// 9. A reload mid-send: the request is unknown, not sent again.
values.set(
  'nysaPlumeMint',
  JSON.stringify({
    stage: 'sending',
    wallet: WALLET,
    expiresAt: Date.now() + 60_000,
    groupId: 'x',
    mint: {},
    fee: null,
  }),
)
store.reconcilePlumeMint()
assert.equal(store.state.plumeMint.stage, 'unknown')
store.dismissPlumeMint()

// 10. The wallet returns from the deeplink with both transactions signed: they are sent once.
reset()
values.set(
  'nysaPlumeMint',
  JSON.stringify({
    stage: 'awaiting-signature',
    wallet: WALLET,
    expiresAt: Date.now() + 60_000,
    groupId: 'group-10',
    mint: { tx: b64(bytes('mint-unsigned')), intentId: 'mint-intent' },
    fee: { tx: b64(bytes('fee-unsigned')), intentId: 'fee-intent' },
  }),
)
store.reconcilePlumeMint()
sendReply = sentOk
await store.resumePlumeDeeplink({ action: 'sign-all', signedAll: [b64(bytes('m-signed')), b64(bytes('f-signed'))] })
assert.equal(sendBodies().length, 1)
assert.equal(sendBodies()[0].mint.tx, b64(bytes('m-signed')))
assert.equal(sendBodies()[0].fee.tx, b64(bytes('f-signed')))
assert.equal(store.state.plumeMint.stage, 'sent')

// 11. A return with the wrong number of transactions is refused, and nothing is sent.
reset()
values.set(
  'nysaPlumeMint',
  JSON.stringify({
    stage: 'awaiting-signature',
    wallet: WALLET,
    expiresAt: Date.now() + 60_000,
    groupId: 'group-11',
    mint: { tx: b64(bytes('mint-unsigned')), intentId: 'mint-intent' },
    fee: { tx: b64(bytes('fee-unsigned')), intentId: 'fee-intent' },
  }),
)
store.reconcilePlumeMint()
await store.resumePlumeDeeplink({ action: 'sign-all', signedAll: [b64(bytes('only-one'))] })
assert.equal(sendBodies().length, 0)
assert.equal(store.state.handoff.status, 'error')
assert.equal(store.state.plumeMint, null)

// 12. The server lost the hold (it restarted): the fee's outcome is unknown, the request is settled, and Dismiss unblocks a
// new Get nOPAL.
reset()
build = buildResponse({ groupId: 'group-12' })
signImpl = bothSigned
sendReply = sentOk
await store.startPlumeMint('1000')
statusReply = { status: 'pending', overallStatus: 'pending', solana: null, fee: null }
const lost = await store.refreshPlumeMint()
assert.equal(lost.feeState, 'unknown')
assert.equal(store.plumeMintSettled(store.state.plumeMint), true)
await assert.rejects(store.startPlumeMint('1000'), /still be pending/, 'a settled request still blocks until dismissed')
store.dismissPlumeMint()
build = buildResponse({ groupId: 'group-12b' })
await store.startPlumeMint('1000')
assert.equal(store.state.plumeMint.stage, 'sent', 'after Dismiss, a new request goes through')
store.dismissPlumeMint()

// 13. A request that is unknown after a lost reply, with its signature, is asked of Plume until Plume knows it.
reset()
build = buildResponse({ groupId: 'group-13' })
signImpl = bothSigned
sendReply = () => ({ status: 502, body: { error: 'lost', mintSignature: SIG } })
await assert.rejects(store.startPlumeMint('1000'))
statusReply = { status: 'pending', notFound: true, overallStatus: null, solana: null, fee: null }
const stillUnknown = await store.refreshPlumeMint()
assert.equal(stillUnknown.stage, 'unknown', 'not indexed by Plume: stays unknown')
assert.equal(store.plumeMintSettled(store.state.plumeMint), false)
statusReply = {
  status: 'pending',
  notFound: false,
  overallStatus: 'pending',
  solana: { mint: 'pending' },
  fee: { state: 'held' },
}
const found = await store.refreshPlumeMint()
assert.equal(found.stage, 'sent', 'Plume knows the signature: the request is tracked again')
assert.equal(found.feeState, 'held')
store.dismissPlumeMint()

// 14. A request reloaded mid-send becomes unknown and keeps nothing that could be sent again.
reset()
values.set(
  'nysaPlumeMint',
  JSON.stringify({
    stage: 'sending',
    wallet: WALLET,
    expiresAt: Date.now() + 60_000,
    groupId: 'x',
    signature: SIG,
    mint: {},
    fee: null,
    signedMint: 'AAAA',
  }),
)
store.reconcilePlumeMint()
assert.equal(store.state.plumeMint.stage, 'unknown')
assert.equal(store.state.plumeMint.signature, SIG)
store.dismissPlumeMint()
