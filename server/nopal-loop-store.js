// Server-side store for nOPAL loops (decision D8): per-wallet sequences, tracked obligations and live borrow
// reservations, in DATA_DIR/nopal-loop/sequences.json. Every read and write goes through one promise queue, so two
// requests cannot both pass a cap check or overwrite each other's step. Writes use storage.write (atomic rename).
// A missing file reads as empty. A corrupt file is an error, never silently emptied. Amounts are USDC strings.
import Decimal from 'decimal.js'
import { read, write } from './storage.js'
import { isLeverUpFinished, isUnwindFinished, UNWIND_KIND } from '../shared/nopal-rounds.js'

export const NOPAL_STORE_PATH = 'nopal-loop/sequences.json'

const emptyState = () => ({ version: 1, obligations: [], reservations: [], sequences: {} })
const usdc = (value, label) => {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : ''
  let amount
  try {
    amount = new Decimal(text)
  } catch {
    throw new TypeError(`Invalid ${label}`)
  }
  if (!text || !amount.isFinite() || amount.lte(0)) throw new RangeError(`Invalid ${label}: must be positive`)
  return amount
}

export function createNopalLoopStore({ storage = { read, write }, path = NOPAL_STORE_PATH } = {}) {
  let queue = Promise.resolve()
  // Every operation waits for the one before it, whatever it does. A failed operation does not block the queue.
  const serial = (task) => {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }
  const load = async () => {
    const text = await storage.read(path)
    if (text == null) return emptyState()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`The nOPAL loop store at ${path} is not valid JSON.`)
    }
    // Valid JSON of the wrong shape is an error too: a save would otherwise replace it with an empty store.
    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    if (!isObject(parsed)) throw new Error(`The nOPAL loop store at ${path} is not an object.`)
    const shapeError = (field, kind) => new Error(`The nOPAL loop store at ${path}: "${field}" must be ${kind}.`)
    if (parsed.obligations !== undefined && !Array.isArray(parsed.obligations))
      throw shapeError('obligations', 'an array')
    if (parsed.reservations !== undefined && !Array.isArray(parsed.reservations))
      throw shapeError('reservations', 'an array')
    if (parsed.sequences !== undefined && !isObject(parsed.sequences)) throw shapeError('sequences', 'an object')
    return {
      version: 1,
      obligations: parsed.obligations ?? [],
      reservations: parsed.reservations ?? [],
      sequences: parsed.sequences ?? {},
    }
  }
  // A reservation is live until its expiry, and also while a pending transaction references it: the transaction may still
  // land after its reservation's clock ran out (D9). The pending reference ends at completeStep or clearPending.
  const referencedBy = (state) =>
    new Set(
      Object.values(state.sequences)
        .map((sequence) => sequence?.pending?.reservationId)
        .filter(Boolean),
    )
  const live = (state, now) => {
    const referenced = referencedBy(state)
    return state.reservations.filter((r) => r.expiresAt > now || referenced.has(r.id))
  }
  const save = (state, now) => {
    const pruned = { ...state, reservations: live(state, now) }
    return storage.write(path, `${JSON.stringify(pruned, null, 2)}\n`).then(() => pruned)
  }
  const sumUsdc = (items) => items.reduce((total, item) => total.plus(item.amountUsdc), new Decimal(0))

  return {
    // Tracked obligations: { wallet, obligation, market } of loops opened through Nysa (their debt counts toward the cap).
    trackedObligations: () => serial(async () => (await load()).obligations),

    sequence: (wallet) => serial(async () => (await load()).sequences[String(wallet)] ?? null),

    // Reservations whose intent has not expired yet at `now` (epoch ms).
    liveReservations: (now = Date.now()) => serial(async () => live(await load(), now)),

    // Records a borrow reservation keyed by the intent id. With `capUsdc`, the borrow is refused (nothing written) when
    // chain debt of the tracked obligations (`chainDebt(obligations)`, read inside the queue) plus live reservations
    // plus this borrow would exceed the cap. The reservation is released by releaseReservation or when it expires.
    reserveBorrow: ({ id, wallet, amountUsdc, expiresAt, now = Date.now(), capUsdc = null, chainDebt = null }) =>
      serial(async () => {
        if (typeof id !== 'string' || !id) throw new TypeError('Invalid reservation id')
        if (typeof wallet !== 'string' || !wallet) throw new TypeError('Invalid wallet')
        if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new RangeError('Invalid reservation expiry')
        const amount = usdc(amountUsdc, 'borrow amount')
        const state = await load()
        // A wallet's earlier reservation whose intent was issued, and which no pending send refers to, is superseded by this
        // build: a reject-and-retry does not hold room twice (FR-14). An unissued build in flight still counts (below).
        const referenced = referencedBy(state)
        const superseded = (r) => String(r.wallet) === String(wallet) && r.issued === true && !referenced.has(r.id)
        const reservations = live(state, now).filter((r) => !superseded(r))
        if (capUsdc != null) {
          const cap = new Decimal(capUsdc)
          if (!cap.isFinite() || cap.isNegative()) throw new RangeError('Invalid debt cap')
          const chain = chainDebt ? new Decimal(await chainDebt(state.obligations)) : new Decimal(0)
          const room = Decimal.max(cap.minus(chain).minus(sumUsdc(reservations)), 0)
          if (amount.gt(room)) return { ok: false, reason: 'nopal-debt-cap', roomUsdc: room.toFixed() }
        }
        const reservation = { id, wallet, amountUsdc: amount.toFixed(), expiresAt }
        await save({ ...state, reservations: [...reservations, reservation] }, now)
        return { ok: true, reservation }
      }),

    // Sets a reservation's expiry to exactly the issued intent's expiry (it may lower the build window), and marks it issued.
    // Called once the step's intent is issued: from then on the room lasts as long as the intent can be signed (FR-14).
    setReservationExpiry: ({ id, expiresAt, now = Date.now() }) =>
      serial(async () => {
        if (!Number.isFinite(expiresAt)) throw new RangeError('Invalid reservation expiry')
        const state = await load()
        if (!state.reservations.some((r) => r.id === id)) return false
        const reservations = state.reservations.map((r) => (r.id === id ? { ...r, expiresAt, issued: true } : r))
        await save({ ...state, reservations }, now)
        return true
      }),

    releaseReservation: (id, now = Date.now()) =>
      serial(async () => {
        const state = await load()
        const kept = state.reservations.filter((r) => r.id !== id)
        if (kept.length === state.reservations.length) return false
        await save({ ...state, reservations: kept }, now)
        return true
      }),

    // Appends a confirmed step to the wallet's sequence. The caller checks that the step was confirmed on Solana.
    recordStep: ({ wallet, step, now = Date.now() }) =>
      serial(async () => {
        if (typeof wallet !== 'string' || !wallet) throw new TypeError('Invalid wallet')
        if (!step || typeof step !== 'object' || typeof step.kind !== 'string' || !step.kind)
          throw new TypeError('Invalid step')
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key] ?? { wallet: key, createdAt: now, steps: [] }
        const sequence = { ...existing, steps: [...existing.steps, { ...step, recordedAt: now }] }
        await save({ ...state, sequences: { ...state.sequences, [key]: sequence } }, now)
        return sequence
      }),

    // Starts a lever-up sequence (its plan is fixed here). An unfinished one is kept: the caller resumes it.
    startSequence: ({ wallet, plan, equityBase, leverage, now = Date.now() }) =>
      serial(async () => {
        if (typeof wallet !== 'string' || !wallet) throw new TypeError('Invalid wallet')
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key]
        if (existing?.plan && !isLeverUpFinished(existing)) return { ok: false, sequence: existing }
        const sequence = {
          wallet: key,
          kind: 'lever-up',
          createdAt: now,
          equityBase,
          leverage,
          plan,
          steps: [],
          pending: null,
        }
        await save({ ...state, sequences: { ...state.sequences, [key]: sequence } }, now)
        return { ok: true, sequence }
      }),

    // Starts an unwind sequence (kind 'unwind', Phase 6) with its plan. An unfinished unwind is resumed; a running lever-up
    // (not finished or stopped) or a pending transaction refuses it. A finished sequence is replaced.
    startUnwind: ({ wallet, plan, now = Date.now() }) =>
      serial(async () => {
        if (typeof wallet !== 'string' || !wallet) throw new TypeError('Invalid wallet')
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key]
        if (existing?.pending) return { ok: false, reason: 'nopal-step-pending' }
        if (existing?.kind === UNWIND_KIND && !isUnwindFinished(existing))
          return { ok: true, sequence: existing, resumed: true }
        if (existing?.plan && existing.kind !== UNWIND_KIND && !isLeverUpFinished(existing))
          return { ok: false, reason: 'nopal-sequence-active' }
        const sequence = { wallet: key, kind: UNWIND_KIND, createdAt: now, plan, steps: [], pending: null }
        await save({ ...state, sequences: { ...state.sequences, [key]: sequence } }, now)
        return { ok: true, sequence, resumed: false }
      }),

    // Stops the lever-up sequence where it is: no further borrow or mint is offered (the position is closed in Nysa).
    // Refused, inside the queue, while a transaction is pending: that transaction may land and must be recorded first.
    // With `expectUnwind` ({ createdAt, stepCount }, the running unwind seen when the stop was checked), the stop is refused
    // inside the same queued operation with `nopal-step-changed` (nothing written) if that unwind has moved on: a step was
    // recorded or became pending, or the sequence was replaced. Without it, the lever-up stop is unchanged.
    stopSequence: ({ wallet, now = Date.now(), expectUnwind = null }) =>
      serial(async () => {
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key]
        // A pending transaction is answered first: it may land and must be recorded before anything else changes.
        if (existing?.pending) return { ok: false, reason: 'nopal-step-pending', sequence: existing }
        if (expectUnwind) {
          const same =
            existing?.kind === UNWIND_KIND &&
            existing.createdAt === expectUnwind.createdAt &&
            (existing.steps ?? []).length === expectUnwind.stepCount
          if (!same) return { ok: false, reason: 'nopal-step-changed', sequence: existing ?? null }
        }
        if (!existing?.plan || isLeverUpFinished(existing)) return { ok: true, sequence: existing ?? null }
        const sequence = { ...existing, stoppedAt: now }
        await save({ ...state, sequences: { ...state.sequences, [key]: sequence } }, now)
        return { ok: true, sequence }
      }),

    // The transaction Nysa relayed and is waiting on. It is not a step: the step is recorded only on confirmation.
    // With `requireReservationId`, the check that the step's room is still live and the write happen in this one queued
    // operation (FR-14): a reservation superseded or released in between is refused, and nothing is written.
    // With `stopUnwind` (a close over a running unwind), the unwind is stopped in this same operation.
    // With `requireUnwind`, the wallet's sequence must be a running unwind (not stopped, not finished, not a lever-up):
    // otherwise `nopal-sequence-inconsistent`. With `expectUnwind` ({ createdAt, stepCount }, the unwind the intent was built
    // over), an unwind that has moved on since the build (steps recorded, or replaced by another unwind) is refused with
    // `nopal-step-changed`. Both checks run here, inside the queue, so a change made from another request cannot slip between.
    // With `refuseUnwind` (a close built with no unwind running), a running unwind on the wallet refuses the write with
    // `nopal-step-changed`.
    setPending: ({
      wallet,
      pending,
      requireReservationId = null,
      stopUnwind = false,
      requireUnwind = false,
      expectUnwind = null,
      refuseUnwind = false,
      now = Date.now(),
    }) =>
      serial(async () => {
        const state = await load()
        const key = String(wallet)
        if (requireReservationId != null && !live(state, now).some((r) => r.id === requireReservationId))
          return { ok: false, reason: 'nopal-intent-superseded' }
        // A close with no lever-up sequence starts a close-only sequence (no plan) to record its steps.
        const existing = state.sequences[key] ?? {
          wallet: key,
          kind: 'close',
          createdAt: now,
          steps: [],
          pending: null,
        }
        if (existing.pending) return { ok: false, pending: existing.pending }
        const runningUnwind = existing.kind === UNWIND_KIND && !isUnwindFinished(existing)
        if (refuseUnwind && runningUnwind) return { ok: false, reason: 'nopal-step-changed' }
        if (requireUnwind && !runningUnwind) return { ok: false, reason: 'nopal-sequence-inconsistent' }
        if (
          expectUnwind &&
          (existing.steps.length !== expectUnwind.stepCount ||
            (expectUnwind.createdAt != null && existing.createdAt !== expectUnwind.createdAt))
        )
          return { ok: false, reason: 'nopal-step-changed' }
        const sequence = { ...existing, pending }
        if (stopUnwind && existing.kind === UNWIND_KIND && !isUnwindFinished(existing)) sequence.stoppedAt = now
        await save({ ...state, sequences: { ...state.sequences, [key]: sequence } }, now)
        return { ok: true, sequence }
      }),

    // Drops the pending transaction (it failed or can no longer land) and releases its borrow reservation.
    clearPending: ({ wallet, now = Date.now() }) =>
      serial(async () => {
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key]
        if (!existing?.pending) return null
        const reservations = state.reservations.filter((r) => r.id !== existing.pending.reservationId)
        const sequence = { ...existing, pending: null }
        await save({ ...state, reservations, sequences: { ...state.sequences, [key]: sequence } }, now)
        return existing.pending
      }),

    // One queued operation on confirmation (D8): records the confirmed step, clears the pending transaction, releases its
    // reservation and tracks the obligation. A repeat for the same signature changes nothing.
    completeStep: ({ wallet, signature, step, track = null, now = Date.now() }) =>
      serial(async () => {
        const state = await load()
        const key = String(wallet)
        const existing = state.sequences[key] ?? {
          wallet: key,
          kind: 'close',
          createdAt: now,
          steps: [],
          pending: null,
        }
        if (existing.steps.some((item) => item.signature === signature)) return { ok: true, duplicate: true }
        const pending = existing.pending
        if (!pending || pending.signature !== signature) throw new Error('The confirmed transaction is not pending.')
        const reservations = state.reservations.filter((r) => r.id !== pending.reservationId)
        let obligations = state.obligations
        if (track && !obligations.some((item) => item.obligation === track.obligation))
          obligations = [...obligations, { wallet: key, ...track }]
        const sequence = {
          ...existing,
          steps: [...existing.steps, { ...step, signature, recordedAt: now }],
          pending: null,
        }
        await save({ ...state, reservations, obligations, sequences: { ...state.sequences, [key]: sequence } }, now)
        return { ok: true, duplicate: false, sequence }
      }),

    // Records a Multiply obligation of a wallet that counts toward the debt cap (D8, FR-14).
    trackObligation: ({ wallet, obligation, market, now = Date.now() }) =>
      serial(async () => {
        const state = await load()
        if (state.obligations.some((item) => item.obligation === obligation)) return false
        await save(
          { ...state, obligations: [...state.obligations, { wallet: String(wallet), obligation, market }] },
          now,
        )
        return true
      }),
  }
}

export const nopalLoopStore = createNopalLoopStore()
