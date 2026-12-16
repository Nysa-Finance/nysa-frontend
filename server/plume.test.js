import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  address,
  generateKeyPair,
  getAddressEncoder,
  getAddressFromPublicKey,
  getTransactionEncoder,
  getTransactionDecoder,
  signBytes,
} from '@solana/kit'
import {
  PLUME_PROGRAMS,
  PlumeApiError,
  PlumeRefusedError,
  PlumeUnavailableError,
  buildMint,
  checkPlumeTransaction,
  createPlumeBudget,
  decodeNestTransaction,
  mapStatus,
  quoteAsyncRedeem,
  quoteMint,
  quoteRedeem,
  statusBySignature,
  checkCctpRecipient,
  verifyPlumeTransaction,
  verifyWalletDeltas,
} from './plume.js'

const fixture = (name) => JSON.parse(readFileSync(new URL(`../tests/fixtures/${name}`, import.meta.url), 'utf8'))
const NEST = 'https://nest.example/v1'
const env = { PLUME_NEST_API: NEST }
const SLUG = 'nest-opal-vault'
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const CCTP = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe'
const NOPAL_OFT = 'ChEfPd3RzLeYiRwp1K9evimmaFSd6DV1S4Mv5q5Aj1th'
const MINT = fixture('plume-nest-mint-build.json')
const REDEEM = fixture('plume-nest-redeem-build.json')
const ASYNC_REDEEM = fixture('plume-nest-async-redeem-build.json')
const BRACKETS = fixture('plume-nest-minimum-brackets.json')

// Answers every call with the captured HTTP status and body, and records the calls.
function fakeFetch({ httpStatus = 200, body = {} } = {}) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(body), { status: httpStatus, headers: { 'Content-Type': 'application/json' } })
  }
  fn.calls = calls
  return fn
}
const fromFixture = (name) => {
  const f = fixture(name)
  return fakeFetch({ httpStatus: f.httpStatus, body: f.body })
}

async function rejectsWith(promise, reason) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.reason, reason, error.message)
    return true
  })
}

test('PLUME_PROGRAMS are per kind: mint has the three programs of the captured mint; redeems have Compute Budget and the nOPAL OFT', () => {
  assert.deepEqual([...PLUME_PROGRAMS.mint].sort(), [ATA, CCTP, COMPUTE_BUDGET].sort())
  assert.deepEqual([...PLUME_PROGRAMS.redeem].sort(), [COMPUTE_BUDGET, NOPAL_OFT].sort())
  assert.deepEqual([...PLUME_PROGRAMS['async-redeem']].sort(), [COMPUTE_BUDGET, NOPAL_OFT].sort())
  assert.equal(Object.isFrozen(PLUME_PROGRAMS), true)
})

test('captured minimums and fee rounding: 1 base unit refused, 10 accepted; CCTP fees are ceil of 1 bp (mint) and 2 bps (redeem)', async () => {
  const at = (list, key, value) => list.find((r) => r.request.body[key] === value)
  const refused = at(BRACKETS.mintFast, 'rawAmountUsdc', '1')
  assert.equal(refused.httpStatus, 400)
  await assert.rejects(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1' },
      { env, fetch: fakeFetch({ httpStatus: refused.httpStatus, body: refused.body }) },
    ),
    (error) => error instanceof PlumeApiError && error.status === 400,
  )
  const mint10 = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '10' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.mintFast, 'rawAmountUsdc', '10').body }) },
  )
  assert.equal(mint10.cctpFeeAmount, '1')
  const mint2 = at(BRACKETS.mintFastExtra, 'rawAmountUsdc', '2')
  await assert.rejects(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '2' },
      { env, fetch: fakeFetch({ httpStatus: mint2.httpStatus, body: mint2.body }) },
    ),
    (error) => error instanceof PlumeApiError && error.status === 400,
  )
  const mint5 = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '5' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.mintFastExtra, 'rawAmountUsdc', '5').body }) },
  )
  assert.equal(mint5.cctpFeeAmount, '1')
  const standard2 = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '2', finality: 'standard' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.mintStandardExtra, 'rawAmountUsdc', '2').body }) },
  )
  assert.equal(standard2.netDepositAmount, '2')
  const mint1m = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '1000000' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.mintFast, 'rawAmountUsdc', '1000000').body }) },
  )
  assert.equal(mint1m.cctpFeeAmount, '100')

  const redeemRefused = at(BRACKETS.redeemInstant, 'rawAmountNestToken', '1')
  await assert.rejects(
    quoteRedeem(
      { slug: SLUG, rawAmountNestToken: '1' },
      { env, fetch: fakeFetch({ httpStatus: redeemRefused.httpStatus, body: redeemRefused.body }) },
    ),
    (error) => error instanceof PlumeApiError && error.status === 400,
  )
  const redeem1000 = await quoteRedeem(
    { slug: SLUG, rawAmountNestToken: '1000' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.redeemInstant, 'rawAmountNestToken', '1000').body }) },
  )
  assert.equal(redeem1000.instant, true)
  assert.equal(redeem1000.cctpFeeAmount, '1')
  const redeem1m = await quoteRedeem(
    { slug: SLUG, rawAmountNestToken: '1000000' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.redeemInstant, 'rawAmountNestToken', '1000000').body }) },
  )
  assert.equal(redeem1m.cctpFeeAmount, '225')
  assert.equal(redeem1m.feeAmount, '1687')
  const async1000 = await quoteAsyncRedeem(
    { slug: SLUG, rawAmountNestToken: '1000' },
    { env, fetch: fakeFetch({ body: at(BRACKETS.asyncQuote, 'rawAmountNestToken', '1000').body }) },
  )
  assert.equal(async1000.feeAmount, '0')
  assert.equal(async1000.cctpFeeAmount, '1')
})

test('the captured redeem and standard redeem builds pass their own kind, fee payer = the throwaway owner, no pre-signers', async () => {
  for (const [kind, f] of [
    ['redeem', REDEEM],
    ['async-redeem', ASYNC_REDEEM],
  ]) {
    const tx = await checkPlumeTransaction(kind, f.body.data.txBase64, { wallet: f.request.body.owner })
    assert.equal(tx.feePayer, f.request.body.owner)
    assert.equal(tx.signers.length, 1, 'only the fee-payer slot')
    assert.deepEqual(tx.programs, [COMPUTE_BUDGET, COMPUTE_BUDGET, NOPAL_OFT])
  }
})

test('a redeem is refused for the mint kind and a mint for the redeem kinds, both as plume-program', async () => {
  await rejectsWith(
    checkPlumeTransaction('mint', REDEEM.body.data.txBase64, { wallet: REDEEM.request.body.owner }),
    'plume-program',
  )
  await rejectsWith(
    checkPlumeTransaction('redeem', MINT.body.data.txBase64, { wallet: MINT.request.body.receiver }),
    'plume-program',
  )
  await rejectsWith(
    checkPlumeTransaction('async-redeem', MINT.body.data.txBase64, { wallet: MINT.request.body.receiver }),
    'plume-program',
  )
})

test('an unknown transaction kind fails closed with a TypeError, including prototype names', async () => {
  await assert.rejects(
    checkPlumeTransaction('swap', MINT.body.data.txBase64, { wallet: MINT.request.body.receiver }),
    TypeError,
  )
  await assert.rejects(
    checkPlumeTransaction('constructor', REDEEM.body.data.txBase64, { wallet: REDEEM.request.body.owner }),
    TypeError,
  )
  await assert.rejects(
    checkPlumeTransaction(undefined, REDEEM.body.data.txBase64, { wallet: REDEEM.request.body.owner }),
    TypeError,
  )
})

test('mint quote parses the captured fast and standard quotes', async () => {
  const fast = fixture('plume-nest-mint-quote.json').body.data
  const got = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '10000000' },
    { env, fetch: fromFixture('plume-nest-mint-quote.json') },
  )
  assert.equal(got.rawAmountUsdc, '10000000')
  assert.equal(got.cctpFeeAmount, fast.cctpFeeAmount)
  assert.equal(got.shareAmount, fast.shareAmount)
  assert.equal(got.rate, fast.rate)
  assert.equal(got.rateDecimals, 6)
  assert.equal(got.finality, 'fast')
  const standard = await quoteMint(
    { slug: SLUG, rawAmountUsdc: '10000000', finality: 'standard' },
    { env, fetch: fromFixture('plume-nest-mint-quote-standard.json') },
  )
  assert.equal(standard.finality, 'standard')
})

test('instant redeem reports the buffer when the quote is refused, and a fee when it is granted', async () => {
  const refused = await quoteRedeem(
    { slug: SLUG, rawAmountNestToken: '100000000000' },
    { env, fetch: fromFixture('plume-nest-redeem-quote-insufficient.json') },
  )
  const message = fixture('plume-nest-redeem-quote-insufficient.json').body.error
  assert.deepEqual(refused, { instant: false, availableBaseUnits: /available (\d+)/.exec(message)[1] })

  const granted = await quoteRedeem(
    { slug: SLUG, rawAmountNestToken: '1000000000' },
    { env, fetch: fromFixture('plume-nest-redeem-quote.json') },
  )
  const data = fixture('plume-nest-redeem-quote.json').body.data
  assert.equal(granted.instant, true)
  assert.equal(granted.feeAmount, data.feeAmount)
  assert.equal(granted.cctpFeeAmount, data.cctpFeeAmount)
  assert.equal(granted.ratePpm, 1500)
})

test('standard redeem quote parses', async () => {
  const got = await quoteAsyncRedeem(
    { slug: SLUG, rawAmountNestToken: '1000000000' },
    { env, fetch: fromFixture('plume-nest-async-redeem-quote.json') },
  )
  assert.equal(got.feeAmount, '0')
  assert.equal(got.fulfillmentTimeHours, 24)
})

test('decodes the captured mint transaction: fee payer, Plume slots, programs and lookup table', () => {
  const build = fixture('plume-nest-mint-build.json')
  const tx = decodeNestTransaction(build.body.data.txBase64)
  assert.equal(tx.feePayer, build.request.body.receiver)
  assert.equal(tx.signers.length, 3)
  assert.equal(tx.signers[0].signature, null, 'fee-payer slot is empty until the wallet signs')
  assert.ok(tx.signers[1].signature && tx.signers[2].signature, 'both Plume slots are pre-signed')
  assert.deepEqual(tx.programs, [COMPUTE_BUDGET, COMPUTE_BUDGET, ATA, CCTP])
  assert.equal(tx.lookupTables.length, 1)
  assert.equal(tx.lookupTables[0].address, '2Hd1BW1xK5wPZB8zKm9Diu9zvadZJSpK47QyP6CbedM6')
})

test('checkPlumeTransaction accepts the captured mint with the right wallet', async () => {
  const tx = await checkPlumeTransaction('mint', MINT.body.data.txBase64, { wallet: MINT.request.body.receiver })
  assert.equal(tx.feePayer, MINT.request.body.receiver)
})

test('refusals: foreign fee payer, one changed message byte, one corrupted extra pre-signature', async () => {
  const txBase64 = MINT.body.data.txBase64
  const wallet = MINT.request.body.receiver
  const stranger = 'So11111111111111111111111111111111111111112'

  await rejectsWith(checkPlumeTransaction('mint', txBase64, { wallet: stranger }), 'plume-fee-payer')
  await rejectsWith(checkPlumeTransaction('redeem', REDEEM.body.data.txBase64, { wallet: stranger }), 'plume-fee-payer')

  const wire = Uint8Array.from(Buffer.from(txBase64, 'base64'))
  wire[wire.length - 1] ^= 0x01 // last byte of the message: CCTP instruction data
  const tampered = Buffer.from(wire).toString('base64')
  await rejectsWith(checkPlumeTransaction('mint', tampered, { wallet }), 'plume-signature')

  // Signature slot 1 (bytes 65..128 of the wire): the first Plume pre-signer. One flipped bit must be refused.
  const slot = Uint8Array.from(Buffer.from(txBase64, 'base64'))
  slot[1 + 64 + 10] ^= 0x01
  await rejectsWith(checkPlumeTransaction('mint', Buffer.from(slot).toString('base64'), { wallet }), 'plume-signature')
})

test('a fetch that never answers rejects with PlumeUnavailableError inside the timeout', async () => {
  const hang = (url, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted'))),
    )
  const started = Date.now()
  await assert.rejects(
    quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch: hang, timeoutMs: 30 }),
    (error) => error instanceof PlumeUnavailableError && error.reason === 'plume-unavailable',
  )
  assert.ok(Date.now() - started < 2000)
})

test('an aborted caller signal aborts the Nest fetch and is not reported as Plume unavailable', async () => {
  const controller = new AbortController()
  const hang = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  const pending = quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch: hang, signal: controller.signal })
  controller.abort(new Error('client went away'))
  await assert.rejects(
    pending,
    (error) => !(error instanceof PlumeUnavailableError) && error.message === 'client went away',
  )
})

test('the call budget refuses the 61st call in a minute without calling Nest', async () => {
  let clock = 0
  const budget = createPlumeBudget({ perMinute: 60, now: () => clock })
  const fetch = fromFixture('plume-nest-mint-quote.json')
  for (let i = 0; i < 60; i++) await quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch, budget })
  await rejectsWith(quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch, budget }), 'plume-busy')
  assert.equal(fetch.calls.length, 60)
  clock = 61_000
  await quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch, budget })
  assert.equal(fetch.calls.length, 61)
})

test('with PLUME_NEST_API unset every client call rejects as plume-unavailable and nothing is fetched', async () => {
  const fetch = fakeFetch()
  await rejectsWith(quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env: {}, fetch }), 'plume-unavailable')
  await rejectsWith(quoteRedeem({ slug: SLUG, rawAmountNestToken: '1000000' }, { env: {}, fetch }), 'plume-unavailable')
  await rejectsWith(statusBySignature('mint', '1'.repeat(88), { env: {}, fetch }), 'plume-unavailable')
  assert.equal(fetch.calls.length, 0)
})

test('status mapping: completed, refunded and failed are their own states; anything else is pending', () => {
  assert.equal(mapStatus({ overallStatus: 'completed' }), 'completed')
  assert.equal(mapStatus({ overallStatus: 'refunded' }), 'refunded')
  assert.equal(mapStatus({ overallStatus: 'failed' }), 'failed')
  assert.equal(mapStatus({ overallStatus: 'in_progress' }), 'pending')
  assert.equal(mapStatus({ overallStatus: 'something-new' }), 'pending')
  assert.equal(mapStatus({}), 'pending')
  assert.equal(mapStatus(null), 'pending')
})

test('status by signature: an unknown signature is pending (404), a refunded one reports refunded', async () => {
  const sig = '1'.repeat(88)
  const notFound = await statusBySignature('mint', sig, {
    env,
    fetch: fromFixture('plume-nest-mint-status-not-found.json'),
  })
  assert.deepEqual(notFound, { status: 'pending', notFound: true, overallStatus: null, progress: null })
  const updateNotFound = await statusBySignature('update', sig, {
    env,
    fetch: fromFixture('plume-nest-update-status-not-found.json'),
  })
  assert.deepEqual(updateNotFound, { status: 'pending', notFound: true, overallStatus: null, progress: null })

  const refunded = await statusBySignature('redeem', sig, {
    env,
    fetch: fakeFetch({ body: { data: { overallStatus: 'refunded', progress: '2/2' } } }),
  })
  assert.equal(refunded.status, 'refunded')
  assert.equal(refunded.notFound, false)
  assert.equal(refunded.progress, '2/2')
})

test('status by signature rejects malformed signatures before any call', async () => {
  const fetch = fakeFetch()
  await assert.rejects(statusBySignature('mint', 'not-a-signature', { env, fetch }), TypeError)
  await assert.rejects(statusBySignature('bogus', '1'.repeat(88), { env, fetch }), TypeError)
  assert.equal(fetch.calls.length, 0)
})

test('an upstream 5xx is plume-unavailable; a 400 without a usable body is an API error', async () => {
  await rejectsWith(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1000000' },
      { env, fetch: fakeFetch({ httpStatus: 503, body: { error: 'down' } }) },
    ),
    'plume-unavailable',
  )
  await assert.rejects(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1000000' },
      { env, fetch: fakeFetch({ httpStatus: 400, body: { error: 'bad' } }) },
    ),
    (error) => error instanceof PlumeApiError && error.status === 400,
  )
})

test('a response without a usable data envelope is refused as plume-schema', async () => {
  await rejectsWith(
    quoteMint({ slug: SLUG, rawAmountUsdc: '1000000' }, { env, fetch: fakeFetch({ body: {} }) }),
    'plume-schema',
  )
  await rejectsWith(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1000000' },
      { env, fetch: fakeFetch({ body: { data: { rawAmountUsdc: 'x' } } }) },
    ),
    'plume-schema',
  )
})

test('a build request sends the wallet as receiver and skips simulation by default', async () => {
  const fetch = fromFixture('plume-nest-mint-build.json')
  const build = fixture('plume-nest-mint-build.json')
  const got = await buildMint(
    { slug: SLUG, rawAmountUsdc: '10000000', receiver: build.request.body.receiver },
    { env, fetch },
  )
  assert.equal(got.txBase64, build.body.data.txBase64)
  const sent = JSON.parse(fetch.calls[0].init.body)
  assert.equal(sent.skipSimulation, true)
  assert.equal(sent.receiver, build.request.body.receiver)
  assert.equal(sent.feePayer, undefined)
})

test('checkPlumeTransaction refuses a transaction that does not decode', async () => {
  await assert.rejects(
    checkPlumeTransaction('mint', 'AAAA', { wallet: 'x' }),
    (error) => error instanceof PlumeRefusedError || error.reason === 'plume-schema',
  )
})

test("Plume HTTP 429 is plume-busy (the same reason as Nysa's own call budget); 5xx stays plume-unavailable", async () => {
  await rejectsWith(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1000000' },
      { env, fetch: fakeFetch({ httpStatus: 429, body: { error: 'slow down' } }) },
    ),
    'plume-busy',
  )
  await rejectsWith(
    quoteMint(
      { slug: SLUG, rawAmountUsdc: '1000000' },
      { env, fetch: fakeFetch({ httpStatus: 502, body: { error: 'bad gateway' } }) },
    ),
    'plume-unavailable',
  )
})

test('a malformed shareTokenAddress is refused as plume-schema, not as a SolanaError from the address check', async () => {
  const body = structuredClone(fixture('plume-nest-mint-quote.json').body)
  body.data.shareTokenAddress = 'not-a-solana-address!'
  await rejectsWith(
    quoteMint({ slug: SLUG, rawAmountUsdc: '10000000' }, { env, fetch: fakeFetch({ body }) }),
    'plume-schema',
  )
})

test('transaction codecs round-trip the captured mint transaction', () => {
  const build = fixture('plume-nest-mint-build.json')
  const bytes = Uint8Array.from(Buffer.from(build.body.data.txBase64, 'base64'))
  const decoded = getTransactionDecoder().decode(bytes)
  const encoded = getTransactionEncoder().encode(decoded)
  assert.deepEqual(Buffer.from(encoded).toString('base64'), build.body.data.txBase64)
})

test('PLUME_PROGRAMS is read-only at run time: a Set taken from it can be edited without changing the policy', () => {
  const mint = PLUME_PROGRAMS.mint
  mint.add('ATTACKER111111111111111111111111111111111')
  mint.delete(CIRCLE_CCTP)
  assert.equal(PLUME_PROGRAMS.mint.has('ATTACKER111111111111111111111111111111111'), false)
  assert.equal(PLUME_PROGRAMS.mint.has(CIRCLE_CCTP), true)
  assert.throws(() => {
    PLUME_PROGRAMS.mint = new Set()
  })
  assert.equal(Object.hasOwn(PLUME_PROGRAMS, 'constructor'), false)
})

// The redeem fixture has no Plume pre-signers, so its fee payer can be replaced by a key of ours and signed: this is a
// transaction as the wallet returns it, which is what the relay re-checks.
async function walletSignedRedeem() {
  const keys = await generateKeyPair()
  const wallet = await getAddressFromPublicKey(keys.publicKey)
  const decoded = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(REDEEM.body.data.txBase64, 'base64')))
  const enc = getAddressEncoder()
  const from = enc.encode(address(REDEEM.request.body.owner))
  const to = enc.encode(wallet)
  const messageBytes = Uint8Array.from(decoded.messageBytes)
  const at = findBytes(messageBytes, from)
  assert.ok(at >= 0, 'the fee payer key appears in the message')
  messageBytes.set(to, at)
  const signature = await signBytes(keys.privateKey, messageBytes)
  const wire = getTransactionEncoder().encode({ messageBytes, signatures: { [wallet]: signature } })
  return { wallet, tx: Buffer.from(wire).toString('base64') }
}
function findBytes(haystack, needle) {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((byte, j) => haystack[i + j] === byte)) return i
  }
  return -1
}
const CIRCLE_CCTP = CCTP

test('the relay re-check: a wallet-signed redeem passes with walletSigned; unsigned or altered is refused as plume-signature', async () => {
  const { wallet, tx } = await walletSignedRedeem()
  const checked = await checkPlumeTransaction('redeem', tx, { wallet, walletSigned: true })
  assert.equal(checked.feePayer, wallet)

  await rejectsWith(checkPlumeTransaction('redeem', tx, { wallet }), 'plume-signature') // the build check: the slot must be empty

  const wire = Uint8Array.from(Buffer.from(tx, 'base64'))
  wire[1 + 10] ^= 0x01 // one bit of the wallet signature
  await rejectsWith(
    checkPlumeTransaction('redeem', Buffer.from(wire).toString('base64'), { wallet, walletSigned: true }),
    'plume-signature',
  )

  const unsigned = getTransactionEncoder().encode({
    messageBytes: getTransactionDecoder().decode(Uint8Array.from(Buffer.from(tx, 'base64'))).messageBytes,
    signatures: { [wallet]: null },
  })
  await rejectsWith(
    checkPlumeTransaction('redeem', Buffer.from(unsigned).toString('base64'), { wallet, walletSigned: true }),
    'plume-signature',
  )
})

test('verifyWalletDeltas: the expected USDC and nOPAL moves match exactly; anything else is a reason', () => {
  const expected = [
    { mint: USDC_MINT, deltaBaseUnits: '-9999000' },
    { mint: NOPAL_MINT, deltaBaseUnits: '8886317' },
  ]
  assert.equal(
    verifyWalletDeltas(
      [
        { account: 'a', mint: USDC_MINT, deltaBaseUnits: '-9999000' },
        { account: 'b', mint: NOPAL_MINT, deltaBaseUnits: '8886317' },
      ],
      expected,
    ),
    null,
  )
  assert.match(
    verifyWalletDeltas(
      [
        { account: 'a', mint: USDC_MINT, deltaBaseUnits: '-10000000' },
        { account: 'b', mint: NOPAL_MINT, deltaBaseUnits: '8886317' },
      ],
      expected,
    ),
    /does not match/,
  )
  assert.match(
    verifyWalletDeltas([{ account: 'c', mint: 'Other', deltaBaseUnits: '5' }], expected),
    /does not match/,
    'an unlisted mint that moves is refused',
  )
  assert.match(verifyWalletDeltas([{ account: 'a', mint: USDC_MINT, deltaBaseUnits: '1.5' }], []), /invalid/)
})

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const NOPAL_MINT = 'GArhnnDj3GYhmQeApKVXaRv4TQFwhPcs3SNF6FXsTeXq'

test('verifyPlumeTransaction: a simulation whose USDC moves by more than quoted is plume-delta, and a matching one passes', async () => {
  const wallet = MINT.request.body.receiver
  const tokenAccounts = [
    { account: 'walletUsdc', mint: USDC_MINT },
    { account: 'walletNopal', mint: NOPAL_MINT },
  ]
  const expected = [
    { mint: USDC_MINT, deltaBaseUnits: '-9999000' },
    { mint: NOPAL_MINT, deltaBaseUnits: '8886317' },
  ]
  const simulateWith = (usdcDelta) => {
    const calls = []
    const simulate = async (input) => {
      calls.push(input)
      return {
        tokenDeltas: [
          { account: 'walletUsdc', mint: USDC_MINT, deltaBaseUnits: usdcDelta },
          { account: 'walletNopal', mint: NOPAL_MINT, deltaBaseUnits: '8886317' },
        ],
      }
    }
    simulate.calls = calls
    return simulate
  }

  const greedy = simulateWith('-10000000')
  await rejectsWith(
    verifyPlumeTransaction('mint', MINT.body.data.txBase64, { wallet, tokenAccounts, expected, simulate: greedy }),
    'plume-delta',
  )
  assert.equal(greedy.calls.length, 1, 'the simulation ran once, against the transaction as built')

  const honest = simulateWith('-9999000')
  const result = await verifyPlumeTransaction('mint', MINT.body.data.txBase64, {
    wallet,
    tokenAccounts,
    expected,
    simulate: honest,
  })
  assert.equal(result.tokenDeltas.length, 2)
  await assert.rejects(
    verifyPlumeTransaction('mint', MINT.body.data.txBase64, { wallet, tokenAccounts, expected }),
    TypeError,
    'a simulate function is required',
  )
})

// mintRecipient and destinationCaller are pinned to Plume's composer (program-evidence.md): the same 20-byte EVM address,
// left-padded, appears in exactly those two fields of the captured mint. Replacing either one is refused.
test('the CCTP mint recipient and destination caller are pinned to the Plume composer', () => {
  const receiver = MINT.request.body.receiver
  const raw = Buffer.from(MINT.body.data.txBase64, 'base64')
  const composer = Buffer.from('7de01896d36bea9cf072ac64e41685418941d8be', 'hex')
  const first = raw.indexOf(composer)
  const second = raw.indexOf(composer, first + 1)
  assert.notEqual(first, -1)
  assert.notEqual(second, -1, 'the composer address appears twice: mintRecipient and destinationCaller')
  assert.equal(raw.indexOf(composer, second + 1), -1, 'and nowhere else')
  for (const at of [first, second]) {
    const forged = Buffer.from(raw)
    forged.fill(0x11, at, at + composer.length)
    assert.throws(
      () => checkCctpRecipient(forged.toString('base64'), receiver),
      (error) => error instanceof PlumeRefusedError && error.reason === 'plume-delta',
      'a forged mintRecipient or destinationCaller is refused',
    )
  }
})

test('the CCTP recipient: the captured mint pays its receiver, and no other wallet', () => {
  const receiver = MINT.request.body.receiver
  assert.equal(checkCctpRecipient(MINT.body.data.txBase64, receiver), true)
  assert.throws(
    () => checkCctpRecipient(MINT.body.data.txBase64, REDEEM.request.body.owner),
    (error) => error instanceof PlumeRefusedError && error.reason === 'plume-delta',
  )
})
