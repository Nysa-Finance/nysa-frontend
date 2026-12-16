import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerError } from './routes/plume.js'
import { TransactionIntentError } from './tx-intent.js'

const ROUNDS = 'Could not prepare the nOPAL round; nothing was sent to your wallet.'
const GET_NOPAL = 'Could not prepare Get nOPAL; nothing was sent to your wallet.'

// A response as the route writes it: the status and the JSON body.
function answer(error, options) {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(text) {
      this.body = JSON.parse(text)
    },
  }
  answerError(res, error, options)
  return res
}

test('an expired transaction intent is nopal-intent-expired (409) on the rounds routes (SHOULD-FIX 3)', () => {
  const res = answer(new TransactionIntentError('Transaction intent quote has expired.'), { rounds: true })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.reason, 'nopal-intent-expired')
})

test('an intent that is invalid for another reason is nopal-intent-invalid (400), never the expiry code', () => {
  const res = answer(new TransactionIntentError('Invalid wallet for transaction intent.'), { rounds: true })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.reason, 'nopal-intent-invalid')
})

test('an unexpected error on a rounds route says the round was not prepared, not Get nOPAL (SHOULD-FIX 3)', () => {
  const res = answer(new Error('unexpected'), { rounds: true })
  // explain() appends a reference code to the fallback text, so the text is a prefix.
  assert.ok(res.body.error.startsWith(ROUNDS), res.body.error)
  assert.ok(!res.body.error.includes('Get nOPAL'))
  assert.equal(res.body.reason, undefined)
})

test('an unexpected error on the Get nOPAL routes keeps the Get nOPAL text', () => {
  const res = answer(new Error('unexpected'), { rounds: false })
  assert.ok(res.body.error.startsWith(GET_NOPAL), res.body.error)
})

// Review round 2: the intent mapping is route-aware. The Get nOPAL routes keep their existing answer for the same error.
test('an expired intent on the Get nOPAL routes gets no nopal-intent reason and keeps the Get nOPAL wording', () => {
  const res = answer(new TransactionIntentError('Transaction intent quote has expired.'), { rounds: false })
  assert.notEqual(res.body.reason, 'nopal-intent-expired')
  assert.notEqual(res.body.reason, 'nopal-intent-invalid')
  assert.ok(res.body.error.startsWith(GET_NOPAL), res.body.error)
  assert.ok(!res.body.error.includes('step expired'))
})

// The market snapshot is still loading at startup: 503 with the loading message on every Plume route, not a generic 502.
const LOADING = 'Market data is still loading. Try again in a few seconds.'

test('a market still loading at startup answers 503 with the loading message on the rounds routes', () => {
  const res = answer(new Error('Market data is still loading, try again in a few seconds'), { rounds: true })
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.error, LOADING)
  assert.ok(!res.body.error.includes('Could not prepare'), 'not the generic failure text')
})

test('a market still loading answers 503 on the Get nOPAL routes too', () => {
  const res = answer(new Error('Vault data is still loading, try again in a few seconds'), { rounds: false })
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.error, LOADING)
})

console.log('plume answer-error mapping ok')
