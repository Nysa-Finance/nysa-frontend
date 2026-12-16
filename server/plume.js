// Plume's Nest Solana API (nOPAL mint and redeem). Server-side only. Quotes and builds are unsigned: the wallet signs,
// and every Plume transaction is decoded and checked here (checkPlumeTransaction) before the wallet sees it.
// PLUME_NEST_API unset means every call rejects with plume-unavailable (the kill switch, spec FR-15).
import {
  address,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  verifySignature,
} from '@solana/kit'

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111' // Compute Budget
const ASSOCIATED_TOKEN = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL' // Associated Token Account
const CIRCLE_CCTP_V2 = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe' // Circle CCTP V2
const NOPAL_OFT = 'ChEfPd3RzLeYiRwp1K9evimmaFSd6DV1S4Mv5q5Aj1th' // nOPAL LayerZero OFT program (owns the OFT store)

// Top-level programs each Plume transaction kind may call. Fail closed: an unknown kind is refused. Evidence:
// program-evidence.md. Mint: the mint build of 2026-12-15 (4 instructions). Redeem and async-redeem: the redeem builds of
// the same day (3 instructions each: two Compute Budget, one nOPAL OFT). Read-only: each read returns a fresh Set, so a
// caller that edits the Set it got changes nothing here (the relay reads these at run time).
const PLUME_PROGRAM_IDS = Object.freeze({
  mint: Object.freeze([COMPUTE_BUDGET, ASSOCIATED_TOKEN, CIRCLE_CCTP_V2]),
  redeem: Object.freeze([COMPUTE_BUDGET, NOPAL_OFT]),
  'async-redeem': Object.freeze([COMPUTE_BUDGET, NOPAL_OFT]),
})
export const PLUME_PROGRAMS = Object.freeze({
  get mint() {
    return new Set(PLUME_PROGRAM_IDS.mint)
  },
  get redeem() {
    return new Set(PLUME_PROGRAM_IDS.redeem)
  },
  get 'async-redeem'() {
    return new Set(PLUME_PROGRAM_IDS['async-redeem'])
  },
})

// Server-wide cap on Nest calls (spec NFR-02). A request over the cap is refused, never queued.
export const NEST_CALL_BUDGET_PER_MINUTE = 60
export const NEST_TIMEOUT_MS = 15_000

const BASE58_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/
const DIGITS = /^\d+$/
const STATUS_PATH = { mint: 'mint-status', redeem: 'redeem-status', update: 'update-status' }

export class PlumeError extends Error {
  constructor(reason, message) {
    super(message ?? reason)
    this.name = 'PlumeError'
    this.reason = reason
  }
}

// Plume cannot be used right now: not configured, unreachable, timed out, or over the call budget.
export class PlumeUnavailableError extends PlumeError {
  constructor(message = 'Plume is unavailable right now.', reason = 'plume-unavailable') {
    super(reason, message)
    this.name = 'PlumeUnavailableError'
  }
}

// Plume answered with a 4xx (or with a body Nysa cannot read).
export class PlumeApiError extends PlumeError {
  constructor(status, message, body) {
    super('plume-api', message)
    this.name = 'PlumeApiError'
    this.status = status
    this.body = body
  }
}

// A Plume transaction failed one of Nysa's checks; the wallet never sees it.
export class PlumeRefusedError extends PlumeError {
  constructor(reason, message) {
    super(reason, message)
    this.name = 'PlumeRefusedError'
  }
}

// Sliding one-minute window over Nest calls. A process-wide default is used unless a test injects its own.
export function createPlumeBudget({ perMinute = NEST_CALL_BUDGET_PER_MINUTE, now = () => Date.now() } = {}) {
  const calls = []
  return {
    take() {
      const at = now()
      while (calls.length && at - calls[0] >= 60_000) calls.shift()
      if (calls.length >= perMinute)
        throw new PlumeUnavailableError('Plume is busy: too many Nest API calls this minute.', 'plume-busy')
      calls.push(at)
    },
  }
}
const serverBudget = createPlumeBudget()

// PLUME_NEST_API includes the version prefix, as the app's VITE_NEST_API_URL does: https://api.nest.credit/v1
export function nestBaseUrl(env = process.env) {
  const raw = String(env.PLUME_NEST_API ?? '').trim()
  if (!raw) throw new PlumeUnavailableError('Plume is not configured (PLUME_NEST_API is unset).')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new PlumeUnavailableError('PLUME_NEST_API is not a valid URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new PlumeUnavailableError('PLUME_NEST_API must be an http(s) URL.')
  return raw.replace(/\/+$/, '')
}

const schemaError = (field) => new PlumeError('plume-schema', `Plume response has no usable ${field}.`)
const baseUnits = (value, field) => {
  if (typeof value !== 'string' || !DIGITS.test(value)) throw schemaError(field)
  return value
}
const text = (value, field) => {
  if (typeof value !== 'string' || value.length === 0) throw schemaError(field)
  return value
}
const integer = (value, field) => {
  if (!Number.isSafeInteger(value) || value < 0) throw schemaError(field)
  return value
}
// A malformed address is a schema failure for Nysa, not a SolanaError from @solana/kit.
const solanaAddress = (value, field) => {
  try {
    return address(text(value, field))
  } catch {
    throw schemaError(field)
  }
}

// One Nest request: budget, base URL, timeout combined with the caller's signal, JSON in and out.
async function nest(method, path, { body, opts = {} } = {}) {
  const base = nestBaseUrl(opts.env ?? process.env)
  ;(opts.budget ?? serverBudget).take()
  const fetchImpl = opts.fetch ?? globalThis.fetch
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? NEST_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
  let response
  let raw
  try {
    response = await fetchImpl(`${base}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal,
    })
    raw = await response.text()
  } catch (error) {
    if (opts.signal?.aborted) throw error
    if (timeoutSignal.aborted || error?.name === 'TimeoutError')
      throw new PlumeUnavailableError('Plume did not answer in time.')
    throw new PlumeUnavailableError(`Plume request failed: ${error?.message ?? 'network error'}`)
  }
  let json = null
  try {
    json = raw ? JSON.parse(raw) : null
  } catch {
    json = null
  }
  if (!response.ok) {
    const message = typeof json?.error === 'string' ? json.error : `Plume answered HTTP ${response.status}.`
    // Plume rate-limited Nysa: busy, not down. Nysa's own budget uses the same reason.
    if (response.status === 429) throw new PlumeUnavailableError('Plume is busy right now.', 'plume-busy')
    if (response.status >= 500) throw new PlumeUnavailableError(message)
    throw new PlumeApiError(response.status, message, json)
  }
  if (!json || typeof json !== 'object' || !('data' in json)) throw schemaError('data envelope')
  return json.data
}

function parseMintQuote(d) {
  return {
    finality: text(d.finality, 'finality'),
    rawAmountUsdc: baseUnits(d.rawAmountUsdc, 'rawAmountUsdc'),
    cctpFeeAmount: baseUnits(d.cctpFeeAmount, 'cctpFeeAmount'),
    netDepositAmount: baseUnits(d.netDepositAmount, 'netDepositAmount'),
    vaultDepositFeeAmount: baseUnits(d.vaultDepositFeeAmount, 'vaultDepositFeeAmount'),
    shareAmount: baseUnits(d.shareAmount, 'shareAmount'),
    rate: baseUnits(d.rate, 'rate'),
    rateDecimals: integer(d.rateDecimals, 'rateDecimals'),
    shareDecimals: integer(d.shareDecimals, 'shareDecimals'),
    shareTokenAddress: solanaAddress(d.shareTokenAddress, 'shareTokenAddress'),
    composerAddress: text(d.composerAddress, 'composerAddress'),
    nestVaultAddress: text(d.nestVaultAddress, 'nestVaultAddress'),
    complianceVersion: text(d.complianceVersion, 'complianceVersion'),
  }
}

function parseRedeemQuote(d) {
  return {
    redemptionAsset: text(d.redemptionAsset, 'redemptionAsset'),
    shareAmount: baseUnits(d.shareAmount, 'shareAmount'),
    redemptionAmount: baseUnits(d.redemptionAmount, 'redemptionAmount'),
    feeAmount: baseUnits(d.feeAmount, 'feeAmount'),
    cctpFeeAmount: baseUnits(d.cctpFeeAmount, 'cctpFeeAmount'),
    netRedemptionAmount: baseUnits(d.netRedemptionAmount, 'netRedemptionAmount'),
    ratePpm: integer(d.fees?.ratePpm, 'fees.ratePpm'),
    nestVaultAddress: text(d.nestVaultAddress, 'nestVaultAddress'),
  }
}

function parseAsyncRedeemQuote(d) {
  return {
    redemptionAsset: text(d.redemptionAsset, 'redemptionAsset'),
    shareAmount: baseUnits(d.shareAmount, 'shareAmount'),
    redemptionAmount: baseUnits(d.redemptionAmount, 'redemptionAmount'),
    feeAmount: baseUnits(d.feeAmount, 'feeAmount'),
    cctpFeeAmount: baseUnits(d.cctpFeeAmount, 'cctpFeeAmount'),
    netRedemptionAmount: baseUnits(d.netRedemptionAmount, 'netRedemptionAmount'),
    fulfillmentTimeHours: integer(d.fulfillmentTimeHours, 'fulfillmentTimeHours'),
  }
}

function parseBuild(d) {
  return {
    txBase64: text(d.txBase64, 'txBase64'),
    transactionLifetime: d.transactionLifetime ?? null,
    complianceVersion: text(d.complianceVersion, 'complianceVersion'),
    composerAddress: text(d.composerAddress, 'composerAddress'),
  }
}

// Mint: USDC in, nOPAL out. `finality` is 'fast' (the app's Solana quote) or 'standard'.
export async function quoteMint({ slug, rawAmountUsdc, finality = 'fast' }, opts = {}) {
  const data = await nest('POST', '/solana/nest/mint/quote', {
    body: { nestVaultSlug: slug, rawAmountUsdc: baseUnits(String(rawAmountUsdc), 'amount'), finality },
    opts,
  })
  return parseMintQuote(data)
}

export async function buildMint(
  { slug, rawAmountUsdc, receiver, feePayer, finality = 'fast', skipSimulation = true },
  opts = {},
) {
  const body = {
    nestVaultSlug: slug,
    rawAmountUsdc: baseUnits(String(rawAmountUsdc), 'amount'),
    receiver: String(receiver),
    finality,
    skipSimulation,
    ...(feePayer ? { feePayer: String(feePayer) } : {}),
  }
  return parseBuild(await nest('POST', '/solana/nest/mint/build-tx', { body, opts }))
}

// Instant redeem. Returns { instant: false, availableBaseUnits } when the vault's instant buffer is too small.
export async function quoteRedeem({ slug, rawAmountNestToken }, opts = {}) {
  let data
  try {
    data = await nest('POST', '/solana/nest/redeem/quote', {
      body: { nestVaultSlug: slug, rawAmountNestToken: baseUnits(String(rawAmountNestToken), 'amount') },
      opts,
    })
  } catch (error) {
    const available = /Insufficient instant-redeem liquidity.*available (\d+)/.exec(error?.message ?? '')
    if (error instanceof PlumeApiError && error.body?.code === 'REDEMPTION_QUOTE_REJECTED' && available)
      return { instant: false, availableBaseUnits: available[1] }
    throw error
  }
  return { instant: true, ...parseRedeemQuote(data) }
}

export async function buildRedeem({ slug, rawAmountNestToken, owner, feePayer }, opts = {}) {
  const body = {
    nestVaultSlug: slug,
    rawAmountNestToken: baseUnits(String(rawAmountNestToken), 'amount'),
    owner: String(owner),
    ...(feePayer ? { feePayer: String(feePayer) } : {}),
  }
  return parseBuild(await nest('POST', '/solana/nest/redeem/build-tx', { body, opts }))
}

// Standard redeem (no fee, typically 1-4 days). The request transaction starts it; status is tracked by signature.
export async function quoteAsyncRedeem({ slug, rawAmountNestToken }, opts = {}) {
  const data = await nest('POST', '/solana/nest/async-redeem/quote', {
    body: { nestVaultSlug: slug, rawAmountNestToken: baseUnits(String(rawAmountNestToken), 'amount') },
    opts,
  })
  return parseAsyncRedeemQuote(data)
}

export async function buildAsyncRedeemRequest({ slug, rawAmountNestToken, owner, feePayer }, opts = {}) {
  const body = {
    nestVaultSlug: slug,
    rawAmountNestToken: baseUnits(String(rawAmountNestToken), 'amount'),
    owner: String(owner),
    ...(feePayer ? { feePayer: String(feePayer) } : {}),
  }
  return parseBuild(await nest('POST', '/solana/nest/async-redeem/request/build-tx', { body, opts }))
}

// overallStatus only: 'completed' is the single success state, and an unknown value stays 'pending'. The app bundle
// (app.plume.org, ovault-status chunk, read 2026-12-15) labels success/completed/fulfilled as success, failed/error as
// failure, and pending/in_progress/processing as in flight. Only 'failed' and 'refunded' are mapped here; 'fulfilled' and
// 'error' stay 'pending' (fail closed) until a live response shows them. 'refunded' is not in the bundle (UNVERIFIED).
export function mapStatus(data) {
  const overall = typeof data?.overallStatus === 'string' ? data.overallStatus : null
  if (overall === 'failed') return 'failed'
  if (overall === 'refunded') return 'refunded'
  if (overall === 'completed') return 'completed'
  return 'pending'
}

// kind: 'mint' | 'redeem' | 'update'. A 404 means Plume has not indexed the signature yet: pending, never completed.
export async function statusBySignature(kind, signature, opts = {}) {
  const segment = STATUS_PATH[kind]
  if (!segment) throw new TypeError(`Unknown Plume status kind: ${kind}`)
  if (!BASE58_SIGNATURE.test(String(signature))) throw new TypeError('Invalid Solana transaction signature.')
  let data
  try {
    data = await nest('GET', `/solana/${segment}/${signature}`, { opts })
  } catch (error) {
    if (error instanceof PlumeApiError && error.status === 404)
      return { status: 'pending', notFound: true, overallStatus: null, progress: null }
    throw error
  }
  return {
    status: mapStatus(data),
    notFound: false,
    overallStatus: typeof data?.overallStatus === 'string' ? data.overallStatus : null,
    progress: typeof data?.progress === 'string' ? data.progress : null,
  }
}

// Decodes a wire transaction without touching the network. Programs that sit in an address lookup table come back as
// null: checkPlumeTransaction refuses them, since their identity would need a lookup-table read.
export function decodeNestTransaction(txBase64) {
  let tx
  let message
  try {
    tx = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(String(txBase64), 'base64')))
    message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
  } catch {
    throw new PlumeError('plume-schema', 'Plume transaction does not decode.')
  }
  const staticAccounts = message.staticAccounts.map(String)
  const signers = staticAccounts
    .slice(0, message.header.numSignerAccounts)
    .map((addr) => ({ address: addr, signature: tx.signatures[addr] ?? null }))
  const programs = message.instructions.map((ix) => staticAccounts[ix.programAddressIndex] ?? null)
  return {
    version: message.version,
    instructions: message.instructions.map((ix) => ({
      program: staticAccounts[ix.programAddressIndex] ?? null,
      data: Uint8Array.from(ix.data),
    })),
    feePayer: signers[0]?.address ?? null,
    signers,
    staticAccounts,
    programs,
    lookupTables: (message.addressTableLookups ?? []).map((lookup) => ({
      address: String(lookup.lookupTableAddress),
      writable: lookup.writableIndexes.length,
      readonly: lookup.readonlyIndexes.length,
    })),
    messageBytes: tx.messageBytes,
  }
}

// D5 checks that need no simulation, for one kind of Plume transaction ('mint', 'redeem' or 'async-redeem'): the fee
// payer is the wallet, every top-level program is on that kind's list, and every signer other than the wallet carries a
// valid pre-signature over the exact message bytes. A redeem has no pre-signers and passes with only the fee-payer slot.
// walletSigned: the wallet has signed (the relay's re-check); its signature must then be present and valid. Otherwise the
// wallet slot must still be empty.
export async function checkPlumeTransaction(kind, txBase64, { wallet, walletSigned = false } = {}) {
  if (!Object.hasOwn(PLUME_PROGRAMS, kind)) throw new TypeError(`Unknown Plume transaction kind: ${String(kind)}`)
  const programs = PLUME_PROGRAMS[kind]
  const tx = decodeNestTransaction(txBase64)
  if (!wallet || tx.feePayer !== String(wallet))
    throw new PlumeRefusedError('plume-fee-payer', 'Plume transaction fee payer is not the connected wallet.')
  const unresolved = tx.programs.some((p) => p == null)
  if (unresolved)
    throw new PlumeRefusedError('plume-program', 'Plume transaction calls a program that is only in a lookup table.')
  const foreign = tx.programs.find((p) => !programs.has(p))
  if (foreign)
    throw new PlumeRefusedError(
      'plume-program',
      `Plume ${kind} transaction calls ${foreign}, which is not approved for it.`,
    )
  for (const [index, signer] of tx.signers.entries()) {
    if (index === 0) {
      if (!walletSigned) {
        if (signer.signature != null)
          throw new PlumeRefusedError('plume-signature', 'The wallet slot of the Plume transaction is already signed.')
        continue
      }
      if (signer.signature == null)
        throw new PlumeRefusedError('plume-signature', 'The wallet has not signed the Plume transaction.')
    } else if (signer.signature == null) {
      throw new PlumeRefusedError('plume-signature', `Plume pre-signature is missing for ${signer.address}.`)
    }
    const valid = await verifySignature(
      await getPublicKeyFromAddress(address(signer.address)),
      signer.signature,
      tx.messageBytes,
    )
    if (!valid)
      throw new PlumeRefusedError(
        'plume-signature',
        index === 0
          ? 'The wallet signature does not verify over the Plume transaction.'
          : `Plume pre-signature does not verify for ${signer.address}.`,
      )
  }
  return tx
}

// Wallet token deltas as simulated: [{ mint, deltaBaseUnits }] signed (negative = the wallet pays). Every mint in
// `expected` must move by exactly its amount, and any other mint in the simulation must not move. Returns null when it
// matches, otherwise the reason, for the caller to refuse with plume-delta.
export function verifyWalletDeltas(tokenDeltas, expected) {
  if (!Array.isArray(tokenDeltas) || !Array.isArray(expected)) return 'Wallet token balance deltas are unavailable.'
  const actual = new Map()
  for (const delta of tokenDeltas) {
    if (typeof delta?.mint !== 'string' || !/^-?\d+$/.test(String(delta.deltaBaseUnits)))
      return 'Wallet token balance delta is invalid.'
    actual.set(delta.mint, (actual.get(delta.mint) ?? 0n) + BigInt(delta.deltaBaseUnits))
  }
  const want = new Map(expected.map((entry) => [entry.mint, BigInt(entry.deltaBaseUnits)]))
  for (const mint of new Set([...actual.keys(), ...want.keys()])) {
    if ((actual.get(mint) ?? 0n) !== (want.get(mint) ?? 0n))
      return `Simulated wallet balance change for ${mint} does not match the quote.`
  }
  return null
}

// The mint's cross-chain recipient (Phase 3 DoD). Observed in three live Nest builds for three different receivers, and in the
// captured fixture: the CCTP instruction's hook data (u32 little-endian length at byte 96, data from byte 100) carries the
// receiver's 32-byte Solana address exactly once, at byte 284. mintRecipient (bytes 20-52) and destinationCaller (bytes
// 52-84) are the same for every receiver: the EVM address 0x7de01896d36bea9cf072ac64e41685418941d8be, left-padded to 32
// bytes (program-evidence.md). Any other layout is refused, not guessed at.
const CCTP_HOOK_LENGTH_AT = 96
const CCTP_HOOK_DATA_AT = 100
const CCTP_HOOK_WALLET_AT = 284
const CCTP_MINT_RECIPIENT_AT = 20
const CCTP_DESTINATION_CALLER_AT = 52
const CCTP_PLUME_COMPOSER = Buffer.from('0000000000000000000000007de01896d36bea9cf072ac64e41685418941d8be', 'hex')
export function checkCctpRecipient(txBase64, wallet) {
  const burns = decodeNestTransaction(txBase64).instructions.filter((ix) => ix.program === CIRCLE_CCTP_V2)
  if (burns.length !== 1) throw new PlumeRefusedError('plume-delta', 'Plume mint must have exactly one CCTP burn.')
  const data = Buffer.from(burns[0].data)
  if (data.length < CCTP_HOOK_DATA_AT) throw new PlumeRefusedError('plume-delta', 'CCTP burn data is too short.')
  const hookEnd = CCTP_HOOK_DATA_AT + data.readUInt32LE(CCTP_HOOK_LENGTH_AT)
  const walletBytes = Buffer.from(getAddressEncoder().encode(address(wallet)))
  let occurrences = 0
  for (let at = data.indexOf(walletBytes); at >= 0; at = data.indexOf(walletBytes, at + 1)) occurrences++
  const embedded = data.subarray(CCTP_HOOK_WALLET_AT, CCTP_HOOK_WALLET_AT + walletBytes.length)
  if (
    hookEnd > data.length ||
    occurrences !== 1 ||
    !embedded.equals(walletBytes) ||
    CCTP_HOOK_WALLET_AT + 32 > hookEnd
  ) {
    throw new PlumeRefusedError('plume-delta', 'Plume mint does not pay this wallet as its cross-chain recipient.')
  }
  const mintRecipient = data.subarray(CCTP_MINT_RECIPIENT_AT, CCTP_MINT_RECIPIENT_AT + 32)
  const destinationCaller = data.subarray(CCTP_DESTINATION_CALLER_AT, CCTP_DESTINATION_CALLER_AT + 32)
  if (!mintRecipient.equals(CCTP_PLUME_COMPOSER) || !destinationCaller.equals(CCTP_PLUME_COMPOSER)) {
    throw new PlumeRefusedError('plume-delta', 'Plume mint names an unexpected CCTP recipient or caller.')
  }
  return true
}

// The redeem and async-redeem composer call (NOPAL_OFT, 525 bytes) names the wallet's USDC token account, the account the
// redeemed USDC is delivered to, exactly once and at byte 189 of its data. Measured on live builds for two owners and the
// redeem fixture (program-evidence.md, Phase 6 re-checks). The wallet's own key is not in the data in raw, hex or base58
// form, so the USDC account is the recipient binding available. Anything else is refused as plume-delta (as CCTP is).
const REDEEM_PAYLOAD_LENGTH = 525
const REDEEM_RECIPIENT_AT = 189
export function checkRedeemRecipient(txBase64, usdcAccount) {
  const calls = decodeNestTransaction(txBase64).instructions.filter((ix) => ix.program === NOPAL_OFT)
  if (calls.length !== 1 || calls[0].data.length !== REDEEM_PAYLOAD_LENGTH)
    throw new PlumeRefusedError('plume-delta', 'Plume redeem is not the expected nOPAL composer call.')
  const data = Buffer.from(calls[0].data)
  const account = Buffer.from(getAddressEncoder().encode(address(usdcAccount)))
  let occurrences = 0
  for (let at = data.indexOf(account); at >= 0; at = data.indexOf(account, at + 1)) occurrences++
  if (occurrences !== 1 || !data.subarray(REDEEM_RECIPIENT_AT, REDEEM_RECIPIENT_AT + account.length).equals(account))
    throw new PlumeRefusedError('plume-delta', 'Plume redeem does not deliver the redeemed USDC to this wallet.')
  return true
}

// Full D5 check for a Plume transaction before the wallet sees it: the checks above, then a simulation against live state
// (`simulate` is simulateAtomicTransaction from tx.js, injected so this module imports nothing from the server), and the
// wallet's simulated token deltas against `expected` (NFR-01). Returns the simulation result.
export async function verifyPlumeTransaction(kind, txBase64, { wallet, tokenAccounts = [], expected, simulate } = {}) {
  if (typeof simulate !== 'function') throw new TypeError('verifyPlumeTransaction needs a simulate function.')
  await checkPlumeTransaction(kind, txBase64, { wallet })
  const result = await simulate({ compiled: { tx: txBase64 }, tokenAccounts })
  const problem = verifyWalletDeltas(result?.tokenDeltas, expected)
  if (problem) throw new PlumeRefusedError('plume-delta', problem)
  return result
}
