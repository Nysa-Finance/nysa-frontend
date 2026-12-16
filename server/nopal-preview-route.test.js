import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'

// Beta wallets are read from LOOP_WALLETS when the loop module loads, so it is set before the routes are imported.
const BETA = '11111111111111111111111111111112'
const OUTSIDER = '11111111111111111111111111111113'
process.env.LOOP_WALLETS = BETA
delete process.env.PLUME_NEST_API
delete process.env.NOPAL_LOOP_MAX_DEBT
const { plumeRoutes } = await import('./routes/plume.js')

let ip = 0
const nextIp = () => `203.0.113.${100 + ++ip}`

// A request as the server sees it: a JSON body, the Cloudflare headers, and no socket to read from.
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

async function call(opts) {
  const match = plumeRoutes
    .map(([method, pattern, handler]) => ({ method, handler, params: opts.path.split('?')[0].match(pattern) }))
    .find((route) => route.params && route.method === (opts.method ?? 'POST'))
  assert.ok(match, `no route for ${opts.path}`)
  const res = response()
  await match.handler(request(opts), res, match.params.slice(1))
  return res
}

// Sanctions screening must be ready, or every route fails closed first: load a stub list, as plume-routes.test.js does.
const entry = (addr) => `<id><idType>Digital Currency Address - SOL</idType><idNumber>${addr}</idNumber></id>`
const sdn = Array.from({ length: 151 }, (_, i) => entry(`Filler${i}`)).join('\n')
const realFetch = globalThis.fetch
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<sdnList>${sdn}</sdnList>` })
const { refreshSanctions } = await import('./screening.js')
await refreshSanctions()

// Every outbound request is counted: a refused preview must not reach Plume's Nest API or the chain.
let outbound = 0
globalThis.fetch = async (...args) => {
  outbound++
  return realFetch(...args)
}
test.after(() => {
  globalThis.fetch = realFetch
})

const preview = (opts) => call({ path: '/api/nopal-loop/preview', ...opts })

test('a Plume-restricted country is refused with PLUME_GEO_REFUSED before any outbound call (NFR-03, AC-01.4)', async () => {
  process.env.PLUME_NEST_API = 'https://nest.test/v1'
  const before = outbound
  const res = await preview({ body: { wallet: BETA, fundingAmount: '1000', leverage: 3 }, country: 'US' })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().geoBlocked, true)
  assert.equal(res.json().reason, 'plume-geo')
  assert.match(res.json().error, /Plume/)
  assert.equal(outbound, before, 'no request left the server')
  delete process.env.PLUME_NEST_API
})

test('only beta wallets get the round plan; a wallet outside LOOP_WALLETS is a 403', async () => {
  process.env.PLUME_NEST_API = 'https://nest.test/v1'
  const before = outbound
  const res = await preview({ body: { wallet: OUTSIDER, fundingAmount: '1000', leverage: 3 } })
  assert.equal(res.statusCode, 403)
  assert.deepEqual(
    res.json(),
    { error: 'Loop is not available for this wallet yet.' },
    'the loop wording, not Get nOPAL',
  )
  assert.equal(outbound, before)
  delete process.env.PLUME_NEST_API
})

test('bad input is a 400 from the route, not a generic 500 (D13)', async () => {
  process.env.PLUME_NEST_API = 'https://nest.test/v1'
  const before = outbound
  const badWallet = await preview({ body: { wallet: 'not-an-address', fundingAmount: '1000', leverage: 3 } })
  assert.equal(badWallet.statusCode, 400)
  const numeric = await preview({ body: { wallet: BETA, fundingAmount: 1000, leverage: 3 } })
  assert.equal(numeric.statusCode, 400)
  assert.match(numeric.json().error, /Invalid nOPAL amount/)
  const negative = await preview({ body: { wallet: BETA, fundingAmount: '-5', leverage: 3 } })
  assert.equal(negative.statusCode, 400)
  const badAck = await preview({ body: { wallet: BETA, fundingAmount: '1', leverage: 3, acknowledged: 'yes' } })
  assert.equal(badAck.statusCode, 400)
  const noBody = await preview({ body: { wallet: BETA, fundingAmount: '1', leverage: 1 } })
  assert.equal(noBody.statusCode, 400)
  assert.match(noBody.json().error, /Invalid leverage/)
  assert.equal(outbound, before, 'nothing reached Nest for bad input')
  delete process.env.PLUME_NEST_API
})

test('with PLUME_NEST_API unset the preview answers 503 plume-unavailable before any read (D7)', async () => {
  const before = outbound
  const res = await preview({ body: { wallet: BETA, fundingAmount: '1000', leverage: 3 } })
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().reason, 'plume-unavailable')
  assert.equal(outbound, before)
})

test('an invalid NOPAL_LOOP_MAX_DEBT is a 503 with its setting reason, not a silent default', async () => {
  process.env.PLUME_NEST_API = 'https://nest.test/v1'
  process.env.NOPAL_LOOP_MAX_DEBT = 'lots'
  const before = outbound
  const res = await preview({ body: { wallet: BETA, fundingAmount: '1000', leverage: 3 } })
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().reason, 'nopal-setting')
  assert.match(res.json().error, /NOPAL_LOOP_MAX_DEBT/)
  assert.doesNotMatch(res.json().error, /lots/, 'the value the operator set is not echoed')
  assert.equal(outbound, before)
  delete process.env.NOPAL_LOOP_MAX_DEBT
  delete process.env.PLUME_NEST_API
})

test('the preview route answers 429 after 20 requests in a minute from one IP (D12)', async () => {
  const client = nextIp()
  const statuses = []
  for (let i = 0; i < 21; i++) {
    const res = await preview({ body: { wallet: OUTSIDER, fundingAmount: '1000', leverage: 3 }, client })
    statuses.push(res.statusCode)
  }
  assert.equal(statuses[19], 403, 'the 20th request is still served (refused as non-beta)')
  assert.equal(statuses[20], 429, 'the 21st request is over the limit')
})
