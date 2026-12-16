// Get nOPAL (FR-12, US-07): Plume's mint from USDC with Nysa's fee (FR-13). The server quotes and builds both transactions,
// verifies each before the wallet sees it (D5), issues an intent for each (D10), and relays only what the wallet signed.
// The mint is relayed first; the signed fee is held in memory and sent after the mint confirms on Solana (D6).
import { randomUUID } from 'node:crypto'
import { address, getCompiledTransactionMessageDecoder, getTransactionDecoder, isAddress } from '@solana/kit'
import { fetchMaybeToken, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { ataOf } from '../account.js'
import { rpc } from '../rpc.js'
import { TOKENS } from '../../shared/config.js'
import { parseBaseUnits, formatBaseUnits } from '../../shared/swap-fees.js'
import { UserError, sendSigned, simulateAtomicTransaction } from '../tx.js'
import { LOOP_PREVIEW_TTL_MS, LOOP_SIGNING_WINDOW_MS, LoopPreviewError, verifyFeeAccountDeltas } from '../loop.js'
import { LOOP_NOT_ENABLED, loopOpenTo } from './loop.js'
import { noteBuilt, relayRefusal } from '../relay.js'
import { createPlumeIntentStore, TransactionIntentError, transactionMessageBytesFromBase64 } from '../tx-intent.js'
import { DefiniteSendRefusal, SendOutcomeUnknownError } from '../send-safety.js'
import { createFeeHolds } from '../plume-fee-hold.js'
import { explain } from '../errors.js'
import { runWithRequestAbortSignal } from '../request-signal.js'
import { blocked, jsonBody, limited, plumeGeoBlocked, PLUME_GEO_REFUSED, send } from '../http.js'
import {
  buildMint,
  nestBaseUrl,
  PlumeApiError,
  PlumeError,
  PlumeRefusedError,
  PlumeUnavailableError,
  quoteMint,
  statusBySignature,
  checkCctpRecipient,
  verifyPlumeTransaction,
} from '../plume.js'
import {
  NopalRoundError,
  NopalSettingError,
  isUnwindPlumeStep,
  nextStep,
  previewNopalLoop,
  sendStep,
  sequenceView,
  startLeverUp,
} from '../nopal-loop.js'
import {
  buildFeeTransaction,
  plumeFeeAccount,
  plumeFeeAmount,
  plumeFeeBps,
  PlumeFeeConfigError,
  USDC,
} from '../fee-transfer.js'

const NOPAL = TOKENS['svm-nopal']
const NOPAL_MARKET_ID = 'sol-nopal-usdc'
const NEST_OPAL_SLUG = 'nest-opal-vault' // the Nest vault slug the Plume app uses (scripts/plume-nest-probe.js)
const SEND_BODY_LIMIT = 16_384 // two signed transactions
const KEEP_MS = 15 * 60_000
const MAX_GROUPS = 1_000
const STATUS_CACHE_MS = 5_000 // Plume's answer for a mint is reused this long: polls share one Nest call (60 per minute)
const GET_NOPAL_NOT_ENABLED = { error: 'Get nOPAL is not available for this wallet yet.' }

// Every Get nOPAL intent is issued here. The store's ttl is the longest (two prompts); each issue sets its own expiry.
export const plumeIntentStore = createPlumeIntentStore({ ttlMs: LOOP_PREVIEW_TTL_MS })
// The step function the next route calls. A seam for the route tests (they stand in for the chain read); nothing else changes.
export const nopalSeams = { next: nextStep }
// groupId -> the intents issued together, so /send relays only the pair the build issued for this wallet.
const groups = new Map()
// The held fees of mints this process relayed (plume-fee-hold.js). In memory: a restart loses them (GAP-N08).
const feeHolds = createFeeHolds({ rpc, sendSigned, intentStore: plumeIntentStore })
// signature -> Plume's mint status, for STATUS_CACHE_MS.
const statusCache = new Map()
export const plumeIntentCount = () => plumeIntentStore.size()

function prune(map, at) {
  for (const [key, value] of map) if (value.expiresAt + KEEP_MS < at) map.delete(key)
  while (map.size > MAX_GROUPS) map.delete(map.keys().next().value)
}
setInterval(() => prune(groups, Date.now()), 60_000).unref()

async function mintStatus(signature) {
  const hit = statusCache.get(signature)
  if (hit && Date.now() - hit.at < STATUS_CACHE_MS) return hit.value
  const value = await statusBySignature('mint', signature)
  statusCache.delete(signature)
  statusCache.set(signature, { at: Date.now(), value })
  while (statusCache.size > MAX_GROUPS) statusCache.delete(statusCache.keys().next().value)
  return value
}

// Answers the request and returns true when it was refused. Order: wallet, sanctions, Plume's jurisdictions (NFR-03).
// The round-plan preview is part of the loop, so it answers with the loop's wording (notEnabled); the Get nOPAL routes keep theirs.
function gate(req, res, { wallet, geo = true, notEnabled = GET_NOPAL_NOT_ENABLED }) {
  if (wallet != null && !isAddress(String(wallet))) return (send(res, 400, { error: 'Invalid wallet address' }), true)
  if (!loopOpenTo(wallet, NOPAL_MARKET_ID)) return (send(res, 403, notEnabled), true)
  if (blocked(res, wallet, { failClosed: true })) return true
  if (geo && plumeGeoBlocked(req)) return (send(res, 403, { ...PLUME_GEO_REFUSED, reason: 'plume-geo' }), true)
  return false
}

// Every failure of a Plume route: reason codes from D13, in the response body.
const GET_NOPAL_FALLBACK = 'Could not prepare Get nOPAL; nothing was sent to your wallet.'
const ROUNDS_FALLBACK = 'Could not prepare the nOPAL round; nothing was sent to your wallet.'

// The market snapshot is read at startup: until it loads, the server says so (503) instead of a generic failure. Shared by
// every Plume route, the round plan (preview), the rounds start and step, and Get nOPAL.
export const MARKET_LOADING_MESSAGE = 'Market data is still loading. Try again in a few seconds.'
export const isMarketLoading = (error) => /still loading/.test(error?.message ?? '')

export function answerError(res, error, { rounds = false } = {}) {
  if (error instanceof NopalRoundError) return send(res, error.status, { error: error.message, reason: error.reason })
  if (isMarketLoading(error)) return send(res, 503, { error: MARKET_LOADING_MESSAGE })
  // Rounds routes only: a step's intent lapses when its build or signing window ends (tx-intent.js). Only the expiry
  // messages are nopal-intent-expired; the Get nOPAL routes keep their existing answer for these errors.
  if (rounds && error instanceof TransactionIntentError) {
    if (/expired/.test(error.message)) {
      return send(res, 409, {
        error: 'The step expired before it was sent. Continue to build it again.',
        reason: 'nopal-intent-expired',
      })
    }
    return send(res, 400, { error: error.message, reason: 'nopal-intent-invalid' })
  }
  if (error instanceof PlumeUnavailableError) return send(res, 503, { error: error.message, reason: error.reason })
  if (error instanceof PlumeFeeConfigError) return send(res, 503, { error: error.message, reason: error.reason })
  if (error instanceof PlumeRefusedError) return send(res, 409, { error: error.message, reason: error.reason })
  if (error instanceof PlumeApiError) return send(res, 400, { error: error.message, reason: 'plume-api' })
  if (error instanceof PlumeError) return send(res, 502, { error: error.message, reason: error.reason })
  if (error instanceof UserError) return send(res, 400, { error: error.message })
  const { status, error: message } = explain(error, 'plume', rounds ? ROUNDS_FALLBACK : GET_NOPAL_FALLBACK)
  return send(res, status, { error: message })
}

// The amount in, the fee and the mint's net amount, and Plume's quote for the net amount.
async function planMint(amountUsdc, opts = {}) {
  if (typeof amountUsdc !== 'string') throw new UserError('Invalid amount')
  let gross
  try {
    gross = parseBaseUnits(amountUsdc, USDC.decimals)
  } catch {
    throw new UserError('Invalid amount')
  }
  if (gross <= 0n) throw new UserError('Invalid amount')
  const feeBps = plumeFeeBps()
  const fee = plumeFeeAmount(gross, feeBps)
  if (feeBps && fee <= 0n) throw new UserError('The amount is too small to pay the Nysa fee.')
  const net = gross - fee
  if (net <= 0n) throw new UserError('The amount is too small to mint after the fee.')
  const quote = await quoteMint({ slug: NEST_OPAL_SLUG, rawAmountUsdc: net.toString(), finality: 'fast' }, opts)
  return { gross, fee, net, feeBps, quote }
}

const plumeHandlers = [
  [
    'POST',
    /^\/api\/plume\/mint\/quote$/,
    async (req, res) => {
      if (limited(req, 'plume-quote', 20)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req)
      if (gate(req, res, { wallet: body.wallet })) return
      nestBaseUrl()
      // NFR-02: a client that disconnects aborts the Nest call (runWithRequestAbortSignal).
      const plan = await runWithRequestAbortSignal(req, res, (signal) => planMint(body.amountUsdc, { signal }))
      if (plan.feeBps) await plumeFeeAccount()
      return send(res, 200, {
        amountUsdc: body.amountUsdc,
        mintUsdc: formatBaseUnits(plan.net, USDC.decimals),
        feeUsdc: formatBaseUnits(plan.fee, USDC.decimals),
        feeBps: plan.feeBps,
        expectedNopal: plan.quote.shareAmount,
        expectedNopalFormatted: formatBaseUnits(BigInt(plan.quote.shareAmount), plan.quote.shareDecimals),
        rate: plan.quote.rate,
        rateDecimals: plan.quote.rateDecimals,
        finality: plan.quote.finality,
        plumeFees: {
          cctpUsdc: formatBaseUnits(BigInt(plan.quote.cctpFeeAmount), USDC.decimals),
          vaultUsdc: formatBaseUnits(BigInt(plan.quote.vaultDepositFeeAmount), USDC.decimals),
        },
        readOnly: true,
      })
    },
  ],
  [
    'POST',
    /^\/api\/plume\/mint\/build$/,
    async (req, res) => {
      if (limited(req, 'plume-build', 8)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req)
      if (gate(req, res, { wallet: body.wallet })) return
      if (body.signing !== 'single' && body.signing !== 'split') throw new UserError('Invalid signing mode')
      const wallet = String(body.wallet)
      nestBaseUrl()
      const plan = await runWithRequestAbortSignal(req, res, (signal) => planMint(body.amountUsdc, { signal }))
      const feeAccount = plan.feeBps ? await plumeFeeAccount() : null
      const usdcAccount = await ataOf(wallet, USDC.mint, TOKEN_PROGRAM_ADDRESS)
      const nopalAccount = await ataOf(wallet, NOPAL.mint, TOKEN_PROGRAM_ADDRESS)
      // The wallet pays the gross amount (the mint's net plus the Nysa fee) from its USDC: refused before anything is built.
      const usdc = await fetchMaybeToken(rpc, address(usdcAccount), { commitment: 'confirmed' })
      const held = usdc.exists ? usdc.data.amount : 0n
      if (held < plan.gross)
        throw new PlumeRefusedError('plume-delta', 'Your USDC balance is less than the amount plus the Nysa fee.')
      const mintBuild = await runWithRequestAbortSignal(req, res, (signal) =>
        buildMint(
          {
            slug: NEST_OPAL_SLUG,
            rawAmountUsdc: plan.net.toString(),
            receiver: wallet,
            finality: 'fast',
            skipSimulation: true,
          },
          { signal },
        ),
      )
      // Plume's transaction: its own checks, then the simulation against live state with the wallet's deltas (NFR-01).
      await verifyPlumeTransaction('mint', mintBuild.txBase64, {
        wallet,
        simulate: simulateAtomicTransaction,
        tokenAccounts: [
          { account: usdcAccount, mint: USDC.mint },
          { account: nopalAccount, mint: NOPAL.mint },
        ],
        // The Solana leg moves USDC only: the mint's CCTP burn sends the USDC to Plume's chain, where the nOPAL is minted
        // (the quote's shareAmount). The wallet's Solana nOPAL account does not change, as the simulation shows.
        expected: [
          { mint: USDC.mint, deltaBaseUnits: (-plan.net).toString() },
          { mint: NOPAL.mint, deltaBaseUnits: '0' },
        ],
      })
      checkCctpRecipient(mintBuild.txBase64, wallet) // the cross-chain leg pays this wallet (Phase 3 DoD)
      let fee = null
      if (feeAccount) {
        const latest = (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value
        const built = await buildFeeTransaction({
          owner: wallet,
          amountBaseUnits: plan.fee.toString(),
          feeAccount: feeAccount.account,
          latest,
        })
        const simulated = await simulateAtomicTransaction({
          compiled: { tx: built.tx },
          tokenAccounts: [
            { account: usdcAccount, mint: USDC.mint },
            { account: feeAccount.account, mint: USDC.mint },
          ],
        })
        // The fee account must receive exactly the fee at PLUME_FEE_BPS, and the wallet must pay exactly that fee.
        try {
          verifyFeeAccountDeltas(
            [{ account: feeAccount.account, mint: USDC.mint, amountBaseUnits: plan.fee.toString(), bps: plan.feeBps }],
            simulated.tokenDeltas.filter((d) => d.account === feeAccount.account),
            { bps: plan.feeBps },
          )
        } catch (error) {
          if (!(error instanceof LoopPreviewError)) throw error
          throw new PlumeRefusedError('plume-delta', 'The simulated Nysa fee does not match the quoted fee.')
        }
        const walletDeltas = simulated.tokenDeltas.filter((d) => d.account === usdcAccount)
        if (
          walletDeltas.length !== 1 ||
          walletDeltas[0].mint !== USDC.mint ||
          walletDeltas[0].deltaBaseUnits !== (-plan.fee).toString()
        ) {
          throw new PlumeRefusedError('plume-delta', 'The simulated wallet change for the Nysa fee does not match.')
        }
        fee = built
      }
      const ttl = fee && body.signing === 'split' ? LOOP_PREVIEW_TTL_MS : LOOP_SIGNING_WINDOW_MS
      const expiresAt = Date.now() + ttl
      const groupId = randomUUID()
      const mintIntent = plumeIntentStore.issue({
        wallet,
        messageBytes: transactionMessageBytesFromBase64(mintBuild.txBase64),
        metadata: { kind: 'plume-mint', groupId, amountBaseUnits: plan.net.toString() },
        expiresAt,
      })
      const feeIntent = fee
        ? plumeIntentStore.issue({
            wallet,
            messageBytes: transactionMessageBytesFromBase64(fee.tx),
            metadata: { kind: 'nysa-fee', groupId, amountBaseUnits: plan.fee.toString() },
            expiresAt,
          })
        : null
      groups.set(groupId, {
        wallet,
        mintIntentId: mintIntent.id,
        feeIntentId: feeIntent?.id ?? null,
        expiresAt,
      })
      noteBuilt(wallet)
      return send(res, 200, {
        groupId,
        signing: body.signing,
        promptCount: fee && body.signing === 'split' ? 2 : 1,
        mintUsdc: formatBaseUnits(plan.net, USDC.decimals),
        feeUsdc: formatBaseUnits(plan.fee, USDC.decimals),
        feeBps: plan.feeBps,
        expectedNopal: plan.quote.shareAmount,
        expiresAt,
        mint: { tx: mintBuild.txBase64, intentId: mintIntent.id, expiresAt },
        fee: feeIntent ? { tx: fee.tx, intentId: feeIntent.id, expiresAt } : null,
      })
    },
  ],
  [
    'POST',
    /^\/api\/plume\/send$/,
    async (req, res) => {
      if (limited(req, 'plume-send', 8)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req, { limit: SEND_BODY_LIMIT })
      if (gate(req, res, { wallet: body.wallet })) return
      const wallet = String(body.wallet)
      nestBaseUrl()
      const group = groups.get(body.groupId)
      if (!group || group.wallet !== wallet || group.expiresAt <= Date.now()) {
        return send(res, 409, { error: 'This Get nOPAL request expired. Start it again.' })
      }
      const feeIntentId = body.fee?.intentId ?? null
      if (
        typeof body.mint?.tx !== 'string' ||
        body.mint.intentId !== group.mintIntentId ||
        (body.fee != null && (typeof body.fee.tx !== 'string' || feeIntentId !== group.feeIntentId)) ||
        (body.fee == null && group.feeIntentId != null)
      ) {
        return send(res, 409, { error: 'The signed transactions do not match this request.' })
      }
      groups.delete(body.groupId) // one send per request: a repeat is refused, and status tells the outcome
      const dropIntents = () => {
        plumeIntentStore.discard(group.mintIntentId)
        if (group.feeIntentId) plumeIntentStore.discard(group.feeIntentId)
      }
      try {
        // Before the mint leaves: both transactions can still land, and the signed fee passes the relay checks. A refusal
        // relays nothing.
        const refused = await preSendRefusal(
          { mint: body.mint, fee: body.fee, wallet },
          {
            landable: async (tx) =>
              (await rpc.isBlockhashValid(blockhashOf(tx), { commitment: 'confirmed' }).send()).value,
            relayFee: (fee) =>
              relayRefusal(fee.tx, wallet, {
                intentStore: plumeIntentStore,
                intentId: fee.intentId,
                requireIntent: true,
                intentKind: 'nysa-fee',
              }),
          },
        )
        if (refused) {
          dropIntents()
          return send(res, refused.status, { error: refused.error })
        }
        const { signature } = await sendSigned({
          tx: body.mint.tx,
          wallet,
          intentStore: plumeIntentStore,
          intentId: body.mint.intentId,
          requireIntent: true,
          intentKind: 'plume-mint',
        })
        const hold = feeHolds.hold({
          wallet,
          mintSignature: signature,
          mintBlockhash: blockhashOf(body.mint.tx),
          fee: body.fee,
        })
        feeHolds.settle(hold) // not awaited: the fee is sent later, once the mint confirms
        return send(res, 200, { mintSignature: signature, groupId: body.groupId, fee: hold.feeState })
      } catch (error) {
        if (error instanceof SendOutcomeUnknownError) {
          // The mint may have reached the network: hold the fee on its signature, as if it were sent.
          const hold = feeHolds.hold({
            wallet,
            mintSignature: error.signature,
            mintBlockhash: blockhashOf(body.mint.tx),
            fee: body.fee,
          })
          feeHolds.settle(hold)
          return send(res, 502, {
            error: 'The mint may or may not have been sent. Check its status before retrying.',
            mintSignature: error.signature,
          })
        }
        // Refused before the network: the mint never left, so the fee is never sent either.
        dropIntents()
        if (error instanceof DefiniteSendRefusal) return send(res, 400, { error: error.message })
        return answerError(res, error)
      }
    },
  ],
  [
    'GET',
    /^\/api\/plume\/available$/,
    (req, res) => {
      if (limited(req, 'plume-available', 60)) return send(res, 429, { error: 'Too many requests' })
      // Plume is on when PLUME_NEST_API is set (the kill switch, D7). No URL or other setting is returned.
      let available = true
      try {
        nestBaseUrl()
      } catch {
        available = false
      }
      return send(res, 200, { available })
    },
  ],
  [
    'GET',
    /^\/api\/plume\/status\/([1-9A-HJ-NP-Za-km-z]{64,88})$/,
    async (req, res, [signature]) => {
      if (limited(req, 'plume-status', 60)) return send(res, 429, { error: 'Too many requests' })
      const wallet = new URL(req.url, 'http://localhost').searchParams.get('wallet')
      if (gate(req, res, { wallet, geo: false })) return
      nestBaseUrl()
      let mint
      try {
        mint = await mintStatus(signature)
      } catch (error) {
        return answerError(res, error)
      }
      const hold = feeHolds.get(signature)
      const own = hold && hold.wallet === wallet ? hold : null
      return send(res, 200, {
        signature,
        status: mint.status,
        notFound: mint.notFound,
        overallStatus: mint.overallStatus,
        progress: mint.progress,
        solana: own ? { mint: own.mintSolana } : null,
        fee: own ? { state: own.feeState, reason: own.feeReason, signature: own.feeSignature } : null,
      })
    },
  ],
  [
    // The round plan of an nOPAL loop (US-02). Read-only: nothing is built or signed and nothing is written to DATA_DIR.
    'POST',
    /^\/api\/nopal-loop\/preview$/,
    async (req, res) => {
      if (limited(req, 'nopal-preview', 20)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req)
      if (gate(req, res, { wallet: body.wallet, notEnabled: LOOP_NOT_ENABLED })) return
      if (body.acknowledged != null && typeof body.acknowledged !== 'boolean')
        throw new UserError('Invalid acknowledgement')
      nestBaseUrl() // PLUME_NEST_API unset: 503 plume-unavailable before anything else is read (D7)
      let preview
      try {
        preview = await runWithRequestAbortSignal(req, res, (signal) =>
          previewNopalLoop({
            wallet: String(body.wallet),
            fundingAmount: body.fundingAmount,
            leverage: body.leverage,
            signal,
          }),
        )
      } catch (error) {
        if (error instanceof NopalSettingError) return send(res, 503, { error: error.message, reason: error.reason })
        if (error instanceof UserError) throw error // 400 through answerError (guard)
        // The market snapshot is read at startup: until it loads, the server says so instead of a generic failure.
        if (isMarketLoading(error)) return send(res, 503, { error: MARKET_LOADING_MESSAGE })
        const { status, error: message } = explain(
          error,
          'nopal',
          'Could not plan the rounds; nothing was sent to your wallet.',
        )
        return send(res, status, { error: message })
      }
      // Plume's outage or busy budget is a 503, not a refusal the plan can show (D13).
      const outage = preview.refusals.find((item) => item.code === 'plume-unavailable' || item.code === 'plume-busy')
      if (outage) return send(res, 503, { ...preview, error: outage.message, reason: outage.code })
      // Every other refusal (carry, caps, Plume's quote) is part of the plan: 200 with available: false and the reasons.
      return send(res, 200, preview)
    },
  ],
  [
    // Rounds of an nOPAL loop (plan Phase 5). Start stores the previewed plan; nothing is built or signed here.
    'POST',
    /^\/api\/nopal-loop\/start$/,
    async (req, res) => {
      if (limited(req, 'nopal-start', 8)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req)
      if (gate(req, res, { wallet: body.wallet, notEnabled: LOOP_NOT_ENABLED })) return
      nestBaseUrl() // the kill switch (D7): no new rounds while PLUME_NEST_API is unset
      const started = await runWithRequestAbortSignal(req, res, (signal) =>
        startLeverUp({
          wallet: String(body.wallet),
          fundingAmount: body.fundingAmount,
          leverage: body.leverage,
          acknowledged: body.acknowledged === true,
          signal,
        }),
      )
      return send(res, 200, { resumed: started.resumed, ...(await sequenceView({ wallet: String(body.wallet) })) })
    },
  ],
  [
    // The next step with its transaction: lever mode (the next round's prompt), close (repay from balance, then withdraw),
    // unwind (withdraw, redeem through Plume, repay, withdraw the rest; Phase 6) or stop, which only records the stop. Close,
    // stop, repay and withdraw-rest need no Plume, so they stay open when PLUME_NEST_API is unset (D7). The route's geo gate
    // applies to the lever only; the unwind's Plume steps (its round withdraw and its redemptions) are refused inside nextStep,
    // before any quote or build (GAP-N07).
    'POST',
    /^\/api\/nopal-loop\/next$/,
    async (req, res) => {
      if (limited(req, 'nopal-next', 8)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req)
      const mode = body.mode ?? 'lever'
      if (!['lever', 'close', 'stop', 'unwind'].includes(mode)) throw new UserError('Invalid step mode')
      const lever = mode === 'lever'
      if (gate(req, res, { wallet: body.wallet, geo: lever, notEnabled: LOOP_NOT_ENABLED })) return
      if (lever) nestBaseUrl()
      const plumeBlocked = mode === 'unwind' && plumeGeoBlocked(req)
      return send(
        res,
        200,
        await runWithRequestAbortSignal(req, res, (signal) =>
          nopalSeams.next({ wallet: String(body.wallet), mode, intentStore: plumeIntentStore, plumeBlocked, signal }),
        ),
      )
    },
  ],
  [
    // Relays the wallet-signed step, waits for its confirmation and records it (plan Phase 5, D8).
    'POST',
    /^\/api\/nopal-loop\/send$/,
    async (req, res) => {
      if (limited(req, 'nopal-send', 8)) return send(res, 429, { error: 'Too many requests' })
      const body = await jsonBody(req, { limit: SEND_BODY_LIMIT })
      if (typeof body.intentId !== 'string' || typeof body.tx !== 'string') throw new UserError('Invalid step')
      // A Plume step is a lever step, or an unwind's round withdraw or redemption (the build gate refuses the same steps,
      // GAP-N07). Close, and the unwind's repay and withdraw-rest, need no Plume.
      const meta = plumeIntentStore.peek(body.intentId)?.metadata
      const plumeStep = meta?.mode === 'unwind' ? isUnwindPlumeStep(meta.step) : meta?.mode !== 'close'
      if (gate(req, res, { wallet: body.wallet, geo: plumeStep, notEnabled: LOOP_NOT_ENABLED })) return
      if (plumeStep) nestBaseUrl()
      return send(
        res,
        200,
        await sendStep({
          wallet: String(body.wallet),
          tx: body.tx,
          intentId: body.intentId,
          intentStore: plumeIntentStore,
        }),
      )
    },
  ],
  [
    // The sequence on record and the wallet's position, for resume (AC-05.2). Read-only.
    'GET',
    /^\/api\/nopal-loop\/sequence$/,
    async (req, res) => {
      if (limited(req, 'nopal-sequence', 30)) return send(res, 429, { error: 'Too many requests' })
      const wallet = new URL(req.url, 'http://localhost').searchParams.get('wallet')
      if (gate(req, res, { wallet, geo: false, notEnabled: LOOP_NOT_ENABLED })) return
      return send(res, 200, await sequenceView({ wallet: String(wallet) }))
    },
  ],
]

// Everything /send checks before the mint is sent (D5, D6, D10). `landable(tx)` says whether a transaction's blockhash is
// still valid; `relayFee(fee)` runs the relay checks on the signed fee and consumes its intent, returning the refusal or null.
// A transaction whose blockhash has expired can never land, so nothing is sent (the held fee would be lost). Returns
// { status, error } for a refusal, or null when the mint may be sent.
export async function preSendRefusal({ mint, fee, wallet }, { landable, relayFee }) {
  if (!(await landable(mint.tx)) || (fee && !(await landable(fee.tx))))
    return { status: 409, error: 'This Get nOPAL request expired. Start it again.' }
  if (fee) {
    const refusal = await relayFee(fee, wallet)
    if (refusal) return { status: 400, error: refusal }
  }
  return null
}

// The blockhash a transaction was built with, read from its message: it expires after about 60-90 s (D10).
function blockhashOf(tx) {
  const { messageBytes } = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(tx, 'base64')))
  return String(getCompiledTransactionMessageDecoder().decode(messageBytes).lifetimeToken)
}

// Every Plume error answers with its reason code (answerError), not the generic server error.
const guard = (handler) => async (req, res, params) => {
  try {
    return await handler(req, res, params)
  } catch (error) {
    // The rounds routes (/api/nopal-loop/*) name their own step in the fallback text.
    const rounds = String(req.url ?? '').startsWith('/api/nopal-loop/')
    return answerError(res, error, { rounds })
  }
}
export const plumeRoutes = plumeHandlers.map(([method, pattern, handler]) => [method, pattern, guard(handler)])
