import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// storage.js reads DATA_DIR when it is imported, so it is set first.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'nysa-nopal-store-'))
const { createNopalLoopStore, nopalLoopStore } = await import('./nopal-loop-store.js')

// In-memory storage whose writes take time, so an unserialized store would interleave read-modify-write cycles.
function slowStorage(initial = null) {
  let text = initial
  return {
    files: () => text,
    async read() {
      return text
    },
    async write(_path, body) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      text = body
    },
  }
}
const NOW = 1_000_000
const LATER = NOW + 45_000

test('a missing file reads as empty', async () => {
  const store = createNopalLoopStore({ storage: slowStorage() })
  assert.deepEqual(await store.trackedObligations(), [])
  assert.deepEqual(await store.liveReservations(NOW), [])
  assert.equal(await store.sequence('wallet-a'), null)
})

test('concurrent reserveBorrow and recordStep both land', async () => {
  const storage = slowStorage()
  const store = createNopalLoopStore({ storage })
  const [reserved, sequence] = await Promise.all([
    store.reserveBorrow({ id: 'intent-1', wallet: 'wallet-a', amountUsdc: '10', expiresAt: LATER, now: NOW }),
    store.recordStep({ wallet: 'wallet-a', step: { kind: 'nopal-round', signature: 'sig1' }, now: NOW }),
  ])
  assert.equal(reserved.ok, true)
  assert.equal(sequence.steps.length, 1)
  const saved = JSON.parse(storage.files())
  assert.equal(saved.reservations.length, 1)
  assert.equal(saved.sequences['wallet-a'].steps[0].signature, 'sig1')
})

test('concurrent reservations both count against the cap, the second is refused', async () => {
  const store = createNopalLoopStore({ storage: slowStorage() })
  const args = (id) => ({ id, wallet: 'wallet-a', amountUsdc: '6000', expiresAt: LATER, now: NOW, capUsdc: '10000' })
  const results = await Promise.all([store.reserveBorrow(args('a')), store.reserveBorrow(args('b'))])
  assert.equal(results.filter((r) => r.ok).length, 1)
  const refused = results.find((r) => !r.ok)
  assert.equal(refused.reason, 'nopal-debt-cap')
  assert.equal(refused.roomUsdc, '4000')
})

test('the cap counts chain debt of tracked obligations plus live reservations', async () => {
  const storage = slowStorage(
    JSON.stringify({
      obligations: [{ wallet: 'wallet-b', obligation: 'obl1', market: 'sol-nopal-usdc' }],
      reservations: [{ id: 'old', wallet: 'wallet-b', amountUsdc: '5000', expiresAt: LATER }],
      sequences: {},
    }),
  )
  const store = createNopalLoopStore({ storage })
  const chainDebt = async (obligations) => (obligations.length === 1 ? '90000' : '0')
  const refused = await store.reserveBorrow({
    id: 'new',
    wallet: 'wallet-a',
    amountUsdc: '6000',
    expiresAt: LATER,
    now: NOW,
    capUsdc: '100000',
    chainDebt,
  })
  assert.deepEqual(refused, { ok: false, reason: 'nopal-debt-cap', roomUsdc: '5000' })
  assert.equal((await store.liveReservations(NOW)).length, 1, 'a refused borrow writes nothing')
  const accepted = await store.reserveBorrow({
    id: 'new',
    wallet: 'wallet-a',
    amountUsdc: '5000',
    expiresAt: LATER,
    now: NOW,
    capUsdc: '100000',
    chainDebt,
  })
  assert.equal(accepted.ok, true)
})

test('expired reservations are not counted', async () => {
  const store = createNopalLoopStore({ storage: slowStorage() })
  await store.reserveBorrow({ id: 'stale', wallet: 'w', amountUsdc: '9000', expiresAt: NOW + 1, now: NOW })
  assert.equal((await store.liveReservations(NOW + 2)).length, 0)
  const result = await store.reserveBorrow({
    id: 'fresh',
    wallet: 'w',
    amountUsdc: '5000',
    expiresAt: LATER,
    now: NOW + 2,
    capUsdc: '10000',
  })
  assert.equal(result.ok, true)
})

test('releaseReservation removes a reservation once', async () => {
  const store = createNopalLoopStore({ storage: slowStorage() })
  await store.reserveBorrow({ id: 'r1', wallet: 'w', amountUsdc: '1', expiresAt: LATER, now: NOW })
  assert.equal(await store.releaseReservation('r1', NOW), true)
  assert.equal(await store.releaseReservation('r1', NOW), false)
  assert.equal((await store.liveReservations(NOW)).length, 0)
})

test('a corrupt file is an error, not an empty store', async () => {
  const store = createNopalLoopStore({ storage: slowStorage('{not json') })
  await assert.rejects(store.trackedObligations(), /not valid JSON/)
})

test('valid JSON of the wrong shape is an error, and a write over it is never made', async () => {
  for (const text of ['[]', '"store"', 'null', '{"obligations":{}}', '{"reservations":"x"}', '{"sequences":[]}']) {
    const storage = slowStorage(text)
    const store = createNopalLoopStore({ storage })
    await assert.rejects(store.recordStep({ wallet: 'w', step: { kind: 'k' }, now: NOW }), /nOPAL loop store/, text)
    await assert.rejects(store.liveReservations(NOW), /nOPAL loop store/, text)
    assert.equal(storage.files(), text, `${text} is left as it was`)
  }
})

test('absent fields read as empty; a store with only some fields is still valid', async () => {
  const store = createNopalLoopStore({ storage: slowStorage('{"version":1}') })
  assert.deepEqual(await store.trackedObligations(), [])
  assert.equal(await store.sequence('w'), null)
})

test('invalid arguments are refused before anything is written', async () => {
  const storage = slowStorage()
  const store = createNopalLoopStore({ storage })
  await assert.rejects(store.recordStep({ wallet: 'w', step: { signature: 'x' } }), /Invalid step/)
  await assert.rejects(
    store.reserveBorrow({ id: 'x', wallet: 'w', amountUsdc: '0', expiresAt: LATER, now: NOW }),
    /must be positive/,
  )
  assert.equal(storage.files(), null)
})

test('state survives a restart through DATA_DIR', async () => {
  const first = createNopalLoopStore()
  await first.recordStep({ wallet: 'w', step: { kind: 'nopal-round', signature: 'sig' }, now: NOW })
  await first.reserveBorrow({ id: 'r', wallet: 'w', amountUsdc: '3', expiresAt: LATER, now: NOW })
  const second = createNopalLoopStore() // a new store instance reads the file back
  assert.equal((await second.sequence('w')).steps[0].signature, 'sig')
  assert.equal((await second.liveReservations(NOW))[0].id, 'r')
  const onDisk = JSON.parse(readFileSync(join(process.env.DATA_DIR, 'nopal-loop/sequences.json'), 'utf8'))
  assert.equal(onDisk.reservations.length, 1)
  assert.equal(typeof nopalLoopStore.recordStep, 'function')
})

test('setPending guards (review round 2): an unwind-bound write is refused inside the queue when the sequence is not a running unwind or has moved on; nothing is written', async () => {
  const wallet = 'w-guard'
  const pending = { signature: 'P1', intentId: 'I1', step: 'withdraw', record: {}, blockhash: 'B', sentAt: NOW }
  const unwind = {
    wallet,
    kind: 'unwind',
    createdAt: NOW,
    plan: { rounds: [], roundCount: 0 },
    steps: [{ kind: 'withdraw', signature: 'W1', recordedAt: NOW }],
    pending: null,
  }
  const store = createNopalLoopStore({
    storage: slowStorage(
      JSON.stringify({ version: 1, obligations: [], reservations: [], sequences: { [wallet]: unwind } }),
    ),
  })
  const refused = async (args, reason) => {
    const result = await store.setPending({ wallet, pending, now: NOW, ...args })
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.equal(result.reason, reason)
    assert.equal((await store.sequence(wallet)).pending, null, 'nothing written')
  }
  await refused({ requireUnwind: true, expectUnwind: { createdAt: NOW, stepCount: 0 } }, 'nopal-step-changed')
  await refused({ requireUnwind: true, expectUnwind: { createdAt: NOW + 1, stepCount: 1 } }, 'nopal-step-changed')
  await store.stopSequence({ wallet, now: NOW })
  await refused({ requireUnwind: true, expectUnwind: { createdAt: NOW, stepCount: 1 } }, 'nopal-sequence-inconsistent')
  // A stopped unwind is not running; a plain write (no guard) is the old behaviour and still lands.
  const plain = await store.setPending({ wallet, pending, now: NOW })
  assert.equal(plain.ok, true)
  await store.clearPending({ wallet, now: NOW })

  const running = createNopalLoopStore({
    storage: slowStorage(
      JSON.stringify({ version: 1, obligations: [], reservations: [], sequences: { [wallet]: unwind } }),
    ),
  })
  const matched = await running.setPending({
    wallet,
    pending,
    now: NOW,
    requireUnwind: true,
    expectUnwind: { createdAt: NOW, stepCount: 1 },
  })
  assert.equal(matched.ok, true, 'the running unwind with the step count and sequence it was built over is written')
})
