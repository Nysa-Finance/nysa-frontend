import assert from 'node:assert/strict'
import {
  createBorrowerFlowIntentStore,
  createPlumeIntentStore,
  createSwapIntentStore,
  TransactionIntentError,
} from './tx-intent.js'

let now = 1_000
let id = 0
const store = createSwapIntentStore({ now: () => now, ttlMs: 50, idFactory: () => `intent-${++id}` })
const wallet = '11111111111111111111111111111111'
const message = Uint8Array.from([1, 2, 3, 4])
const issued = store.issue({ wallet, messageBytes: message, metadata: { inputMint: 'USDC', amount: '100' } })
message[0] = 9
assert.equal(issued.id, 'intent-1')
assert.equal(issued.expiresAt, 1_050)
assert.deepEqual(issued.metadata, { inputMint: 'USDC', amount: '100' })
assert.throws(
  () => store.assertAndConsume(issued.id, '22222222222222222222222222222222', Uint8Array.from([1, 2, 3, 4])),
  TransactionIntentError,
)
assert.equal(store.size(), 1, 'wallet mismatch must not consume a valid intent')
assert.throws(() => store.assertAndConsume(issued.id, wallet, Uint8Array.from([1, 2, 3, 5])), /transaction changed/i)
assert.equal(store.size(), 1, 'message mismatch must not consume a valid intent')
assert.deepEqual(store.assertAndConsume(issued.id, wallet, Uint8Array.from([1, 2, 3, 4])), {
  id: issued.id,
  wallet,
  expiresAt: 1_050,
  metadata: { inputMint: 'USDC', amount: '100' },
})
assert.equal(store.size(), 0)
assert.throws(
  () => store.assertAndConsume(issued.id, wallet, Uint8Array.from([1, 2, 3, 4])),
  /unknown or already used/i,
)

const expired = store.issue({ wallet, messageBytes: Uint8Array.from([5]) })
now = 1_050
assert.throws(() => store.assertAndConsume(expired.id, wallet, Uint8Array.from([5])), /expired/i)
assert.equal(store.size(), 0)
assert.throws(() => store.issue({ wallet, messageBytes: new Uint8Array() }), /transaction message/i)
assert.throws(() => store.issue({ wallet: 'bad', messageBytes: Uint8Array.from([1]) }), /wallet/i)

now = 2_000
const quoteCapped = store.issue({ wallet, messageBytes: Uint8Array.from([6]), expiresAt: 2_025 })
assert.equal(quoteCapped.expiresAt, 2_025, 'intent lifetime must be capped by its quote expiry')
const alreadyExpired = () => store.issue({ wallet, messageBytes: Uint8Array.from([7]), expiresAt: now })
assert.throws(alreadyExpired, /expired/i, 'an expired quote cannot issue an intent')
now = 2_025
assert.throws(() => store.assertAndConsume(quoteCapped.id, wallet, Uint8Array.from([6])), /expired/i)

const flowIntents = createBorrowerFlowIntentStore({ now: () => now, ttlMs: 100, idFactory: () => `flow-${++id}` })
const flowMetadata = {
  kind: 'borrower-flow',
  flow: 'acquire-supply',
  stage: 'supply',
  action: 'deposit',
  marketId: 'sol-usdy-usdc',
  tokenId: 'svm-usdy',
  amountBaseUnits: '25000000',
}
const flowIntent = flowIntents.issue({ wallet, messageBytes: Uint8Array.of(8, 9), metadata: flowMetadata })
assert.deepEqual(flowIntents.assertAndConsume(flowIntent.id, wallet, Uint8Array.of(8, 9)).metadata, flowMetadata)
assert.throws(
  () =>
    flowIntents.issue({ wallet, messageBytes: Uint8Array.of(8), metadata: { ...flowMetadata, action: 'withdraw' } }),
  /does not match/i,
)
assert.throws(
  () =>
    flowIntents.issue({ wallet, messageBytes: Uint8Array.of(8), metadata: { ...flowMetadata, amountBaseUnits: '-1' } }),
  /amount/i,
)
assert.throws(
  () => flowIntents.issue({ wallet, messageBytes: Uint8Array.of(8), metadata: { ...flowMetadata, kind: 'swap' } }),
  /borrower flow/i,
)

console.log('transaction intents ok')

// Get nOPAL intents: a plume-mint or nysa-fee intent is consumed once, by its own kind and group; discard drops one.
{
  let clock = 1_000
  let n = 0
  const plume = createPlumeIntentStore({ ttlMs: 90_000, now: () => clock, idFactory: () => `plume-${++n}` })
  const metadata = { kind: 'nysa-fee', groupId: 'group-1', amountBaseUnits: '1000000' }
  const fee = plume.issue({ wallet, messageBytes: Uint8Array.of(1, 2), metadata, expiresAt: clock + 45_000 })
  assert.equal(fee.expiresAt, 46_000, 'an issue can shorten the store ttl to the 45 s single-prompt window')
  assert.throws(
    () => plume.issue({ wallet, messageBytes: Uint8Array.of(3), metadata: { ...metadata, kind: 'lending-build' } }),
    TransactionIntentError,
  )
  assert.throws(
    () => plume.issue({ wallet, messageBytes: Uint8Array.of(3), metadata: { ...metadata, groupId: '' } }),
    TransactionIntentError,
  )
  assert.throws(
    () => plume.issue({ wallet, messageBytes: Uint8Array.of(3), metadata: { ...metadata, amountBaseUnits: '0' } }),
    TransactionIntentError,
  )
  assert.equal(plume.assertAndConsume(fee.id, wallet, Uint8Array.of(1, 2)).metadata.kind, 'nysa-fee')
  assert.throws(() => plume.assertAndConsume(fee.id, wallet, Uint8Array.of(1, 2)), /Unknown or already used/)

  const mint = plume.issue({
    wallet,
    messageBytes: Uint8Array.of(4),
    metadata: { kind: 'plume-mint', groupId: 'group-1', amountBaseUnits: '999000000' },
  })
  assert.equal(mint.expiresAt, clock + 90_000, 'without an expiry the two-prompt window applies')
  assert.equal(plume.discard(mint.id), true)
  assert.throws(
    () => plume.assertAndConsume(mint.id, wallet, Uint8Array.of(4)),
    /Unknown or already used/,
    'a discarded intent cannot be used',
  )
  assert.equal(plume.discard(mint.id), false)

  const expiring = plume.issue({
    wallet,
    messageBytes: Uint8Array.of(5),
    metadata: { kind: 'nysa-fee', groupId: 'group-2', amountBaseUnits: '5' },
    expiresAt: clock + 45_000,
  })
  clock += 45_000
  assert.throws(() => plume.assertAndConsume(expiring.id, wallet, Uint8Array.of(5)), /expired/)
}
