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
let nextReply = null
let sequenceReply = null
let sendReply = null
let startReply = null
globalThis.fetch = async (path, init = {}) => {
  const p = String(path)
  if (p === '/api/nopal-loop/next' && init.method === 'POST') {
    const body = JSON.parse(init.body)
    requests.push({ path: p, body })
    return { ok: true, status: 200, json: async () => nextReply(body) }
  }
  if (p === '/api/nopal-loop/start' && init.method === 'POST') {
    const body = JSON.parse(init.body)
    requests.push({ path: p, body })
    events.push('start')
    return { ok: true, status: 200, json: async () => startReply(body) }
  }
  if (p === '/api/nopal-loop/send' && init.method === 'POST') {
    const body = JSON.parse(init.body)
    requests.push({ path: p, body })
    events.push('send')
    return { ok: true, status: 200, json: async () => sendReply(body) }
  }
  if (p.startsWith('/api/nopal-loop/sequence')) {
    requests.push({ path: p })
    return { ok: true, status: 200, json: async () => sequenceReply }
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

let signCalls = []
let signImpl = null
const wallet = {
  name: 'nOPAL rounds test wallet',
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
const reset = () => {
  requests.length = 0
  events.length = 0
  signCalls = []
}
const signedOk = (inputs) => inputs.map(() => ({ signedTransaction: bytes('signed-by-wallet') }))
const borrowReply = () => ({
  step: 'deposit-and-borrow',
  round: 1,
  rounds: 2,
  tx: b64(bytes('borrow-unsigned')),
  intentId: 'intent-borrow-1',
  expiresAt: Date.now() + 45_000,
})

// 1. A step: the server builds it, the wallet signs what was built, and the server relays and records it.
reset()
nextReply = () => borrowReply()
sendReply = () => ({ status: 'confirmed', signature: SIG, step: 'deposit-and-borrow', duplicate: false })
sequenceReply = { sequence: null, position: { open: false } }
signImpl = signedOk
const sent = await store.runNopalStep('lever')
assert.equal(sent.status, 'confirmed')
assert.equal(signCalls.length, 1, 'one signature for one step')
assert.equal(signCalls[0][0], b64(bytes('borrow-unsigned')), 'the wallet signs exactly the built transaction')
assert.deepEqual(events, ['sign', 'send'], 'nothing is sent before the wallet has signed')
const relayed = requests.find((r) => r.path === '/api/nopal-loop/send').body
assert.equal(relayed.intentId, 'intent-borrow-1')
assert.equal(relayed.tx, b64(bytes('signed-by-wallet')))

// 2. A refused signature sends nothing and records nothing.
reset()
signImpl = () => {
  const error = new Error('User rejected the request.')
  error.code = 4001
  throw error
}
await assert.rejects(() => store.runNopalStep('lever'), /rejected/)
assert.deepEqual(events, ['sign'], 'no send after a refused signature')

// 3. Resume after a reload: the sequence shows the borrow recorded and its mint pending. The server answers await-mint
// with no transaction, so nothing is signed and no second borrow is built.
reset()
sequenceReply = {
  sequence: {
    kind: 'lever-up',
    finished: false,
    stopped: false,
    rounds: [
      { index: 1, borrowUsdc: '10000.000000', nysaFeeUsdc: '10.000000', mintUsdc: '9990.000000' },
      { index: 2, borrowUsdc: '5000.000000', nysaFeeUsdc: '5.000000', mintUsdc: '4995.000000' },
    ],
    steps: [{ kind: 'deposit-and-borrow', round: 1, signature: 'borrow-sig' }],
    pending: null,
  },
  position: {
    debtUsdc: '10000.000000',
    collateralNopal: '13400.000000',
    open: true,
    ltvPct: 66.31,
    targetLtvPct: 66.66,
  },
}
const resumed = await store.loadNopalRounds()
assert.equal(resumed.sequence.steps.length, 1, 'the recorded step is read back after reload')
assert.equal(store.state.nopalRounds.position.ltvPct, 66.31)
nextReply = () => ({ step: 'await-mint', round: 1, rounds: 2, mintStatus: 'pending' })
const waiting = await store.runNopalStep('lever')
assert.equal(waiting.step, 'await-mint')
assert.equal(signCalls.length, 0, 'nothing is signed while the mint is pending')
assert.equal(events.filter((e) => e === 'send').length, 0, 'no borrow is sent again')

// 4. Stop here records the stop and offers no transaction.
reset()
nextReply = () => ({ step: 'stopped' })
sequenceReply = { ...sequenceReply, sequence: { ...sequenceReply.sequence, stopped: true, finished: true } }
const stopped = await store.runNopalStep('stop')
assert.equal(stopped.step, 'stopped')
assert.equal(signCalls.length, 0)
assert.equal(requests.find((r) => r.path === '/api/nopal-loop/next').body.mode, 'stop')

// 4. A standard redemption is not signed until its figures are confirmed (Phase 6): the server's step carries the figures, the
// store returns needs-confirm with nothing signed and nothing sent. A declined confirm (no second call) sends nothing.
const standardRedemption = {
  mode: 'standard',
  nopal: '10.000000',
  expectedUsdc: '11.249879',
  feeUsdc: '0.000000',
  feePpm: 0,
  feeAbovePlan: false,
  settlementHours: 24,
  settlementDays: 1,
}
const redeemReply = (redemption = standardRedemption) => ({
  step: 'redeem-standard',
  round: 1,
  rounds: 1,
  tx: b64(bytes('redeem-unsigned')),
  intentId: 'intent-redeem-1',
  expiresAt: Date.now() + 45_000,
  mode: redemption.mode,
  redemption,
})
reset()
nextReply = () => redeemReply()
signImpl = signedOk
const pendingStandard = await store.runNopalStep('unwind')
assert.equal(pendingStandard.status, 'needs-confirm')
assert.equal(pendingStandard.redemption.mode, 'standard')
assert.equal(pendingStandard.redemption.settlementDays, 1)
assert.equal(signCalls.length, 0, 'a standard redemption is not signed before it is confirmed')
assert.equal(
  events.includes('sign') || events.includes('send'),
  false,
  'nothing is signed or sent for an unconfirmed redemption',
)
assert.equal(
  requests.some((r) => r.path === '/api/nopal-loop/send'),
  false,
  'a declined confirm (no second call) sends nothing',
)

// 5. Confirmed with the same figures: the built transaction is signed once and relayed.
reset()
nextReply = () => redeemReply()
signImpl = signedOk
sendReply = () => ({ status: 'pending', signature: SIG, step: 'redeem-standard', duplicate: false })
const confirmed = await store.runNopalStep('unwind', { confirmed: standardRedemption })
assert.equal(confirmed.status, 'pending')
assert.deepEqual(events, ['sign', 'send'], 'signed once, then sent, after the confirm')

// 6. A rebuilt redemption whose figures moved (a fresh quote, RISK-08) asks for the confirm again: nothing is signed.
reset()
nextReply = () => redeemReply({ ...standardRedemption, expectedUsdc: '11.300000' })
signImpl = signedOk
const moved = await store.runNopalStep('unwind', { confirmed: standardRedemption })
assert.equal(moved.status, 'needs-confirm')
assert.equal(moved.redemption.expectedUsdc, '11.300000')
assert.equal(signCalls.length, 0, 'figures that moved after the confirm are not signed')

// 7. The settlement time is part of the confirmed figures: a standard redemption that now settles in 96 h (same nOPAL and USDC)
// asks for the confirm again and is not signed.
reset()
nextReply = () => redeemReply({ ...standardRedemption, settlementHours: 96, settlementDays: 4 })
signImpl = signedOk
const slower = await store.runNopalStep('unwind', { confirmed: standardRedemption })
assert.equal(slower.status, 'needs-confirm')
assert.equal(slower.redemption.settlementDays, 4)
assert.equal(signCalls.length, 0, 'a settlement time that changed after the confirm is not signed')

// 8. Start, then the first step (the rounds page's Start): the start is recorded, then the first lever step is built with
// mode lever and signed at once, with no confirm; nothing is signed before the server has built it.
reset()
startReply = () => ({
  resumed: false,
  sequence: { kind: 'lever-up', steps: [], pending: null, promptsLeft: 5 },
  position: { open: false },
})
nextReply = () => borrowReply()
sendReply = () => ({ status: 'confirmed', signature: SIG, step: 'deposit-and-borrow', duplicate: false })
signImpl = signedOk
const started = await store.startNopalRounds({ fundingAmount: '1000', leverage: '3', acknowledged: false })
assert.equal(started.resumed, false)
const first = await store.runNopalStep('lever')
assert.equal(first.status, 'confirmed')
assert.deepEqual(events, ['start', 'sign', 'send'], 'start, then the first step is signed and sent')
const nextCall = requests.find((r) => r.path === '/api/nopal-loop/next')
assert.equal(nextCall.body.mode, 'lever', 'the first step is a lever step')

console.log('store-nopal-rounds: all scenarios passed')
