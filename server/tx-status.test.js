import assert from 'node:assert/strict'
import { resolveTransactionStatus, txStatusFor } from './tx.js'

const confirmed = { slot: 42, err: null, confirmationStatus: 'confirmed' }
const failed = { slot: 43, err: { InstructionError: [0, 'Custom'] }, confirmationStatus: 'finalized' }

async function runHistorical(signature, historyStatus, transaction = null) {
  const calls = []
  const result = await resolveTransactionStatus(signature, {
    getSignatureStatuses: async (signatures, config) => {
      calls.push({ signatures, config })
      return { value: [config?.searchTransactionHistory ? historyStatus : null] }
    },
    getTransaction: async (sig, config) => {
      calls.push({ transaction: sig, config })
      return transaction
    },
  })
  return { result, calls }
}

const landedTransaction = { slot: 42, meta: { err: null, preTokenBalances: [], postTokenBalances: [] } }
const landed = await runHistorical('old-confirmed', confirmed, landedTransaction)
assert.deepEqual(landed.result, { status: 'confirmed', slot: 42, transactionSlot: 42, tokenDeltas: [] })
assert.equal(
  landed.calls.length,
  3,
  'recent-cache miss triggers historical lookup and reads landed transaction details',
)
assert.equal(landed.calls[1].config.searchTransactionHistory, true)

const rejected = await runHistorical('old-failed', failed)
assert.deepEqual(
  rejected.result,
  { status: 'failed', error: JSON.stringify(failed.err) },
  'unreadable logs keep the raw chain error',
)
assert.equal(rejected.calls.length, 3, 'historical failure reads the transaction logs to explain itself')

const slipped = await runHistorical(
  'slipped',
  { slot: 44, err: { InstructionError: [2, { Custom: 6001 }] }, confirmationStatus: 'confirmed' },
  {
    slot: 44,
    meta: { logMessages: ['Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771'] },
  },
)
assert.match(slipped.result.error, /slippage/, 'a failed swap reports its reason instead of a raw instruction error')

const unknown = await runHistorical('never-seen', null)
assert.deepEqual(
  unknown.result,
  { status: 'pending' },
  'no recent or historical record remains pending, never assumed failed',
)
assert.equal(unknown.calls.length, 2)

const historyUnavailable = await resolveTransactionStatus('history-unavailable', {
  getSignatureStatuses: async (_signatures, config) => {
    if (config?.searchTransactionHistory) throw new Error('history unavailable')
    return { value: [null] }
  },
  getTransaction: async () => {
    throw new Error('must not query transaction details without a status')
  },
})
assert.deepEqual(historyUnavailable, { status: 'pending' }, 'history RPC errors preserve an unknown pending outcome')

// MUST-FIX 3: the rounds' reconciliation (failOnReadError) must see a failed read, not a finding of 'pending'.
await assert.rejects(
  resolveTransactionStatus('history-unavailable-strict', {
    getSignatureStatuses: async (_signatures, config) => {
      if (config?.searchTransactionHistory) throw new Error('429 Too Many Requests')
      return { value: [null] }
    },
    getTransaction: async () => {
      throw new Error('must not query transaction details without a status')
    },
    failOnReadError: true,
  }),
  /429/,
  'a failed history read throws when the caller asked for read errors',
)

// The shared status (lending and loop routes) still answers pending on a failed history read; only the strict variant throws.
const historyDown = {
  getSignatureStatuses: (_signatures, config) => ({
    send: async () => {
      if (config?.searchTransactionHistory) throw new Error('history unavailable')
      return { value: [null] }
    },
  }),
  getTransaction: () => ({
    send: async () => {
      throw new Error('must not query transaction details without a status')
    },
  }),
}
assert.deepEqual(
  await txStatusFor('shared-history-down', { rpcClient: historyDown }),
  { status: 'pending' },
  'txStatus keeps answering pending on a history read error (lending and loop routes)',
)
await assert.rejects(
  txStatusFor('strict-history-down', { strict: true, rpcClient: historyDown }),
  /history unavailable/,
  'the strict variant (rounds reconciliation) throws on a history read error',
)

console.log('historical transaction status reconciliation ok')
