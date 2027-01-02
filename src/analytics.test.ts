import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { failureCause } from './analytics.ts'
import { refusedByUser } from './report.ts'
import { chainError } from '../server/errors.ts'

const require = createRequire(import.meta.url)
const KLEND = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD'
const klend = require('@kamino-finance/klend-sdk/dist/@codegen/klend/errors/index.js')

// The server's own sentence for a Kamino error, so rewording one without its cause fails here.
const kamino = (name: string) => {
  for (let code = 6000; code < 6400; code++)
    if (klend.fromCode(code)?.name === name)
      return chainError([`Program ${KLEND} failed: custom program error: 0x${code.toString(16)}`])
  throw new Error(`Kamino has no error called ${name}`)
}

test('server messages keep their cause', () => {
  const causes = {
    InsufficientLiquidity: 'liquidity',
    BorrowingAboveUtilizationRateDisabled: 'market-cap',
    BorrowLimitExceeded: 'market-cap',
    DepositLimitExceeded: 'market-cap',
    WorseLtvBlocked: 'loan-limit',
    WorseLtvThanUnhealthyLtv: 'loan-limit',
    MaximumWithdrawValueZero: 'loan-limit',
    WithdrawTooSmall: 'amount',
    BorrowTooSmall: 'amount',
    GlobalEmergencyMode: 'paused',
    PriceTooOld: 'price',
    ReserveStale: 'price',
  }
  for (const [name, cause] of Object.entries(causes)) assert.equal(failureCause(kamino(name)), cause, name)
  assert.equal(failureCause(chainError([], 'InsufficientFundsForFee')), 'sol')
  assert.equal(failureCause(chainError([], 'BlockhashNotFound')), 'network')
  assert.equal(failureCause(chainError(['Program log: Error: insufficient funds'])), 'balance')
})

test('loop, wallet and unknown messages', () => {
  const is = (cause: string, message: string) => assert.equal(failureCause(new Error(message)), cause, message)
  is('liquidity', 'Closing this loop returns 30,000 USDY, and this market has only 12 USDY available right now.')
  is('loan-limit', "At this leverage the loan would pass Kamino's 80% LTV limit once swap costs are counted.")
  is('price', 'Loop preview expired. Build a fresh preview.')
  is('setup', 'Initialize the one-time Kamino UserMetadata account before opening a loop.')
  is('wallet', 'The connected wallet changed before signing.')
  is('network', 'Transaction 5abc was not confirmed within 90s')
  is('other', 'Something new')
})

test('only the user says no: a server answer never counts as a refusal', () => {
  assert.ok(refusedByUser(new Error('User rejected the request.')))
  assert.ok(refusedByUser('Request rejected in the wallet'))
  assert.ok(!refusedByUser(Object.assign(new Error('Transaction rejected by the network'), { status: 400 })))
})
