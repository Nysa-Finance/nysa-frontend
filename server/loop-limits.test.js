import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LOOPS, TOKENS, loopByMarket, loopMarket } from '../shared/config.js'
import {
  envApy,
  loopCapError,
  loopCollateralPrice,
  loopMaxFunding,
  overLoopCap,
  priceYieldOf,
  readPriceYields,
} from './loop-limits.js'

const NOW_S = 1_800_000_000
const DAY_S = 86_400
const NOPAL = loopByMarket('sol-nopal-usdc')
const OTHER_PRICE_YIELD = LOOPS.find((loop) => loop.priceYield && loop.market !== NOPAL.market)
const reserveOf = (loop) => loopMarket(loop).reserves[loop.collateral]

const points = (days, step = 0.0003) =>
  Array.from({ length: days }, (_, i) => ({ ts: NOW_S - (days - i) * DAY_S, price: 1 + i * step }))
const historyOf = (loop, pts) => ({ tokens: { [reserveOf(loop)]: { points: pts } } })

test('LOOP_MAX_FUNDING: unset, empty, zero or not a number means no cap; a positive value is the cap', () => {
  assert.equal(loopMaxFunding({}), null)
  assert.equal(loopMaxFunding({ LOOP_MAX_FUNDING: '' }), null)
  assert.equal(loopMaxFunding({ LOOP_MAX_FUNDING: '0' }), null)
  assert.equal(loopMaxFunding({ LOOP_MAX_FUNDING: 'lots' }), null)
  assert.equal(loopMaxFunding({ LOOP_MAX_FUNDING: '500' }), 500)
})

test('the cap message is the route message', () => {
  assert.equal(loopCapError(500), 'Loops are capped at $500 during the beta.')
})

test('overLoopCap compares the dollar value of the amount at the price, and never binds without a cap', () => {
  assert.equal(overLoopCap({ amount: '1000', price: 1.12, maxFunding: 500 }), true)
  assert.equal(overLoopCap({ amount: '400', price: 1.12, maxFunding: 500 }), false)
  assert.equal(overLoopCap({ amount: '1000000', price: 1.12, maxFunding: null }), false)
})

test('the collateral price is the snapshot price when positive, else the configured price', () => {
  const snapshot = { reserves: { 'sol-nopal-usdc': { 'svm-nopal': { price: 1.2 } } } }
  assert.equal(loopCollateralPrice('sol-nopal-usdc', 'svm-nopal', snapshot), 1.2)
  assert.equal(loopCollateralPrice('sol-nopal-usdc', 'svm-nopal', null), TOKENS['svm-nopal'].price)
  assert.equal(
    loopCollateralPrice('sol-nopal-usdc', 'svm-nopal', {
      reserves: { 'sol-nopal-usdc': { 'svm-nopal': { price: 0 } } },
    }),
    TOKENS['svm-nopal'].price,
  )
})

test('<TOKEN>_APY is the env fallback, read from the env passed in', () => {
  assert.deepEqual(envApy(NOPAL, { NOPAL_APY: '11.07' }), { apy: 11.07, source: 'env' })
  assert.equal(envApy(NOPAL, { NOPAL_APY: 'x' }), null)
  assert.equal(envApy(NOPAL, {}), null)
})

test('a price yield is measured after a week of prices and falls back to the env before that', () => {
  const measured = priceYieldOf(NOPAL, historyOf(NOPAL, points(40)), { NOPAL_APY: '1' })
  assert.equal(measured.source, 'price')
  assert.ok(measured.apy > 0)
  const short = priceYieldOf(NOPAL, historyOf(NOPAL, points(3)), { NOPAL_APY: '11.07' })
  assert.deepEqual(short, { apy: 11.07, source: 'env' })
  assert.equal(priceYieldOf(NOPAL, historyOf(NOPAL, points(3)), {}), null)
  assert.equal(priceYieldOf(NOPAL, null, {}), null)
})

test('readPriceYields keys every priceYield loop by market and throws on an unreadable history', async () => {
  const yields = await readPriceYields(LOOPS, {
    env: { NOPAL_APY: '11.07' },
    readFile: async () => JSON.stringify(historyOf(NOPAL, points(40))),
  })
  assert.equal(yields.get(NOPAL.market).source, 'price')
  if (OTHER_PRICE_YIELD) assert.ok(yields.has(OTHER_PRICE_YIELD.market), 'every priceYield loop has an entry')
  assert.ok(!yields.has('sol-no-such-market'))
  await assert.rejects(readPriceYields(LOOPS, { readFile: async () => '{not json' }), SyntaxError)
  const none = await readPriceYields(LOOPS, { env: {}, readFile: async () => null })
  assert.equal(none.get(NOPAL.market), null)
})
