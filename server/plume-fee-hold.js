// Holds the signed Nysa fee of a Get nOPAL until Plume's mint confirms on Solana, then sends it (D6, AC-07.3). The mint is
// relayed first by the route. A mint that fails, never confirms, or whose blockhash expires first: the fee is never sent
// and its intent is dropped. Holds live in memory: a restart loses them (GAP-N08). Dependencies are injected for tests.
// The route checks the signed fee (signature, programs, intent kind and digest) and consumes its intent before the mint is
// sent, so the held fee is sent here without the intent's expiry check: only its blockhash limits it.
import { SendOutcomeUnknownError } from './send-safety.js'

const KEEP_MS = 15 * 60_000 // a settled hold stays visible to status for this long
const MAX_HOLDS = 1_000

export function createFeeHolds({
  rpc,
  sendSigned,
  intentStore,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  pollMs = 1_000,
  confirmWaitMs = 120_000,
  log = console,
} = {}) {
  if (typeof sendSigned !== 'function' || !intentStore || typeof intentStore.discard !== 'function')
    throw new TypeError('Fee holds need a send function and an intent store.')
  const holds = new Map()

  function prune() {
    const at = now()
    for (const [key, hold] of holds) if (hold.settledAt != null && hold.settledAt + KEEP_MS < at) holds.delete(key)
    while (holds.size > MAX_HOLDS) holds.delete(holds.keys().next().value)
  }

  // A mint the wallet signed, with the fee it must carry (or null when the fee is 0). `mintBlockhash` is the mint's.
  function hold({ wallet, mintSignature, mintBlockhash, fee }) {
    prune()
    const record = {
      wallet,
      mintSignature,
      mintBlockhash,
      mintSolana: 'pending', // pending | confirmed | failed | expired | unconfirmed
      feeTx: fee?.tx ?? null,
      feeIntentId: fee?.intentId ?? null,
      feeState: fee ? 'held' : 'none', // held | sent | dropped | none
      feeReason: null,
      feeSignature: null,
      settledAt: fee ? null : now(),
    }
    holds.set(mintSignature, record)
    return record
  }

  const get = (signature) => holds.get(signature) ?? null

  function drop(record, reason) {
    record.feeState = 'dropped'
    record.feeReason = reason
    record.settledAt = now()
    if (record.feeIntentId) intentStore.discard(record.feeIntentId)
    log.warn?.('[plume] fee not sent', reason, record.mintSignature)
  }

  // One look at the mint: its signature status, and (when Solana has no status yet) whether its blockhash still lands.
  // null when the RPC failed: the caller waits and looks again, until the deadline.
  async function lookAtMint(record) {
    try {
      const [status] = (await rpc.getSignatureStatuses([record.mintSignature]).send()).value
      const valid = status
        ? true
        : (await rpc.isBlockhashValid(record.mintBlockhash, { commitment: 'confirmed' }).send()).value
      return { status, valid }
    } catch (error) {
      log.warn?.('[plume] mint status lookup failed, retrying', error?.message ?? error)
      return null
    }
  }

  // Polls the mint until it confirms, fails, or can no longer land. Resolves when the fee is sent, or dropped.
  async function settle(record) {
    if (record.feeState !== 'held') return
    try {
      const deadline = now() + confirmWaitMs
      for (;;) {
        const seen = await lookAtMint(record)
        if (seen?.status?.err) {
          record.mintSolana = 'failed'
          return drop(record, 'mint-failed')
        }
        if (
          seen?.status &&
          (seen.status.confirmationStatus === 'confirmed' || seen.status.confirmationStatus === 'finalized')
        ) {
          record.mintSolana = 'confirmed'
          break
        }
        if (seen && !seen.status && !seen.valid) {
          record.mintSolana = 'expired'
          return drop(record, 'mint-expired')
        }
        if (now() >= deadline) {
          record.mintSolana = 'unconfirmed'
          return drop(record, 'mint-unconfirmed')
        }
        await sleep(pollMs)
      }
      try {
        // The route consumed the fee's intent when it relayed the request, so no intent is required here. The relay's
        // other checks run again on the same bytes (signature, programs, sanctions).
        const { signature } = await sendSigned({ tx: record.feeTx, wallet: record.wallet, intentKind: 'nysa-fee' })
        record.feeState = 'sent'
        record.feeSignature = signature
        record.settledAt = now()
      } catch (error) {
        // The blockhash expired, or the RPC refused it: the fee is not collected (GAP-N08), and logged.
        if (error instanceof SendOutcomeUnknownError) {
          record.feeSignature = error.signature
          record.feeState = 'dropped'
          record.feeReason = 'fee-unknown'
          record.settledAt = now()
        } else {
          drop(record, 'fee-refused')
        }
        log.warn?.('[plume] fee send did not complete', record.feeReason ?? record.feeState, error?.message ?? '')
      }
    } catch (error) {
      log.error?.('[plume] fee hold failed', error?.message ?? error)
      if (record.feeState === 'held') drop(record, 'fee-error')
    }
  }

  return { hold, get, settle, size: () => holds.size }
}
