import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'

// Beta wallets are read from LOOP_WALLETS when the loop module loads, so it is set before the routes are imported.
const BETA = '11111111111111111111111111111112'
const OUTSIDER = '11111111111111111111111111111113'
process.env.LOOP_WALLETS = BETA
delete process.env.PLUME_NEST_API
const { plumeRoutes, plumeIntentCount, plumeIntentStore, preSendRefusal, nopalSeams } =
  await import('./routes/plume.js')

const MINT_SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW'
let ip = 0
const nextIp = () => `203.0.113.${++ip}`

// A request as the server sees it: a JSON body (when given), the Cloudflare headers, and no socket to read from.
function request({ method = 'POST', path, body, country, client = nextIp() }) {
  const req = Readable.from(body == null ? [] : [JSON.stringify(body)])
  req.method = method
  req.url = path
  req.headers = {
    'content-type': 'application/json',
    'cf-connecting-ip': client,
    ...(country ? { 'cf-ipcountry': country } : {}),
  }
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    // The stream methods request-signal.js subscribes to (a real ServerResponse has them).
    once() {},
    off() {},
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(text) {
      this.body = text
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

// Runs the route for `method path`, as main.js does, and returns the response.
async function call(opts) {
  const match = plumeRoutes
    .map(([method, pattern, handler]) => ({ method, handler, params: opts.path.split('?')[0].match(pattern) }))
    .find((route) => route.params && route.method === (opts.method ?? 'POST'))
  assert.ok(match, `no route for ${opts.path}`)
  const res = response()
  await match.handler(request(opts), res, match.params.slice(1))
  return res
}

// Sanctions screening must be ready, or every route fails closed first: load a stub list, as relay.test.js does.
const entry = (addr) => `<id><idType>Digital Currency Address - SOL</idType><idNumber>${addr}</idNumber></id>`
const sdn = Array.from({ length: 151 }, (_, i) => entry(`Filler${i}`)).join('\n')
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<sdnList>${sdn}</sdnList>` })
const { refreshSanctions } = await import('./screening.js')
await refreshSanctions()

const realFetch = globalThis.fetch
let nestCalls = 0
globalThis.fetch = async (...args) => {
  nestCalls++
  return realFetch(...args)
}
test.after(() => {
  globalThis.fetch = realFetch
})

test('a Plume-restricted country is refused before any Nest call (NFR-03, AC-07.2)', async () => {
  const before = nestCalls
  for (const path of ['/api/plume/mint/quote', '/api/plume/mint/build']) {
    const res = await call({
      path,
      body: { wallet: BETA, amountUsdc: '10', signing: 'single' },
      country: 'SG',
    })
    assert.equal(res.statusCode, 403, path)
    assert.equal(res.json().geoBlocked, true)
    assert.equal(res.json().reason, 'plume-geo')
    assert.match(res.json().error, /Singapore/)
  }
  const send = await call({ path: '/api/plume/send', body: { wallet: BETA, groupId: 'g', mint: {} }, country: 'US' })
  assert.equal(send.statusCode, 403)
  assert.equal(nestCalls, before, 'no request reached Nest')
})

test('with PLUME_NEST_API unset, quotes and builds answer 503 plume-unavailable from a real request (D7)', async () => {
  const before = nestCalls
  const quote = await call({ path: '/api/plume/mint/quote', body: { wallet: BETA, amountUsdc: '10' } })
  assert.equal(quote.statusCode, 503)
  assert.equal(quote.json().reason, 'plume-unavailable')

  const build = await call({
    path: '/api/plume/mint/build',
    body: { wallet: BETA, amountUsdc: '10', signing: 'single' },
  })
  assert.equal(build.statusCode, 503)
  assert.equal(build.json().reason, 'plume-unavailable')

  const status = await call({
    method: 'GET',
    path: `/api/plume/status/${MINT_SIG}`,
    body: null,
    client: nextIp(),
  })
  assert.equal(status.statusCode, 403, 'status without a beta wallet is refused before the call')
  const statusBeta = await call({
    method: 'GET',
    path: `/api/plume/status/${MINT_SIG}?wallet=${BETA}`,
    body: null,
  })
  assert.equal(statusBeta.statusCode, 503)
  assert.equal(statusBeta.json().reason, 'plume-unavailable')
  assert.equal(nestCalls, before, 'nothing was fetched while Plume is off')
})

test('only beta wallets get Get nOPAL; an invalid wallet is a 400', async () => {
  const outsider = await call({ path: '/api/plume/mint/quote', body: { wallet: OUTSIDER, amountUsdc: '10' } })
  assert.equal(outsider.statusCode, 403)
  assert.deepEqual(outsider.json(), { error: 'Get nOPAL is not available for this wallet yet.' })
  const invalid = await call({ path: '/api/plume/mint/quote', body: { wallet: 'not-an-address', amountUsdc: '10' } })
  assert.equal(invalid.statusCode, 400)
})

test('every new route answers 429 after its limit in a minute (D12)', async () => {
  const limits = [
    ['/api/plume/mint/quote', 'POST', 20, { wallet: OUTSIDER, amountUsdc: '10' }],
    ['/api/plume/mint/build', 'POST', 8, { wallet: OUTSIDER, amountUsdc: '10', signing: 'single' }],
    ['/api/plume/send', 'POST', 8, { wallet: OUTSIDER, groupId: 'x', mint: {} }],
    [`/api/plume/status/${MINT_SIG}`, 'GET', 60, null],
    ['/api/plume/available', 'GET', 60, null],
  ]
  for (const [path, method, limit, body] of limits) {
    const client = nextIp()
    for (let i = 0; i < limit; i++) {
      const res = await call({ method, path, body, client })
      assert.notEqual(res.statusCode, 429, `${path} call ${i + 1} of ${limit}`)
    }
    const over = await call({ method, path, body, client })
    assert.equal(over.statusCode, 429, `${path} call ${limit + 1}`)
  }
})

test('a send for a group this server did not build is refused, not relayed (409)', async () => {
  process.env.PLUME_NEST_API = 'https://nest.example/v1' // the kill switch is checked first; this needs Plume configured
  try {
    const res = await call({
      path: '/api/plume/send',
      body: { wallet: BETA, groupId: 'not-a-group', mint: { tx: 'AA==', intentId: 'x' }, fee: null },
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().reason, undefined, 'a request lifecycle refusal is not a Plume API reason (D13)')
  } finally {
    delete process.env.PLUME_NEST_API
  }
})

// The quote's success path, with Nest answered from the captured quote fixture: the amounts the panel shows are strings.
test('a quote answers with the formatted amounts the panel shows (Nest answered from the captured fixture)', async () => {
  const fixture = JSON.parse(
    (await import('node:fs')).readFileSync(
      new URL('../tests/fixtures/plume-nest-mint-quote.json', import.meta.url),
      'utf8',
    ),
  )
  const saved = globalThis.fetch
  // Fee off: the fee account is read from the RPC, which these tests do not have. The fee leg has its own tests.
  process.env.PLUME_NEST_API = 'https://nest.example/v1'
  process.env.PLUME_FEE_BPS = '0'
  globalThis.fetch = async (url) => {
    if (!String(url).includes('/solana/nest/mint/quote')) return saved(url)
    return { ok: true, status: 200, text: async () => JSON.stringify(fixture.body) }
  }
  try {
    const res = await call({ path: '/api/plume/mint/quote', body: { wallet: BETA, amountUsdc: '10' } })
    assert.equal(res.statusCode, 200, res.body)
    const q = res.json()
    assert.equal(q.mintUsdc, '10')
    assert.equal(typeof q.expectedNopalFormatted, 'string')
    assert.match(q.expectedNopalFormatted, /^\d+(\.\d+)?$/)
    assert.match(q.plumeFees.cctpUsdc, /^\d+(\.\d+)?$/)
    assert.match(q.plumeFees.vaultUsdc, /^\d+(\.\d+)?$/)
    assert.equal(q.feeBps, 0)
    assert.equal(q.readOnly, true)
  } finally {
    globalThis.fetch = saved
    delete process.env.PLUME_NEST_API
    delete process.env.PLUME_FEE_BPS
  }
})

test('the availability route says whether Plume is on, and nothing else (D7)', async () => {
  delete process.env.PLUME_NEST_API
  const off = await call({ method: 'GET', path: '/api/plume/available', body: null })
  assert.equal(off.statusCode, 200)
  assert.deepEqual(off.json(), { available: false })
  process.env.PLUME_NEST_API = 'https://nest.example/v1'
  try {
    const on = await call({ method: 'GET', path: '/api/plume/available', body: null })
    assert.deepEqual(on.json(), { available: true })
    assert.equal(JSON.stringify(on.json()).includes('nest.example'), false, 'the URL is not returned')
  } finally {
    delete process.env.PLUME_NEST_API
  }
})

// A Nest call that times out (AbortSignal.timeout's TimeoutError): the build answers 503 plume-unavailable, and no intent
// is issued, so nothing can be signed or relayed for it (AC-07.2, NFR-02).
test('a Nest timeout on a build answers 503 plume-unavailable and issues no intent', async () => {
  const saved = globalThis.fetch
  process.env.PLUME_NEST_API = 'https://nest.example/v1'
  process.env.PLUME_FEE_BPS = '0'
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/solana/nest/')) return saved(url, init)
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  }
  try {
    const before = plumeIntentCount()
    const res = await call({
      path: '/api/plume/mint/build',
      body: { wallet: BETA, amountUsdc: '10', signing: 'single' },
    })
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().reason, 'plume-unavailable')
    assert.equal(res.json().groupId, undefined)
    assert.equal(plumeIntentCount(), before, 'no intent was created')
  } finally {
    globalThis.fetch = saved
    delete process.env.PLUME_NEST_API
    delete process.env.PLUME_FEE_BPS
  }
})

// Polls of one mint within the cache window share one Nest call (the server-wide budget is 60 a minute).
test('status polls for one mint within 5 seconds make one Nest call', async () => {
  const saved = globalThis.fetch
  const hits = []
  process.env.PLUME_NEST_API = 'https://nest.example/v1'
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/solana/mint-status/')) return saved(url, init)
    hits.push(String(url))
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { overallStatus: 'pending' } }) }
  }
  try {
    for (let i = 0; i < 3; i++) {
      const res = await call({ method: 'GET', path: `/api/plume/status/${MINT_SIG}?wallet=${BETA}`, body: null })
      assert.equal(res.statusCode, 200, res.body)
      assert.equal(res.json().status, 'pending')
    }
    assert.equal(hits.length, 1)
  } finally {
    globalThis.fetch = saved
    delete process.env.PLUME_NEST_API
  }
})

// /send checks before the mint leaves (D6, D10): an expired blockhash on either transaction stops the send, and a refused
// fee stops it too (the relay checks on the signed fee). Nothing is relayed on a refusal.
test('before the mint is sent, an expired blockhash or a refused fee stops the send', async () => {
  const mint = { tx: 'mint-tx' }
  const fee = { tx: 'fee-tx', intentId: 'fee-intent' }
  const landableBy = (valid) => async (tx) => valid.includes(tx)
  const calls = []
  const relayFee = (refusal) => async (f) => (calls.push(f.tx), refusal)

  const noMint = await preSendRefusal(
    { mint, fee, wallet: BETA },
    { landable: landableBy([]), relayFee: relayFee(null) },
  )
  assert.deepEqual(noMint, { status: 409, error: 'This Get nOPAL request expired. Start it again.' })
  assert.deepEqual(calls, [], 'a dead mint: the fee is not even checked')

  const noFee = await preSendRefusal(
    { mint, fee, wallet: BETA },
    { landable: landableBy(['mint-tx']), relayFee: relayFee(null) },
  )
  assert.equal(noFee.status, 409, 'a dead fee blockhash stops the mint too: the fee would be lost')
  assert.deepEqual(calls, [])

  const refused = await preSendRefusal(
    { mint, fee, wallet: BETA },
    { landable: landableBy(['mint-tx', 'fee-tx']), relayFee: relayFee('Transaction intent is invalid.') },
  )
  assert.deepEqual(refused, { status: 400, error: 'Transaction intent is invalid.' })
  assert.deepEqual(calls, ['fee-tx'])

  calls.length = 0
  const ok = await preSendRefusal(
    { mint, fee, wallet: BETA },
    { landable: landableBy(['mint-tx', 'fee-tx']), relayFee: relayFee(null) },
  )
  assert.equal(ok, null)
  assert.deepEqual(calls, ['fee-tx'], 'the signed fee is checked and its intent consumed before the mint goes')

  calls.length = 0
  const noFeeAtAll = await preSendRefusal(
    { mint, fee: null, wallet: BETA },
    { landable: landableBy(['mint-tx']), relayFee: relayFee(null) },
  )
  assert.equal(noFeeAtAll, null)
  assert.deepEqual(calls, [], 'a 0 bps mint has no fee to check')
})

test('the unwind redemption is refused at the send route from Singapore (plume-geo, before any Nest call); repay is not (GAP-N07)', async () => {
  const { transactionMessageBytesFromBase64 } = await import('./tx-intent.js')
  const tx = JSON.parse(
    readFileSync(new URL('../tests/fixtures/plume-nest-async-redeem-build.json', import.meta.url), 'utf8'),
  ).body.data.txBase64
  const issue = (step) =>
    plumeIntentStore.issue({
      wallet: BETA,
      messageBytes: transactionMessageBytesFromBase64(tx),
      metadata: {
        kind: step.startsWith('redeem') ? 'plume-async-redeem' : 'nopal-round',
        mode: 'unwind',
        groupId: 'unwind-route-test',
        step,
        round: 1,
        amountBaseUnits: '1',
        stepCount: 1,
        record: {},
      },
      expiresAt: Date.now() + 45_000,
    }).id
  const before = nestCalls
  const redeemId = issue('redeem-standard')
  const refused = await call({
    path: '/api/nopal-loop/send',
    body: { wallet: BETA, intentId: redeemId, tx },
    country: 'SG',
  })
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().reason, 'plume-geo')
  assert.equal(nestCalls, before, 'the refused redemption reached no Nest call')
  const repay = await call({
    path: '/api/nopal-loop/send',
    body: { wallet: BETA, intentId: issue('repay'), tx },
    country: 'SG',
  })
  assert.notEqual(repay.json().reason, 'plume-geo', 'the repay step is not geo-gated')
})

test('the next route: a lever from Singapore is refused at the gate (plume-geo) before the step; an unwind is not refused there, the step decides (GAP-N07)', async () => {
  const seen = []
  const saved = nopalSeams.next
  nopalSeams.next = async (args) => {
    seen.push(args)
    return { step: 'done', rounds: 0 }
  }
  try {
    const lever = await call({ path: '/api/nopal-loop/next', body: { wallet: BETA, mode: 'lever' }, country: 'SG' })
    assert.equal(lever.statusCode, 403)
    assert.equal(lever.json().reason, 'plume-geo')
    assert.equal(seen.length, 0, 'the refused lever reached no step')
    const unwind = await call({ path: '/api/nopal-loop/next', body: { wallet: BETA, mode: 'unwind' }, country: 'SG' })
    assert.equal(unwind.statusCode, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].mode, 'unwind')
    assert.equal(
      seen[0].plumeBlocked,
      true,
      'the step is told the wallet is restricted, and refuses its Plume steps itself',
    )
    const repayFromBalance = await call({
      path: '/api/nopal-loop/next',
      body: { wallet: BETA, mode: 'close' },
      country: 'SG',
    })
    assert.equal(repayFromBalance.statusCode, 200, 'close (repay from balance) is not geo-gated')
  } finally {
    nopalSeams.next = saved
  }
})

test('the unwind round withdraw is refused at the send route like its build (review round 2): plume-geo from Singapore, plume-unavailable with the kill switch; withdraw-rest and repay stay open', async () => {
  const { transactionMessageBytesFromBase64 } = await import('./tx-intent.js')
  const tx = JSON.parse(
    readFileSync(new URL('../tests/fixtures/plume-nest-async-redeem-build.json', import.meta.url), 'utf8'),
  ).body.data.txBase64
  const issue = (step) =>
    plumeIntentStore.issue({
      wallet: BETA,
      messageBytes: transactionMessageBytesFromBase64(tx),
      metadata: {
        kind: 'nopal-round',
        mode: 'unwind',
        groupId: 'unwind-withdraw-route',
        step,
        round: 1,
        amountBaseUnits: '1',
        stepCount: 0,
        record: {},
      },
      expiresAt: Date.now() + 45_000,
    }).id
  const before = nestCalls
  const geo = await call({
    path: '/api/nopal-loop/send',
    body: { wallet: BETA, intentId: issue('withdraw'), tx },
    country: 'SG',
  })
  assert.equal(geo.statusCode, 403)
  assert.equal(geo.json().reason, 'plume-geo')
  const off = await call({ path: '/api/nopal-loop/send', body: { wallet: BETA, intentId: issue('withdraw'), tx } })
  assert.equal(off.statusCode, 503, 'PLUME_NEST_API is unset in this file')
  assert.equal(off.json().reason, 'plume-unavailable')
  assert.equal(nestCalls, before, 'the refused round withdraw reached no Nest call')
  for (const step of ['withdraw-rest', 'repay']) {
    const open = await call({
      path: '/api/nopal-loop/send',
      body: { wallet: BETA, intentId: issue(step), tx },
      country: 'SG',
    })
    assert.notEqual(open.json().reason, 'plume-geo', `${step} is not geo-gated`)
    assert.notEqual(open.json().reason, 'plume-unavailable', `${step} needs no Plume`)
  }
})

// NFR-02: a client that disconnects while the quote is being fetched aborts the Nest call (runWithRequestAbortSignal).
test('NFR-02: a client that disconnects during the mint quote aborts the Nest fetch; without a disconnect the same quote completes', async () => {
  const fixture = JSON.parse(
    (await import('node:fs')).readFileSync(
      new URL('../tests/fixtures/plume-nest-mint-quote.json', import.meta.url),
      'utf8',
    ),
  )
  const saved = globalThis.fetch
  process.env.PLUME_NEST_API = 'https://nest.example/v1'
  process.env.PLUME_FEE_BPS = '0'
  const quoteRoute = plumeRoutes.find(([method, pattern]) => method === 'POST' && pattern.test('/api/plume/mint/quote'))
  const handler = quoteRoute[2]
  const seen = []
  let disconnect = null // the first request's stream, which the client drops while Nest is being asked
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/solana/nest/mint/quote')) return saved(url)
    seen.push(init.signal)
    if (seen.length === 1) disconnect.emit('aborted')
    if (init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    return { ok: true, status: 200, text: async () => JSON.stringify(fixture.body) }
  }
  try {
    const req1 = request({ path: '/api/plume/mint/quote', body: { wallet: BETA, amountUsdc: '10' } })
    disconnect = req1
    const res1 = response()
    await handler(req1, res1, [])
    assert.equal(seen.length, 1, 'Nest was asked once')
    assert.equal(seen[0].aborted, true, 'the disconnect reached the Nest fetch')
    assert.notEqual(res1.statusCode, 200, 'a disconnected client is not answered with a quote')

    const req2 = request({ path: '/api/plume/mint/quote', body: { wallet: BETA, amountUsdc: '10' } })
    const res2 = response()
    await handler(req2, res2, [])
    assert.equal(seen[1].aborted, false, 'a connected client leaves the Nest signal live')
    assert.equal(res2.statusCode, 200, res2.body)
  } finally {
    globalThis.fetch = saved
    delete process.env.PLUME_NEST_API
    delete process.env.PLUME_FEE_BPS
  }
})
