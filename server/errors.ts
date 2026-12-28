// One place that turns Solana / Kamino / swap failures into a sentence a user can act on. Every simulation, relay
// refusal, on-chain failure and unexpected server error goes through here, so a new feature gets readable errors for free.
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__INSTRUCTION_ERROR__PROGRAM_FAILED_TO_COMPLETE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_IN_USE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_ACCOUNT_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_BLOCK_COST_LIMIT,
} from '@solana/kit'

const require = createRequire(import.meta.url)
const klend = require('@kamino-finance/klend-sdk/dist/@codegen/klend/errors/index.js')
const kvault = require('@kamino-finance/klend-sdk/dist/@codegen/kvault/errors/index.js')
const farms = require('@kamino-finance/farms-sdk/dist/@codegen/farms/errors/farms.js')

const TRY_SMALLER = 'Try a smaller amount.'
const NO_SOL =
  'This wallet needs a little SOL for Solana network fees and new account rent: add about 0.01 SOL (0.05 before a first supply or borrow) and try again.'
const PRICES = "Kamino's price feed for this market is refreshing right now. Try again in a few seconds."
const SLIPPAGE =
  'The price moved more than your slippage allows while the transaction was in flight. Try again, or raise slippage slightly.'
const STALE = 'Market data moved while this was being prepared. Try again.'
const BALANCE =
  "Your wallet doesn't hold enough of this token for that amount (the balance may have changed). Try a smaller amount."

// Kamino Lend errors users actually hit, worded for them; every other code falls back to Kamino's own message.
const KLEND: Record<string, string> = {
  InsufficientLiquidity: "There isn't enough liquidity in this market for that amount right now.",
  BorrowingAboveUtilizationRateDisabled: `This market is at Kamino's borrowing limit right now, so it can't lend that much. Try a smaller amount or lower leverage.`,
  BorrowLimitExceeded: `This market has reached its total borrow cap. ${TRY_SMALLER}`,
  ElevationGroupBorrowLimitExceeded: `This market has reached its total borrow cap. ${TRY_SMALLER}`,
  DepositLimitExceeded: `This market has reached its deposit cap. ${TRY_SMALLER}`,
  WithdrawTooSmall: 'That withdrawal is too small for Kamino to process. Try a larger amount.',
  BorrowTooSmall: "That borrow is too small to cover Kamino's fees. Try a larger amount.",
  RepayTooSmall: 'That repayment is too small for Kamino to process. Try a larger amount.',
  NetValueRemainingTooSmall:
    'That would leave a position too small for Kamino to keep open. Withdraw or repay in full instead.',
  WorseLtvBlocked: `That would bring your loan closer to liquidation than Kamino allows. ${TRY_SMALLER}`,
  WorseLtvThanUnhealthyLtv: `That would make your loan liquidatable. ${TRY_SMALLER}`,
  MaximumWithdrawValueZero: 'Your loan needs all of this collateral right now. Repay some debt first.',
  ObligationHealthy: "This loan is healthy again (or was just liquidated), so it can't be liquidated right now.",
  GlobalEmergencyMode: 'Kamino has paused this market for safety. Try again later.',
  ReserveEmergencyMode: 'Kamino has paused this market for safety. Try again later.',
  ElevationGroupNewLoansDisabled: "Kamino isn't accepting new loans in this market right now.",
  ReserveStale: STALE,
  ObligationStale: STALE,
  PriceTooOld: PRICES,
  PriceTooDivergentFromTwap: PRICES,
  PriceNotValid: PRICES,
  PriceIsZero: PRICES,
  PriceConfidenceTooWide: PRICES,
  PriceIsBiggerThanHeuristic: PRICES,
  PriceIsLowerThanHeuristic: PRICES,
  NoPriceFound: PRICES,
}
// Numeric overrides kept from before (6011 is the withdraw-blocked-by-loan case).
const KLEND_CODES: Record<number, string> = {
  6011: `That's more than you can withdraw right now: your loan needs this collateral. ${TRY_SMALLER}`,
  6013: "That's above your borrow limit right now (prices and interest move every block). Try a slightly smaller amount.",
}

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)
const PROGRAMS: Record<string, (code: number) => string | null | undefined> = {
  KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD: (n) => {
    const e = klend.fromCode(n)
    return KLEND_CODES[n] ?? KLEND[e?.name] ?? (e && `Kamino refused this transaction: ${sentence(e.msg)}`)
  },
  KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd: (n) => {
    const e = kvault.fromCode(n)
    return e && `The Kamino vault refused this transaction: ${sentence(e.msg)}`
  },
  FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr: (n) => {
    const m = farms.getFarmsErrorMessage(n)
    return m && `Kamino rewards refused this transaction: ${sentence(m)}`
  },
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: (n) =>
    (
      ({
        6001: SLIPPAGE,
        6017: SLIPPAGE,
        6000: 'No swap route is available for this pair right now. Try again.',
      }) as Record<number, string>
    )[n],
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: (n) => (n === 1 ? BALANCE : null),
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: (n) => (n === 1 ? BALANCE : null),
}

// Runtime-level errors (no program ran, or the runtime stopped it).
const RUNTIME: Record<string, string> = {
  AccountNotFound: NO_SOL,
  InsufficientFundsForFee: NO_SOL,
  InsufficientFundsForRent: NO_SOL,
  BlockhashNotFound: 'The transaction expired before it reached the network. Try again.',
  AlreadyProcessed: 'This transaction was already processed.',
  AccountInUse: 'The network was busy with this account. Try again.',
  ComputationalBudgetExceeded: 'The transaction ran out of compute on the network. Try again.',
  ProgramFailedToComplete: 'The transaction ran out of compute on the network. Try again.',
  WouldExceedMaxAccountCostLimit: 'The network is congested right now. Try again in a few seconds.',
  WouldExceedMaxBlockCostLimit: 'The network is congested right now. Try again in a few seconds.',
}

// What an RPC reports for a failed transaction: a name, or an object such as { InstructionError: [index, reason] }.
type ChainError = any
type Logs = readonly string[] | null

const runtimeName = (err: ChainError): string => {
  if (typeof err === 'string') return err
  const ix = err?.InstructionError?.[1]
  return typeof ix === 'string' ? ix : Object.keys(err ?? {})[0]
}

// When the RPC refuses a send, @solana/kit takes the chain error out of the context and puts it in `cause`, as its own
// numeric code: back to the name the RPC used.
const KIT_NAMES: Record<number, string> = {
  [SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_IN_USE]: 'AccountInUse',
  [SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND]: 'AccountNotFound',
  [SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED]: 'AlreadyProcessed',
  [SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND]: 'BlockhashNotFound',
  [SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE]: 'InsufficientFundsForFee',
  [SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT]: 'InsufficientFundsForRent',
  [SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_ACCOUNT_COST_LIMIT]: 'WouldExceedMaxAccountCostLimit',
  [SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_BLOCK_COST_LIMIT]: 'WouldExceedMaxBlockCostLimit',
  [SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED]: 'ComputationalBudgetExceeded',
  [SOLANA_ERROR__INSTRUCTION_ERROR__PROGRAM_FAILED_TO_COMPLETE]: 'ProgramFailedToComplete',
}
export function chainErrorOf(error: any): ChainError {
  const own = error?.context?.err ?? error?.err
  if (own) return own
  const cause = error?.cause?.context
  if (cause?.__code === SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)
    return { InstructionError: [cause.index, { Custom: cause.code }] }
  return KIT_NAMES[cause?.__code] ?? null
}

// A failed Solana transaction or simulation → a user sentence, or null when nothing is recognized.
// The innermost failing program owns the error code: a failed CPI aborts the whole transaction, so outer programs
// only repeat it.
export function chainError(logs: Logs = [], err: ChainError = null): string | null {
  logs = Array.isArray(logs) ? logs : []
  if (logs.some((l) => /insufficient lamports/i.test(l))) return NO_SOL
  if (logs.some((l) => /exceeded CUs meter|computational budget exceeded/i.test(l)))
    return RUNTIME.ComputationalBudgetExceeded
  for (const line of logs) {
    const m = /^Program (\w+) failed: custom program error: 0x([0-9a-f]+)/i.exec(line)
    if (!m) continue
    const known = PROGRAMS[m[1]]?.(parseInt(m[2], 16))
    if (known) return known
    break
  }
  // Any Anchor program (Orca, Raydium, ...) logs its error name and message.
  const anchor = logs.find((l) => /AnchorError/.test(l))
  if (anchor) {
    if (/slippage|TooLittle|Subceeded|MinimumOut|minimum.*out|exceeds desired slippage/i.test(anchor)) return SLIPPAGE
    const msg = /Error Message: (.+?)\.?$/.exec(anchor)?.[1]
    if (msg) return `The transaction was refused on-chain: ${sentence(msg)}`
  }
  if (logs.some((l) => /Error: insufficient funds/i.test(l))) return BALANCE
  const custom = err?.InstructionError?.[1]?.Custom
  if (custom === 1 && logs.length === 0) return BALANCE // ponytail: no logs means no program id, assumes the token program; match the failing instruction index if another program misreads as "not enough balance"
  return RUNTIME[runtimeName(err)] ?? null
}

// Which program failed and with what, for the error log (tx-errors.ts). Same rule as above: the innermost one owns it.
export function chainFailure(logs: Logs = [], err: ChainError = null) {
  logs = Array.isArray(logs) ? logs : []
  const failed = logs
    .map((l) => /^Program (\w+) failed: (?:custom program error: 0x([0-9a-f]+))?/i.exec(l))
    .find(Boolean)
  const program = failed?.[1] ?? null
  const custom = failed?.[2] ? parseInt(failed[2], 16) : err?.InstructionError?.[1]?.Custom
  const code = custom == null ? null : Number(custom)
  const codegen: Record<string, typeof klend> = {
    KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD: klend,
    KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd: kvault,
  }
  const anchor = logs.map((l) => /Error Code: (\w+)/.exec(l)?.[1]).find(Boolean)
  const name = codegen[program!]?.fromCode(code)?.name ?? anchor ?? (code == null ? runtimeName(err) : null)
  return { program, code, name: name ?? null }
}

// Is a failed transaction worth a look? Limits, balances and prices are the user's or the market's; congestion is the
// network's. The rest is not explained by either, stale market data included: our builders refresh it themselves.
// Every transaction is simulated before signing, so one that lands and fails is only expected when the price moved.
const EXPECTED = new Set([
  NO_SOL,
  BALANCE,
  SLIPPAGE,
  ...Object.values(KLEND).filter((message) => message !== STALE),
  ...Object.values(KLEND_CODES),
])
const CONGESTION = new Set(
  [
    'BlockhashNotFound',
    'AlreadyProcessed',
    'AccountInUse',
    'WouldExceedMaxAccountCostLimit',
    'WouldExceedMaxBlockCostLimit',
  ].map((name) => RUNTIME[name]),
)
export function chainKind(
  logs?: Logs,
  err?: ChainError,
  { landed = false } = {},
): 'network' | 'expected' | 'investigate' {
  const message = chainError(logs, err)
  if (CONGESTION.has(message!)) return 'network'
  return (landed ? message === SLIPPAGE : EXPECTED.has(message!)) ? 'expected' : 'investigate'
}

// RPC / network hiccups: worth a "try again in a few seconds", never a scary error.
const TRANSIENT =
  /-3200[4579]|Block not available|\b429\b|Too Many Requests|rate.?limit|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|fetch failed|socket hang up|\b50[234]\b|Bad Gateway|Service Unavailable|blockhash not found|node is behind|Unable to complete request|temporarily unavailable|provider is busy/i
export const isTransient = (error: any) =>
  TRANSIENT.test(`${error?.message ?? ''} ${error?.context?.__code ?? ''} ${error?.cause?.message ?? ''}`)

// The last stop for an unexpected error: a readable reason when one is recognizable, otherwise a short reference the
// logs can be searched for. Details stay in the logs (RPC errors can carry provider info).
export function explain(
  error: any,
  scope: string,
  fallback: string,
  busy = 'The Solana network connection is busy right now. Try again in a few seconds.',
) {
  const chain = chainError(error?.context?.logs ?? error?.logs, chainErrorOf(error))
  if (chain) return { status: 409, error: chain }
  if (isTransient(error)) {
    console.warn(`[${scope}] transient`, error?.message)
    return { status: 503, error: busy }
  }
  const ref = randomBytes(3).toString('hex').toUpperCase()
  console.error(`[${scope}] ref ${ref}`, error)
  return { status: 502, error: `${fallback} (ref ${ref})`, ref }
}
