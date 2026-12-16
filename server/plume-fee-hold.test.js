import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFeeHolds } from './plume-fee-hold.js'
import { DefiniteSendRefusal, SendOutcomeUnknownError } from './send-safety.js'

const WALLET = '11111111111111111111111111111112'
const MINT_SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW'
const FEE = { tx: 'feetx', intentId: 'fee-intent' }
const LOG = { warn() {}, error() {} }

// A fake Solana RPC for one mint: statuses come from `statuses` (one per poll, the last one repeats), and the mint's
// blockhash validity from `valid`.
function fakeRpc({ statuses = [null], valid = true } = {}) {
  let poll = 0
  return {
    getSignatureStatuses() {
      const status = statuses[Math.min(poll++, statuses.length - 1)]
      return { send: async () => ({ value: [status] }) }
    },
    isBlockhashValid() {
      return { send: async () => ({ value: valid }) }
    },
  }
}

function harness({ rpc, sendSigned, now0 = 1_000_000 } = {}) {
  let clock = now0
  const discarded = []
  const sent = []
  const intentStore = { discard: (id) => (discarded.push(id), true) }
  const feeHolds = createFeeHolds({
    rpc,
    sendSigned:
      sendSigned ??
      (async (args) => {
        sent.push(args)
        return { signature: 'feeSig' }
      }),
    intentStore,
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
    pollMs: 1_000,
    confirmWaitMs: 5_000,
    log: LOG,
  })
  return { feeHolds, discarded, sent }
}

test('a mint that confirms on Solana sends the held fee, once, bound to the fee intent and the wallet', async () => {
  const { feeHolds, discarded, sent } = harness({
    rpc: fakeRpc({ statuses: [null, { err: null, confirmationStatus: 'confirmed' }] }),
  })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  assert.equal(hold.feeState, 'held')
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'confirmed')
  assert.equal(hold.feeState, 'sent')
  assert.equal(hold.feeSignature, 'feeSig')
  assert.equal(sent.length, 1)
  // The intent was consumed when /send relayed the request: the held fee goes out without its expiry check.
  assert.deepEqual(
    { tx: sent[0].tx, wallet: sent[0].wallet, intentKind: sent[0].intentKind, requireIntent: sent[0].requireIntent },
    { tx: 'feetx', wallet: WALLET, intentKind: 'nysa-fee', requireIntent: undefined },
  )
  assert.deepEqual(discarded, [], 'a sent fee is consumed by the relay, not discarded')
  assert.equal(feeHolds.get(MINT_SIG), hold)
})

test('a failed mint never sends the fee, and its intent is dropped', async () => {
  const { feeHolds, discarded, sent } = harness({
    rpc: fakeRpc({ statuses: [{ err: { InstructionError: [0, 'Custom'] }, confirmationStatus: 'processed' }] }),
  })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'failed')
  assert.equal(hold.feeState, 'dropped')
  assert.equal(hold.feeReason, 'mint-failed')
  assert.equal(sent.length, 0)
  assert.deepEqual(discarded, ['fee-intent'])
})

test('a mint whose blockhash expires without landing never sends the fee', async () => {
  const { feeHolds, discarded, sent } = harness({ rpc: fakeRpc({ statuses: [null], valid: false }) })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'expired')
  assert.equal(hold.feeReason, 'mint-expired')
  assert.equal(sent.length, 0)
  assert.deepEqual(discarded, ['fee-intent'])
})

test('a mint still pending when the wait ends never sends the fee', async () => {
  const { feeHolds, discarded, sent } = harness({ rpc: fakeRpc({ statuses: [null], valid: true }) })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'unconfirmed')
  assert.equal(hold.feeReason, 'mint-unconfirmed')
  assert.equal(sent.length, 0)
  assert.deepEqual(discarded, ['fee-intent'])
})

test('a fee the RPC refuses (expired blockhash or intent) is not collected and is logged, not sent', async () => {
  const { feeHolds, discarded } = harness({
    rpc: fakeRpc({ statuses: [{ err: null, confirmationStatus: 'confirmed' }] }),
    sendSigned: async () => {
      throw new DefiniteSendRefusal('Transaction intent expired.')
    },
  })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'confirmed')
  assert.equal(hold.feeState, 'dropped')
  assert.equal(hold.feeReason, 'fee-refused')
  assert.deepEqual(discarded, ['fee-intent'])
})

test('an unknown send outcome keeps the fee signature for status, and nothing is claimed as sent', async () => {
  const { feeHolds } = harness({
    rpc: fakeRpc({ statuses: [{ err: null, confirmationStatus: 'finalized' }] }),
    sendSigned: async () => {
      throw new SendOutcomeUnknownError('feeSigLost', new Error('lost'))
    },
  })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.feeState, 'dropped')
  assert.equal(hold.feeReason, 'fee-unknown')
  assert.equal(hold.feeSignature, 'feeSigLost')
})

// A fake RPC whose first `failures` status lookups throw (a flaky endpoint), then reports the mint as confirmed.
function flakyRpc({ failures, statuses = [{ err: null, confirmationStatus: 'confirmed' }] }) {
  let calls = 0
  return {
    getSignatureStatuses() {
      const attempt = calls++
      return {
        send: async () => {
          if (attempt < failures) throw new Error('fetch failed')
          return { value: [statuses[Math.min(attempt - failures, statuses.length - 1)]] }
        },
      }
    },
    isBlockhashValid() {
      return { send: async () => ({ value: true }) }
    },
  }
}

test('transient RPC errors while watching the mint are retried, and the fee still goes out', async () => {
  const { feeHolds, sent, discarded } = harness({ rpc: flakyRpc({ failures: 3 }) })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'confirmed')
  assert.equal(hold.feeState, 'sent')
  assert.equal(sent.length, 1)
  assert.deepEqual(discarded, [])
})

test('an RPC that fails until the wait ends drops the fee as unconfirmed, not as a hold error', async () => {
  const { feeHolds, sent, discarded } = harness({ rpc: flakyRpc({ failures: Infinity }) })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: FEE })
  await feeHolds.settle(hold)
  assert.equal(hold.mintSolana, 'unconfirmed')
  assert.equal(hold.feeReason, 'mint-unconfirmed')
  assert.equal(sent.length, 0)
  assert.deepEqual(discarded, ['fee-intent'])
})

test('a Get nOPAL without a fee (0 bps) holds nothing and settles at once', async () => {
  const { feeHolds, sent } = harness({ rpc: fakeRpc() })
  const hold = feeHolds.hold({ wallet: WALLET, mintSignature: MINT_SIG, mintBlockhash: 'bh', fee: null })
  assert.equal(hold.feeState, 'none')
  assert.notEqual(hold.settledAt, null)
  await feeHolds.settle(hold)
  assert.equal(sent.length, 0)
})

test('construction needs a send function and an intent store', () => {
  assert.throws(() => createFeeHolds({ rpc: fakeRpc(), intentStore: {} }), TypeError)
  assert.throws(() => createFeeHolds({ rpc: fakeRpc(), sendSigned: () => {} }), TypeError)
})
