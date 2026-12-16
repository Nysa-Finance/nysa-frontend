// The browser never calls the Solana RPC (its key stays on the server): market data, account data and transactions all come from the backend.
import { reactive, markRaw } from 'vue'
import { getWallets } from '@wallet-standard/app'
import { getBase58Decoder, getSignatureFromTransaction, getTransactionDecoder } from '@solana/kit'
import {
  confirmedSwapAmountFromTransaction,
  pendingSwapChainOutcome,
  persistSignedSwapBeforeRelay,
} from './swap-recovery.js'
import {
  assertCanStartLendingAction,
  canResumeSetupRecovery,
  cancelConfirmedSetupRecovery,
  classifyPendingTransaction,
  markSetupTransactionConfirmed,
  pendingTransactionMatches,
  recoverConfirmedSetupTransaction,
  resumeConfirmedSetupContinuation,
  startVisibleReconciliationLoop,
} from './pending-reconciliation.js'
import { TOKENS, tok, tokensOf, vaultById, WALLETCONNECT_PROJECT_ID } from '../shared/config.js'
import { parsePoints } from '../shared/points.js'
import { pct } from '../shared/format.js'
import { liquidationBonusRange } from '../shared/finance.js'
import { loopPositionFullyClosed } from './loop-positions.js'
import { event, skipNextPageview } from './analytics.js'
import {
  fromBase64,
  isIOS,
  DEEPLINK_WALLETS,
  MWA_NAME,
  registerMobileWalletAdapter,
  deeplinkSession,
  connectUrl,
  signUrl,
  readDeeplinkReturn,
  signAllTransactionsUrl,
  clearDeeplinkSession,
} from './wallets.js'
import { createWalletConnectWallet } from './walletconnect.js'

const TOS_KEY = 'nysaTosAccepted.v1'
const WALLET_KEY = 'connectedWallet'
const PENDING_KEY = 'nysaPendingTx'
const SETUP_RECOVERY_KEY = 'nysaSetupRecovery'
const PLUME_MINT_KEY = 'nysaPlumeMint' // one Get nOPAL request, from build to status
const CHAIN = 'solana:mainnet'
const ACCOUNT_REFRESH_MS = 60_000 // right after a transaction it refreshes at once
const CONFIRM_TIMEOUT_MS = 90_000
const ACTION_BUILD_LEASE_MS = 60_000
const ACTION_BUILD_HEARTBEAT_MS = 10_000
const ACTION_RESERVATION_LOCK = 'nysa-lending-action-reservation'
const ACTION_TERMINAL_PREFIX = 'nysaActionTerminal.'
const SWAP_TERMINAL_PREFIX = 'nysaSwapTerminal.'

const safe = (fn, fallback = null) => {
  try {
    return fn()
  } catch {
    return fallback
  }
}

let activeLendingActionReservation = null
let lendingActionReservationSequence = 0
let actionBuildLeaseTimer = null
let actionBuildLeaseOwner = null
let actionBuildLeaseRenewing = false

function hasActionReservationLock() {
  return typeof safe(() => globalThis.navigator?.locks?.request) === 'function'
}

const requiresFeatureActionLock = (action) => !!(action?.loopAction || (action?.swapFlow && action?.swapFlowStage))
const requiresPendingActionLock = (pending) => requiresFeatureActionLock(pending?.params)

function withActionReservationLock(callback, required = true) {
  const locks = globalThis.navigator?.locks
  if (typeof locks?.request !== 'function') {
    if (!required) return callback()
    throw actionReservationLockUnavailable()
  }
  return locks.request(ACTION_RESERVATION_LOCK, { mode: 'exclusive' }, callback)
}

function actionReservationLockUnavailable() {
  const error = new Error(
    'Safe cross-tab transaction locking is unavailable. Use a secure browser with Web Locks enabled.',
  )
  error.code = 'ACTION_RESERVATION_LOCK_UNAVAILABLE'
  return error
}

function withPendingActionLock(callback, pendingHint = null) {
  const pending = pendingHint ?? persistedLendingPending()
  return withActionReservationLock(callback, requiresPendingActionLock(pending))
}

function canCancelBuildReservation(pending) {
  const idTimestamp = Number.parseInt(String(pending?.reservationId ?? '').split('-')[0], 36)
  const createdAt = Number.isSafeInteger(pending?.createdAt) ? pending.createdAt : idTimestamp
  const expiresAt = Number.isSafeInteger(pending?.leaseExpiresAt)
    ? pending.leaseExpiresAt
    : createdAt + ACTION_BUILD_LEASE_MS
  return (
    (!requiresPendingActionLock(pending) || hasActionReservationLock()) &&
    !activeLendingActionReservation &&
    pending?.status === 'preparing' &&
    pending.phase === 'building' &&
    !pending.signature &&
    Number.isSafeInteger(expiresAt) &&
    Date.now() >= expiresAt
  )
}

export const state = reactive({
  tosAccepted: safe(() => localStorage.getItem(TOS_KEY) === '1', false),
  loaded: false,
  loading: true,
  error: null,
  walletError: null,
  reserves: {},
  rewards: {},
  address: null,
  balances: {},
  balancesBaseUnits: {},
  sol: null,
  positions: {},
  positionsBaseUnits: {},
  loopPositions: [], // never merged into the vanilla token-keyed fields
  loopPositionReadStatus: {}, // absent positions are authoritative only when every configured read succeeded
  claimable: {},
  vaults: {},
  stats: null, // { tvl, depositors } (server/stats.js)
  vaultPositions: {},
  walletName: null,
  wallets: [],
  connectOpen: false,
  connectError: null, // shown when the connect window reopens (WalletConnect failed while Reown's modal was up)
  points: { board: null, error: null },
  handoff: null,
  lendingPending: safe(() => JSON.parse(localStorage.getItem(PENDING_KEY))),
  lendingActionBusy: false,
  nopalRounds: null, // the lever-up sequence on record and the wallet's position (GET /api/nopal-loop/sequence)
  lendingBuildCancelable: safe(() => canCancelBuildReservation(JSON.parse(localStorage.getItem(PENDING_KEY))), false),
  lendingSetupRecovery: safe(() => JSON.parse(localStorage.getItem(SETUP_RECOVERY_KEY))),
  setupRecoveryBusy: false,
  swapPending: safe(() => JSON.parse(localStorage.getItem('nysaPendingSwap'))),
  plumeMint: safe(() => JSON.parse(localStorage.getItem(PLUME_MINT_KEY))),
  swapOutcome: safe(() => JSON.parse(localStorage.getItem('nysaSwapFlowOutcome'))),
  blockedWallet: null,
  localFork: false, // on a local fork wallets only sign and the backend sends: a wallet would send to mainnet
  swapVisible: false, // SWAP_WALLETS beta: the server decides who can swap
  feeBps: null, // Nysa's swap fee (NYSA_FEE_BPS), from /api/swap-readiness
  loopVisible: false, // LOOP_WALLETS: the loop shows to those wallets only while it is off for everyone
  loopBeta: false, // the wallet is in LOOP_WALLETS: it also sees betaOnly loops (config.js)
})

// Wallet objects stay outside Vue reactivity (they hold private fields).
let wallet = null
let account = null
const usable = (w) =>
  w.chains.includes(CHAIN) && 'standard:connect' in w.features && 'solana:signAndSendTransaction' in w.features
const sendSigned = async (tx) =>
  (
    await api('/api/tx/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tx, wallet: account.address }),
    })
  ).signature
const walletConnect = WALLETCONNECT_PROJECT_ID ? markRaw(createWalletConnectWallet(sendSigned)) : null
function scanWallets() {
  const ws = getWallets().get().filter(usable)
  state.wallets = [
    ...ws.filter((w) => w.name === 'Phantom'),
    ...ws.filter((w) => w.name !== 'Phantom'),
    ...(walletConnect ? [walletConnect] : []),
  ].map(markRaw)
}

// iOS Safari has no wallet extensions: Phantom and Solflare are reached through their deeplink protocol.
export const deeplinkWallets = () => (isIOS && !state.wallets.some((w) => !w.walletconnect) ? DEEPLINK_WALLETS : [])
const deeplinkWallet = (name) => ({ name, deeplink: true })

export function acceptTos() {
  safe(() => localStorage.setItem(TOS_KEY, '1'))
  state.tosAccepted = true
}

// A token lent in two markets has a reserve and a position in each; only its price and wallet balance are shared.
export const reserveOf = (m, id) => state.reserves[m.id]?.[id]
export const priceOf = (id) => Object.values(state.reserves).find((r) => r[id])?.[id].price ?? tok(id).price
export const rewardAprOf = (m, id) => state.rewards[m.id]?.[id]?.apr ?? 0
export const boostNote = (m, id, supplyApy) =>
  `${pct(supplyApy)} deposit APY + ${pct(rewardAprOf(m, id))} ${state.rewards[m.id]?.[id]?.rewards.map((x) => x.symbol).join(' + ')} rewards APR`

export const vaultApyNote = (v) =>
  `${pct(v.supplyApy)} deposit APY + ${pct(v.rewardsApy)} ${v.rewards?.symbol ?? ''} rewards APY, auto-compounded`

// Governance changes risk parameters (Market Updates), so the live on-chain values win over config.js.
export function riskOf(m, pair) {
  const c = reserveOf(m, pair.collateral)
  const l = reserveOf(m, pair.liability)
  return {
    ...pair,
    ...(c && { maxLtv: c.maxLtv, liqLtv: c.liqLtv, supplyCap: c.supplyCap }),
    // Kamino takes the larger min and max bonus of the two reserves.
    ...(c &&
      l && {
        maxDiscount: Math.max(c.maxDiscount, l.maxDiscount),
        minDiscount: Math.max(c.minDiscount ?? 0, l.minDiscount ?? 0),
      }),
    ...(l && { borrowCap: l.borrowCap }),
  }
}

// What a liquidator really gets: the configured max bonus is often unreachable.
export function bonusText(m, pair) {
  const r = riskOf(m, pair)
  const { low, high } = liquidationBonusRange(r.minDiscount, r.maxDiscount, r.liqLtv)
  const p = (v) => `${+v.toFixed(2)}%`
  return low === high ? p(high) : `${p(low)}–${p(high)}`
}
export const irmOf = (m, id) => (m.loans.includes(id) ? (reserveOf(m, id)?.irm ?? null) : null)

export function rowOf(m, id) {
  const r = reserveOf(m, id)
  if (!r) return null
  return {
    reserve: r,
    walletBalance: state.balances[id] ?? 0,
    ...(state.positions[m.id]?.[id] ?? { supplied: 0, borrowed: 0, maxWithdraw: 0 }),
  }
}

const MARKET_POLL_MS = 30_000
const STREAM_RETRY_MS = 60_000 // after the server refused the stream (too many connections)
let marketAt = 0 // a slow poll mustn't overwrite a newer push
function showMarket(s) {
  if (s.updatedAt < marketAt) return
  marketAt = s.updatedAt
  state.reserves = s.reserves
  state.vaults = s.vaults ?? {}
  state.stats = s.stats ?? null
  state.rewards = s.rewards
  state.localFork = s.localFork === true
  state.loaded = true
  state.loading = false
  state.error = null
}

let poll = null
async function pollMarket() {
  try {
    const res = await fetch('/api/market')
    if (!res.ok) throw new Error(`Server responded ${res.status}`)
    showMarket(await res.json())
  } catch {
    if (!state.loaded) {
      state.loading = false
      state.error = 'the server is not reachable'
    }
  }
}
function startPolling() {
  if (poll) return
  pollMarket()
  poll = setInterval(pollMarket, MARKET_POLL_MS)
}
function stopPolling() {
  clearInterval(poll)
  poll = null
}

function listenMarket() {
  const es = new EventSource('/api/events')
  es.addEventListener('market', (e) => {
    stopPolling()
    showMarket(JSON.parse(e.data))
  })
  es.onerror = () => {
    startPolling() // EventSource reconnects a dropped stream by itself; meanwhile poll
    if (es.readyState === EventSource.CLOSED) setTimeout(listenMarket, STREAM_RETRY_MS) // refused: it won't retry
  }
}

// 502/503/504: the backend is restarting (a deploy). Asked once more, except a signed transaction, never sent twice.
const UNREACHABLE = [502, 503, 504]
async function api(path, init) {
  let res = await fetch(path, init)
  // Sends spend a one-time authorization: a second try only finds it used and hides the first answer.
  if (UNREACHABLE.includes(res.status) && !['/api/tx/send', '/api/swap-send', '/api/loop-send'].includes(path)) {
    await new Promise((r) => setTimeout(r, 2500))
    res = await fetch(path, init)
  }
  const body = await res.json().catch(() => ({}))
  if (res.status === 403 && body.blocked) refuseWallet()
  if (!res.ok) {
    const error = new Error(
      body.error ??
        (UNREACHABLE.includes(res.status)
          ? "Nysa's server is not reachable right now, please try again in a few seconds."
          : `Server responded ${res.status}`),
    )
    error.status = res.status
    error.body = body
    throw error
  }
  return body
}

function refuseWallet() {
  state.blockedWallet = state.address
  disconnect()
}

// fresh: skip the server's per-wallet cache (after a transaction).
export async function loadAccount(fresh = false) {
  const addr = state.address
  if (!addr) return
  try {
    const a = await api(`/api/account/${addr}${fresh ? '?fresh' : ''}`)
    if (state.address !== addr) return // switched wallet meanwhile
    state.balances = a.balances
    state.balancesBaseUnits = a.balancesBaseUnits ?? {}
    state.sol = a.sol ?? null
    state.positions = a.positions
    state.positionsBaseUnits = a.positionsBaseUnits ?? {}
    state.loopPositions = a.loopPositions ?? []
    state.loopPositionReadStatus = a.loopPositionReadStatus ?? {}
    state.claimable = a.claimable
    state.vaultPositions = a.vaults ?? {}
    state.walletError = null
    return a
  } catch (e) {
    console.error('[account]', e)
    state.walletError = e.message
  }
}

function setAccount(w, acc) {
  wallet = w
  account = acc
  state.address = acc?.address ?? null
  state.walletName = acc ? w.name : null
  state.balances = {}
  state.balancesBaseUnits = {}
  state.sol = null
  state.positions = {}
  state.positionsBaseUnits = {}
  state.loopPositions = []
  state.loopPositionReadStatus = {}
  state.claimable = {}
  state.vaultPositions = {}
  state.walletError = null
  if (acc) loadAccount()
  loadSwapVisibility()
}

async function loadSwapVisibility() {
  const addr = state.address
  const r = await api(`/api/swap-readiness${addr ? `?wallet=${addr}` : ''}`).catch(() => null)
  if (Number.isSafeInteger(r?.feeBps)) state.feeBps = r.feeBps
  if (state.address === addr) {
    state.swapVisible = r?.visible === true
    state.loopVisible = r?.loopVisible === true
    state.loopBeta = r?.loopBeta === true
  }
}

async function connectWith(w, silent) {
  const { accounts } = await w.features['standard:connect'].connect(silent ? { silent: true } : undefined)
  const acc = accounts.find((a) => a.chains.includes(CHAIN)) ?? accounts[0]
  if (!acc) throw new Error(`${w.name} returned no Solana account`)
  setAccount(w, acc)
  w.features['standard:events']?.on('change', ({ accounts: next }) => {
    if (next && wallet === w) setAccount(w, next[0] ?? null)
  })
  safe(() => localStorage.setItem(WALLET_KEY, w.name))
}

export async function connectWallet(w) {
  await connectWith(w, false)
  event(
    'Wallet connected',
    w.name === MWA_NAME
      ? { wallet: 'Wallet app', via: 'android-app' }
      : w.walletconnect
        ? { wallet: 'WalletConnect', via: 'walletconnect' }
        : { wallet: w.name, via: 'extension' },
  )
  state.connectOpen = false
}

// Call it straight from a tap: browsers block navigation not started by the user.
export const connectDeeplink = (name) => location.assign(connectUrl(name))

export async function disconnect() {
  if (wallet?.deeplink) clearDeeplinkSession()
  try {
    await wallet?.features?.['standard:disconnect']?.disconnect()
  } catch {
    /* wallet already gone */
  }
  setAccount(null, null)
  safe(() => localStorage.removeItem(WALLET_KEY))
}

async function eagerConnect() {
  if (state.address) return
  const dl = deeplinkSession()
  if (dl) return setAccount(deeplinkWallet(dl.wallet), { address: dl.address })
  const name = safe(() => localStorage.getItem(WALLET_KEY))
  const w = name && state.wallets.find((x) => x.name === name)
  if (!w) return
  try {
    await connectWith(w, true)
  } catch {
    /* no longer authorised */
  }
}

async function confirmed(signature) {
  const until = Date.now() + CONFIRM_TIMEOUT_MS
  while (Date.now() < until) {
    const s = await api(`/api/tx/${signature}`)
    if (s.status === 'confirmed') return s.slot
    if (s.status === 'failed') throw new Error(`Transaction failed on-chain: ${s.error}`)
    await new Promise((r) => setTimeout(r, 1500))
  }
  throw new Error(`Transaction ${signature} was not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s`)
}

const buildTx = (params) =>
  api('/api/tx', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...params, wallet: params.wallet ?? account.address }),
  })

const ACTION_LABELS = {
  deposit: 'Deposit',
  withdraw: 'Withdraw',
  borrow: 'Borrow',
  repay: 'Repay',
  claim: 'Claim rewards',
  liquidate: 'Liquidate',
  'vault-deposit': 'Deposit',
  'vault-withdraw': 'Withdraw',
  'loop-open': 'Open loop',
  'loop-close': 'Full close',
  'loop-setup': 'Initialize Kamino metadata',
}
const labelOf = (p) =>
  `${ACTION_LABELS[p.kind]}${p.vault ? ` ${vaultById(p.vault)?.name ?? ''}` : p.token ? ` ${tok(p.token).name}` : ''}`
function trackSuccess(p) {
  if (p.kind === 'claim') event('Rewards claimed', { market: p.market })
  else if (p.kind.startsWith('vault-'))
    event(p.kind === 'vault-deposit' ? 'Vault deposit' : 'Vault withdraw', { vault: p.vault })
  else if (p.kind === 'liquidate') event('Liquidation', { market: p.market })
  else if (p.token) event(p.kind[0].toUpperCase() + p.kind.slice(1), { token: tok(p.token).name })
}

// Deeplink wallets (iOS): every signature is a round trip to the wallet app, and the page reloads on return.
const SWAP_PENDING_KEY = 'nysaPendingSwap'
let cancelPending = null
let reconcilingSwap = false
let reconcilingFlowAmount = false
let reconcilingLending = false
let stopActiveReconciliation = null
const base64 = (bytes) => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function persistedSwapPending() {
  return safe(() => JSON.parse(localStorage.getItem(SWAP_PENDING_KEY)))
}

function swapTerminalFor(pending) {
  if (typeof pending?.reservationId !== 'string' || !pending.signature) return null
  const terminal = safe(() => JSON.parse(localStorage.getItem(`${SWAP_TERMINAL_PREFIX}${pending.reservationId}`)))
  if (
    terminal?.reservationId !== pending.reservationId ||
    terminal.signature !== pending.signature ||
    terminal.wallet !== pending.wallet
  )
    return null
  return terminal
}

function rememberSwapTerminal(pending, outcome) {
  if (
    typeof pending?.reservationId !== 'string' ||
    !pending.signature ||
    !pending.wallet ||
    typeof pending.signedTransactionBase64 !== 'string'
  )
    return
  localStorage.setItem(
    `${SWAP_TERMINAL_PREFIX}${pending.reservationId}`,
    JSON.stringify({
      reservationId: pending.reservationId,
      signature: pending.signature,
      wallet: pending.wallet,
      status: outcome.status,
      error: outcome.error ?? null,
      amountBaseUnits: outcome.amountBaseUnits ?? null,
      completedAt: Date.now(),
    }),
  )
}

function writeSwapPending(pending, allowInitial = false) {
  const current = persistedSwapPending()
  if (current && (current.reservationId !== pending?.reservationId || current.wallet !== pending?.wallet)) {
    throw pendingActionError('A different swap reservation is pending. Reconcile it before continuing.')
  }
  if (!current) {
    const relayStatusCanUseTerminal =
      pending?.status === 'submitted' ||
      pending?.status === 'rejected' ||
      (pending?.status === 'relay-unknown' && pending.relayErrorCode === 'RELAY_TRANSPORT_UNKNOWN')
    const terminal = relayStatusCanUseTerminal ? swapTerminalFor(pending) : null
    if (terminal) return { ...pending, terminalOutcome: terminal }
    if (!allowInitial || !['wallet-prompt', 'awaiting-signature'].includes(pending?.status)) {
      throw pendingActionError('The swap reservation was cleared before its relay outcome was stored.')
    }
  }
  if (current?.signature && pending?.signature && current.signature !== pending.signature) {
    throw pendingActionError('The swap signature changed after signing.')
  }
  localStorage.setItem(SWAP_PENDING_KEY, JSON.stringify(pending))
  state.swapPending = pending
  return pending
}

function persistSwapPending(pending) {
  return withActionReservationLock(() => writeSwapPending(pending), true)
}

function clearSwapPending(reservationId, signature = null, terminalOutcome = null) {
  return withActionReservationLock(() => {
    const current = persistedSwapPending()
    if (
      !current ||
      (reservationId && current.reservationId !== reservationId) ||
      (signature && current.signature !== signature)
    )
      return false
    if (terminalOutcome) rememberSwapTerminal(current, terminalOutcome)
    safe(() => localStorage.removeItem(SWAP_PENDING_KEY))
    state.swapPending = null
    return true
  }, true)
}

function settleSwapPending(pending, terminalOutcome) {
  return withActionReservationLock(() => {
    const current = persistedSwapPending()
    if (!current) {
      const terminal = swapTerminalFor(pending)
      if (terminal) return terminal
      throw pendingActionError('The swap reservation was cleared without a matching terminal signature.')
    }
    if (
      current.reservationId !== pending.reservationId ||
      current.wallet !== pending.wallet ||
      current.signature !== pending.signature
    ) {
      throw pendingActionError('A different swap reservation or signature is now pending.')
    }
    rememberSwapTerminal(current, terminalOutcome)
    safe(() => localStorage.removeItem(SWAP_PENDING_KEY))
    state.swapPending = null
    return {
      reservationId: current.reservationId,
      wallet: current.wallet,
      ...terminalOutcome,
    }
  }, true)
}

function assertNoPendingSwapAction() {
  if (persistedSwapPending()) {
    throw pendingActionError('A swap may still be pending. Reconcile it before starting another action.')
  }
}

function persistedLendingPending() {
  return safe(() => JSON.parse(localStorage.getItem(PENDING_KEY)))
}

function persistLendingPending(pending) {
  localStorage.setItem(PENDING_KEY, JSON.stringify(pending))
  state.lendingPending = pending
  state.lendingBuildCancelable = canCancelBuildReservation(pending)
}

function stopActionBuildLease(id) {
  if (id && actionBuildLeaseOwner !== id) return
  if (actionBuildLeaseTimer) clearInterval(actionBuildLeaseTimer)
  actionBuildLeaseTimer = null
  actionBuildLeaseOwner = null
}

function startActionBuildLease(id) {
  stopActionBuildLease()
  actionBuildLeaseOwner = id
  actionBuildLeaseTimer = setInterval(async () => {
    if (actionBuildLeaseRenewing) return
    actionBuildLeaseRenewing = true
    try {
      const renewed = await withPendingActionLock(() => {
        const pending = persistedLendingPending()
        if (
          pending?.reservationId !== id ||
          pending.status !== 'preparing' ||
          pending.phase !== 'building' ||
          !Number.isSafeInteger(pending.leaseExpiresAt) ||
          pending.leaseExpiresAt <= Date.now()
        )
          return false
        persistLendingPending({
          ...pending,
          leaseExpiresAt: Math.max(Date.now() + ACTION_BUILD_LEASE_MS, pending.leaseExpiresAt + 1),
        })
        return true
      })
      if (!renewed) {
        stopActionBuildLease(id)
        state.lendingBuildCancelable = canCancelBuildReservation(persistedLendingPending())
      }
    } catch {
      stopActionBuildLease(id)
      state.lendingBuildCancelable = canCancelBuildReservation(persistedLendingPending())
    } finally {
      actionBuildLeaseRenewing = false
    }
  }, ACTION_BUILD_HEARTBEAT_MS)
}

function persistedSetupRecovery() {
  return safe(() => JSON.parse(localStorage.getItem(SETUP_RECOVERY_KEY)))
}

function persistSetupRecovery(recovery) {
  localStorage.setItem(SETUP_RECOVERY_KEY, JSON.stringify(recovery))
  state.lendingSetupRecovery = recovery
}

function clearSetupRecovery(signature) {
  const recovery = persistedSetupRecovery()
  if (!recovery || (signature && recovery.signature !== signature)) return false
  safe(() => localStorage.removeItem(SETUP_RECOVERY_KEY))
  state.lendingSetupRecovery = null
  return true
}

function clearLendingPending(signature = null, id = null, expected = null) {
  return withPendingActionLock(() => clearPendingUnderLock(id, signature, expected))
}

function pendingActionError(
  message = 'Another action may still be pending. Reconcile it before starting another action.',
) {
  const error = new Error(message)
  error.code = 'PENDING_TRANSACTION'
  return error
}

function actionTerminalFor(pending) {
  if (typeof pending?.reservationId !== 'string' || !pending.signature) return null
  const terminal = safe(() => JSON.parse(localStorage.getItem(`${ACTION_TERMINAL_PREFIX}${pending.reservationId}`)))
  if (
    terminal?.reservationId !== pending.reservationId ||
    terminal.signature !== pending.signature ||
    terminal.wallet !== pending.wallet
  )
    return null
  return terminal
}

function rememberActionTerminal(pending, status, error = null) {
  if (
    typeof pending?.reservationId !== 'string' ||
    !pending.signature ||
    !pending.wallet ||
    typeof pending.signedTransactionBase64 !== 'string'
  )
    return
  localStorage.setItem(
    `${ACTION_TERMINAL_PREFIX}${pending.reservationId}`,
    JSON.stringify({
      reservationId: pending.reservationId,
      signature: pending.signature,
      wallet: pending.wallet,
      status,
      error: error ?? null,
      completedAt: Date.now(),
    }),
  )
}

function applyActionTerminalToHandoff(pending, terminal) {
  const label = labelOf(pending.params)
  if (terminal.status === 'confirmed') state.handoff = { status: 'success', label, signature: terminal.signature }
  else if (terminal.status === 'failed')
    state.handoff = {
      status: 'error',
      label,
      error: `Transaction failed on-chain: ${terminal.error ?? 'Unknown chain error.'}`,
    }
  else if (terminal.status === 'setup-confirmed') {
    state.handoff = {
      status: 'error',
      label,
      error: 'Account setup confirmed. Choose Resume to sign the requested action, or Cancel to stop.',
    }
  }
}

function settleLendingPending(pending, status, error = null) {
  return withPendingActionLock(() => {
    const current = persistedLendingPending()
    if (!pendingTransactionMatches(pending, current, pending.wallet)) return false
    rememberActionTerminal(pending, status, error)
    return clearPendingUnderLock(pending.reservationId, pending.signature, pending)
  }, pending)
}

function reservationId() {
  lendingActionReservationSequence++
  const nonce = safe(
    () => crypto.randomUUID(),
    `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`,
  )
  return `${Date.now().toString(36)}-${lendingActionReservationSequence.toString(36)}-${nonce}`
}

function writeActionReservationUnderLock(id, values = {}) {
  const pending = persistedLendingPending()
  if (pending?.reservationId !== id)
    throw pendingActionError('The action reservation changed. Reconcile the current transaction before continuing.')
  if (values.status === 'wallet-prompt' && (pending.status !== 'preparing' || pending.phase !== 'building')) {
    throw pendingActionError('The build reservation is no longer eligible for wallet signing.')
  }
  if (
    values.status === 'preparing' &&
    !(
      (pending.status === 'preparing' && pending.phase === 'building') ||
      (pending.status === 'submitted' && pending.final === false)
    )
  ) {
    throw pendingActionError('The action reservation cannot return to build state.')
  }
  if (values.status === 'submitted' && pending.status !== 'wallet-prompt') {
    throw pendingActionError('The wallet prompt reservation changed before its signature was stored.')
  }
  if (values.status === 'relay-unknown' && pending.status !== 'wallet-prompt') {
    throw pendingActionError('The wallet prompt reservation changed before its unknown outcome was stored.')
  }
  const next = { ...pending, ...values }
  if (next.status === 'preparing' && next.phase === 'building') {
    next.leaseExpiresAt = Math.max(Date.now() + ACTION_BUILD_LEASE_MS, (pending.leaseExpiresAt ?? 0) + 1)
  } else {
    next.leaseExpiresAt = null
  }
  persistLendingPending(next)
  if (next.status === 'preparing' && next.phase === 'building') startActionBuildLease(id)
  else stopActionBuildLease(id)
  return next
}

function updateActionReservation(id, values = {}) {
  return withPendingActionLock(() => writeActionReservationUnderLock(id, values))
}

function persistActionPending(id, pending) {
  return withPendingActionLock(() => {
    const current = persistedLendingPending()
    if (current?.reservationId !== id || pending?.reservationId !== id) {
      const relayStatusCanUseTerminal =
        pending?.status === 'submitted' ||
        pending?.status === 'rejected' ||
        (pending?.status === 'relay-unknown' && pending.relayErrorCode === 'RELAY_TRANSPORT_UNKNOWN')
      const terminal = relayStatusCanUseTerminal ? actionTerminalFor(pending) : null
      if (current?.reservationId !== id && pending?.reservationId === id && terminal) {
        applyActionTerminalToHandoff(pending, terminal)
        return { ...pending, terminalOutcome: terminal }
      }
      throw pendingActionError('The transaction reservation changed before its signed state was saved.')
    }
    const allowedFrom = {
      'signed-pending': ['wallet-prompt', 'awaiting-signature'],
      submitted: ['signed-pending'],
      'relay-unknown': ['signed-pending'],
      rejected: ['signed-pending'],
    }
    if (!allowedFrom[pending.status]?.includes(current.status)) {
      throw pendingActionError('The transaction reservation changed before its signature state was saved.')
    }
    persistLendingPending(pending)
    stopActionBuildLease(id)
    return pending
  })
}

function refreshLendingBuildCancelable() {
  state.lendingBuildCancelable = canCancelBuildReservation(persistedLendingPending())
}

async function promoteActionReservationToWalletPrompt(id, values = {}) {
  return withPendingActionLock(() => {
    const pending = persistedLendingPending()
    if (pending?.reservationId !== id || pending.status !== 'preparing' || pending.phase !== 'building') {
      throw pendingActionError('The build reservation was cancelled or replaced before wallet signing.')
    }
    if (!Number.isSafeInteger(pending.leaseExpiresAt) || pending.leaseExpiresAt <= Date.now()) {
      throw pendingActionError('The build reservation lease expired before wallet signing.')
    }
    const status = values.status === 'awaiting-signature' ? 'awaiting-signature' : 'wallet-prompt'
    return writeActionReservationUnderLock(id, { ...values, status, leaseExpiresAt: null })
  })
}

function clearPendingUnderLock(id = null, signature = null, expected = null) {
  const pending = persistedLendingPending()
  if (
    !pending ||
    (id && pending.reservationId !== id) ||
    (signature && pending.signature !== signature) ||
    (!id && !signature && !expected)
  )
    return false
  if (
    expected &&
    (pending.status !== expected.status ||
      pending.wallet !== expected.wallet ||
      pending.final !== expected.final ||
      JSON.stringify(pending.params) !== JSON.stringify(expected.params) ||
      pending.reservationId !== expected.reservationId)
  )
    return false
  safe(() => localStorage.removeItem(PENDING_KEY))
  state.lendingPending = null
  state.lendingBuildCancelable = false
  stopActionBuildLease(id ?? pending.reservationId)
  return true
}

function clearActionReservation(id) {
  return withPendingActionLock(() => clearPendingUnderLock(id))
}

export async function cancelLendingBuildReservation() {
  return withPendingActionLock(() => {
    const pending = persistedLendingPending()
    if (!canCancelBuildReservation(pending) || typeof pending.reservationId !== 'string') return false
    if (!clearPendingUnderLock(pending.reservationId)) return false
    state.handoff = {
      status: 'error',
      label: labelOf(pending.params ?? { kind: pending.kind }),
      error:
        'The transaction build was interrupted before wallet signing. No transaction was sent. You can retry the action.',
    }
    return true
  })
}

// 4100: the wallet refused before signing because the site's permission lapsed (Phantom after a lock or account switch).
const walletUnauthorized = (error) => error?.code === 4100 || /not been authorized/i.test(error?.message ?? '')

async function reauthorized(request) {
  try {
    return await request()
  } catch (error) {
    if (!walletUnauthorized(error) || wallet?.deeplink) throw error
    await connectWith(wallet, false)
    return request()
  }
}

function definiteWalletRejection(error) {
  return (
    error?.code === 4001 ||
    error?.code === 'ACTION_REJECTED' ||
    walletUnauthorized(error) ||
    /user rejected|user denied|rejected by (?:the )?user|transaction rejected|cancelled|canceled/i.test(
      error?.message ?? '',
    )
  )
}

function preserveUnknownWalletSend(id, error) {
  const pending = persistedLendingPending()
  if (pending?.reservationId !== id) return
  return updateActionReservation(id, {
    status: 'relay-unknown',
    phase: 'send-outcome-unknown',
    signature: null,
    sendError: String(error?.message ?? 'Wallet send outcome is unknown.').slice(0, 240),
  })
}

function saveSwapOutcome(outcome) {
  const { tx, signedTransactionBase64, intentId, ...safeOutcome } = outcome
  state.swapOutcome = safeOutcome
  safe(() => localStorage.setItem('nysaSwapFlowOutcome', JSON.stringify(safeOutcome)))
}

// A swap reservation's id starts with its creation time in base 36.
const swapAge = (pending) => Date.now() - Number.parseInt(String(pending?.reservationId).split('-')[0], 36)

async function settleSwapChainOutcome(signature, pending) {
  const chain = await api(`/api/tx/${signature}`)
  let classified = pendingSwapChainOutcome(
    { ...pending, signature },
    {
      ...chain,
      wallet: pending.wallet,
      outputMint: pending.outputMint,
    },
  )
  // The swap's blockhash expires about 90 s after the build, so a signature the chain still doesn't know can never land.
  if (classified.status === 'pending' && swapAge(pending) > 3 * 60_000) {
    classified = { status: 'failed', signature, error: 'The transaction expired before landing. No funds moved.' }
  }
  if (classified.status === 'pending') return classified
  const terminal = await settleSwapPending(pending, classified)
  const outcome = { ...pending, ...terminal }
  const symbol = (mint) => Object.values(TOKENS).find((t) => t.mint === mint)?.name
  if (classified.status === 'confirmed')
    event('Swap', { from: symbol(pending.inputMint), to: symbol(pending.outputMint) })
  else event('Transaction failed', { action: 'swap', reason: 'error' })
  state.swapPending = null
  saveSwapOutcome(outcome)
  if (classified.status === 'confirmed') await loadAccount(true)
  return outcome
}

function applySwapTerminalToHandoff(pending, terminal) {
  const outcome = { ...pending, ...terminal }
  state.swapPending = null
  saveSwapOutcome(outcome)
  state.handoff =
    terminal.status === 'confirmed'
      ? { status: 'success', label: 'Swap', signature: terminal.signature }
      : { status: 'error', label: 'Swap', error: `Swap failed on-chain: ${terminal.error ?? 'Unknown chain error.'}` }
  return outcome
}

async function confirmedSwapOutcome(signature, pending) {
  try {
    await confirmed(signature)
  } catch (error) {
    if (!/failed on-chain/i.test(error.message)) throw error
  }
  const outcome = await settleSwapChainOutcome(signature, pending)
  if (outcome.status === 'pending')
    throw new Error('Swap signature is still pending. Do not rebuild until its outcome is reconciled.')
  if (outcome.status === 'failed') throw new Error(`Swap failed on-chain: ${outcome.error}`)
  return outcome
}

// Get nOPAL (Phase 3). The Nysa fee is signed with Plume's mint and held by the server: the mint is relayed first, and the
// fee is sent only once the mint confirms on Solana. The record lives in localStorage, so a reload resumes it.
const persistedPlumeMint = () => safe(() => JSON.parse(localStorage.getItem(PLUME_MINT_KEY)))
function writePlumeMint(record) {
  safe(() => localStorage.setItem(PLUME_MINT_KEY, JSON.stringify(record)))
  state.plumeMint = record
}
export function dismissPlumeMint() {
  safe(() => localStorage.removeItem(PLUME_MINT_KEY))
  state.plumeMint = null
}

// Builds the request on the server (fee, Plume's verified mint, intents) and asks the wallet to sign it.
export async function startPlumeMint(amountUsdc) {
  if (!wallet || !account || !state.address) throw new Error('Connect a Solana wallet to continue.')
  const signer = account.address
  if (persistedPlumeMint()) throw pendingActionError('A Get nOPAL may still be pending. Finish it first.')
  if (persistedLendingPending() || persistedSwapPending())
    throw pendingActionError('Another transaction may still be pending. Reconcile it first.')
  const built = await api('/api/plume/mint/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      wallet: signer,
      amountUsdc: String(amountUsdc),
      signing: wallet.deeplink ? 'single' : 'split',
    }),
  })
  if (state.address !== signer || account?.address !== signer)
    throw new Error('The connected wallet changed while the request was built.')
  writePlumeMint({
    groupId: built.groupId,
    wallet: signer,
    signing: built.signing,
    promptCount: built.promptCount,
    mintUsdc: built.mintUsdc,
    feeUsdc: built.feeUsdc,
    feeBps: built.feeBps,
    expectedNopal: built.expectedNopal,
    expiresAt: built.expiresAt,
    mint: built.mint,
    fee: built.fee,
    stage: 'awaiting-signature',
    signedMint: null,
    signedFee: null,
    signature: null,
    status: null,
    solanaMint: null,
    feeState: null,
    feeReason: null,
    feeSignature: null,
  })
  return continuePlumeMint()
}

// Signs the waiting request: one wallet call for both transactions when the wallet takes two inputs, otherwise one
// prompt each. Nothing is sent before both are signed.
export async function continuePlumeMint() {
  const record = persistedPlumeMint()
  if (record?.stage !== 'awaiting-signature') throw new Error('No Get nOPAL is waiting for a signature.')
  if (record.expiresAt <= Date.now()) {
    dismissPlumeMint()
    throw new Error('The Get nOPAL build expired. Start it again.')
  }
  if (state.address !== record.wallet || account?.address !== record.wallet)
    throw new Error('The connected wallet changed. Start Get nOPAL again.')
  if (wallet.deeplink) {
    const url = record.fee ? signAllTransactionsUrl([record.mint.tx, record.fee.tx]) : signUrl(record.mint.tx)
    state.handoff = { status: 'ready', label: 'Get nOPAL', wallet: wallet.name, url }
    return { status: 'pending' }
  }
  const sign = wallet.features['solana:signTransaction']?.signTransaction
  if (typeof sign !== 'function') {
    dismissPlumeMint()
    throw new Error('This wallet cannot sign Get nOPAL. Use a wallet that supports signTransaction.')
  }
  const mintInput = { account, chain: CHAIN, transaction: fromBase64(record.mint.tx) }
  const feeInput = record.fee ? { account, chain: CHAIN, transaction: fromBase64(record.fee.tx) } : null
  const inputs = feeInput ? [mintInput, feeInput] : [mintInput]
  let outputs
  try {
    outputs = await reauthorized(() => sign(...inputs))
  } catch (error) {
    if (definiteWalletRejection(error) || !feeInput) {
      dismissPlumeMint()
      throw error
    }
    // A wallet that does not take two inputs at once: one prompt each.
    outputs = [...(await sign(mintInput)), ...(await sign(feeInput))]
  }
  if (feeInput && outputs?.length === 1) {
    try {
      outputs = [outputs[0], ...(await reauthorized(() => sign(feeInput)))]
    } catch (error) {
      dismissPlumeMint()
      throw error
    }
  }
  const signedMint = outputs?.[0]?.signedTransaction
  const signedFee = feeInput ? outputs?.[1]?.signedTransaction : null
  if (!(signedMint instanceof Uint8Array) || (feeInput && !(signedFee instanceof Uint8Array))) {
    dismissPlumeMint()
    throw new Error('The wallet did not return every signed Get nOPAL transaction.')
  }
  if (state.address !== record.wallet || account?.address !== record.wallet) {
    dismissPlumeMint()
    throw new Error('The connected wallet changed while Get nOPAL was being signed.')
  }
  return relayPlumeMint({
    ...record,
    signedMint: base64(signedMint),
    signedFee: signedFee ? base64(signedFee) : null,
  })
}

// The mint's signature, from its signed bytes (its first signature). Kept with the request, so a request that stops part way
// (a reload, a lost reply) can be found on Plume again. null when the bytes do not decode.
function signatureOf(signedBase64) {
  try {
    return getSignatureFromTransaction(getTransactionDecoder().decode(fromBase64(signedBase64)))
  } catch {
    return null
  }
}

// Persist the request before the relay, so a reload knows it may have been sent. The mint is sent once; a 4xx answer means
// nothing was sent, so the request is dropped. Anything else (a 5xx, a lost reply, a reload mid-send) leaves it unknown,
// with the mint's signature when there is one: Plume is asked about that signature until it answers. The signed bytes are
// not kept in storage once the send has been attempted.
async function relayPlumeMint(record) {
  const { signedMint, signedFee, ...rest } = record
  const signature = signatureOf(signedMint)
  writePlumeMint({ ...rest, stage: 'sending', signature })
  let sent
  try {
    sent = await api('/api/plume/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: record.wallet,
        groupId: record.groupId,
        mint: { tx: signedMint, intentId: record.mint.intentId },
        fee: record.fee ? { tx: signedFee, intentId: record.fee.intentId } : null,
      }),
    })
  } catch (error) {
    if (error.status >= 400 && error.status < 500) dismissPlumeMint()
    else
      writePlumeMint({
        ...rest,
        stage: 'unknown',
        signature: error.body?.mintSignature ?? signature,
        error: error.message,
      })
    throw error
  }
  writePlumeMint({ ...rest, stage: 'sent', signature: sent.mintSignature, feeState: sent.fee ?? null })
  loadAccount(true).catch(() => {})
  return { status: 'sent', signature: sent.mintSignature }
}

// Wallet return from the deeplink: both transactions in one return (sign-all), or the mint alone when there is no fee.
export async function resumePlumeDeeplink(ret) {
  const record = persistedPlumeMint()
  if (record?.stage !== 'awaiting-signature') return
  if (ret.error) {
    dismissPlumeMint()
    state.handoff = { status: 'error', label: 'Get nOPAL', error: ret.error }
    return
  }
  if (state.address !== record.wallet) {
    dismissPlumeMint()
    state.handoff = {
      status: 'error',
      label: 'Get nOPAL',
      error: 'The connected wallet changed while Get nOPAL was open.',
    }
    return
  }
  const expected = record.fee ? 2 : 1
  const signed =
    ret.action === 'sign-all' ? ret.signedAll : ret.action === 'sign' && expected === 1 ? [ret.signed] : null
  if (signed?.length !== expected) {
    dismissPlumeMint()
    state.handoff = { status: 'error', label: 'Get nOPAL', error: 'Unexpected wallet response, start Get nOPAL again.' }
    return
  }
  state.handoff = { status: 'sending', label: 'Get nOPAL' }
  try {
    await relayPlumeMint({
      ...record,
      signedMint: signed[0],
      signedFee: record.fee ? signed[1] : null,
    })
    state.handoff = null
  } catch (error) {
    state.handoff = { status: 'error', label: 'Get nOPAL', error: error.message }
  }
}

// Whether the server runs Get nOPAL (PLUME_NEST_API is set). Read without a wallet: it says nothing about the caller.
export const plumeAvailable = () => api('/api/plume/available')

// The status of a sent request, or of an unknown one that has a signature: the mint on Solana, the fee's state (held, sent,
// dropped, or unknown when the server no longer knows the hold), and Plume's status. `status` is Plume's mapped status
// (completed, failed, refunded, or pending); `plumeStatus` is the word Plume gave.
export async function refreshPlumeMint() {
  const record = persistedPlumeMint()
  const open = record?.stage === 'sent' || (record?.stage === 'unknown' && !!record.signature)
  if (!open) return record
  const res = await api(`/api/plume/status/${record.signature}?wallet=${record.wallet}`)
  // Plume has not indexed a request that was never acknowledged: it stays unknown until Plume knows it, or it is dismissed.
  if (record.stage === 'unknown' && res.notFound) return record
  const keptFeeState = ['sent', 'dropped', 'none'].includes(record.feeState) ? record.feeState : 'unknown'
  const next = {
    ...record,
    stage: 'sent',
    status: res.status ?? null,
    plumeStatus: res.overallStatus ?? null,
    solanaMint: res.solana?.mint ?? record.solanaMint ?? null,
    // No hold on the server (it restarted, or the hold aged out): the fee's outcome is no longer known.
    feeState: res.fee?.state ?? keptFeeState,
    feeReason: res.fee?.reason ?? null,
    feeSignature: res.fee?.signature ?? null,
  }
  writePlumeMint(next)
  if (next.status === 'completed' && record.status !== 'completed') loadAccount(true).catch(() => {})
  return next
}

export const quotePlumeMint = (amountUsdc) =>
  api('/api/plume/mint/quote', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wallet: state.address, amountUsdc: String(amountUsdc) }),
  })

// Settled: Plume's final status, a Solana failure of the mint (the fee was not taken), or a hold the server has lost. A
// fee being sent or dropped does not settle it: Plume's status still decides.
export const plumeMintSettled = (record) =>
  record?.stage === 'sent' &&
  (['completed', 'refunded', 'failed'].includes(record.status) ||
    ['failed', 'expired', 'unconfirmed'].includes(record.solanaMint) ||
    record.feeState === 'unknown')

// On load: an unsigned request past its window is dropped; a request that was being sent is unknown until dismissed.
export function reconcilePlumeMint() {
  const record = persistedPlumeMint()
  if (!record) return
  if (record.stage === 'awaiting-signature' && record.expiresAt <= Date.now()) return dismissPlumeMint()
  if (record.stage === 'sending') return writePlumeMint({ ...record, stage: 'unknown' })
  state.plumeMint = record
}

export async function signAndSendSwap({ built, request, outputTokenId, flow, flowAmountBaseUnits } = {}) {
  if (!hasActionReservationLock()) throw actionReservationLockUnavailable()
  if (!wallet || !account || !state.address) throw new Error('Connect a Solana wallet to continue.')
  const signerAddress = account.address
  if (!built?.tx || !built.intentId || built.expiresAt <= Date.now())
    throw new Error('The swap build expired. Build it again before signing.')
  if (state.address !== request.wallet || signerAddress !== request.wallet)
    throw new Error('The connected wallet changed after the quote. Build the swap again.')
  const id = reservationId()
  const pending = {
    reservationId: id,
    wallet: state.address,
    outputTokenId,
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    amountBaseUnits: request.amountBaseUnits,
    flow,
    primaryAmountBaseUnits: flowAmountBaseUnits ?? null,
    stage: flow === 'withdraw-sell' ? 'sell' : 'swap',
  }
  await withActionReservationLock(() => {
    if (persistedLendingPending())
      throw pendingActionError('A lending action may still be pending. Reconcile it before starting a swap.')
    if (persistedSwapPending())
      throw pendingActionError('A previous swap may still be pending. Reconcile it before starting another swap.')
    writeSwapPending(
      {
        ...pending,
        intentId: built.intentId,
        tx: built.tx,
        status: wallet.deeplink ? 'awaiting-signature' : 'wallet-prompt',
      },
      true,
    )
  }, true)
  if (wallet.deeplink) {
    state.handoff = { status: 'ready', label: 'Swap', wallet: wallet.name, url: signUrl(built.tx) }
    return { status: 'pending' }
  }
  const sign = wallet.features['solana:signTransaction']?.signTransaction
  if (typeof sign !== 'function') {
    await clearSwapPending(id)
    throw new Error('This wallet has no validated sign-only route for the Nysa swap relay.')
  }
  let signed
  try {
    signed = await reauthorized(() =>
      sign({
        account,
        chain: CHAIN,
        transaction: fromBase64(built.tx),
        options: { preflightCommitment: 'confirmed', minContextSlot: built.minContextSlot ?? undefined },
      }),
    )
  } catch (error) {
    await clearSwapPending(id) // signTransaction cannot broadcast the transaction
    event('Transaction failed', { action: 'swap', reason: definiteWalletRejection(error) ? 'rejected' : 'error' })
    throw error
  }
  const signedTransaction = signed?.[0]?.signedTransaction
  if (!(signedTransaction instanceof Uint8Array)) {
    await clearSwapPending(id)
    throw new Error('The wallet did not return a signed swap transaction.')
  }
  if (state.address !== signerAddress || account?.address !== signerAddress) {
    await clearSwapPending(id)
    throw new Error('The connected wallet changed while the swap was being signed.')
  }
  const relayed = await persistSignedSwapBeforeRelay({
    pending: { ...pending, intentId: built.intentId },
    signedTransaction,
    persist: persistSwapPending,
    relay: async ({ signedTransaction: bytes }) =>
      api('/api/swap-send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tx: base64(bytes), wallet: signerAddress, intentId: built.intentId }),
      }),
  })
  if (relayed.terminalOutcome) {
    const outcome = applySwapTerminalToHandoff(pending, relayed.terminalOutcome)
    if (outcome.status === 'failed') throw new Error(`Swap failed on-chain: ${outcome.error}`)
    return outcome
  }
  if (relayed.pending.status === 'rejected') {
    await clearSwapPending(id, relayed.pending.signature)
    saveSwapOutcome({ ...pending, status: 'rejected', signature: relayed.pending.signature })
    throw relayed.error
  }
  if (relayed.error) throw relayed.error
  return confirmedSwapOutcome(relayed.pending.signature, relayed.pending)
}
async function deeplinkStep(
  params,
  { resumeFromSetupSignature = null, reservationId: actionReservationId = null } = {},
) {
  const built = await buildTx(params)
  const intentExpiresAt = params.loopAction ? built?.expiresAt : built?.intentExpiresAt
  if (!built?.intentId || !Number.isFinite(intentExpiresAt) || intentExpiresAt <= Date.now()) {
    throw new Error('The transaction authorization expired before wallet signing. Build it again.')
  }
  if (state.address !== params.wallet || account?.address !== params.wallet)
    throw new Error('The connected wallet changed while the transaction was being prepared.')
  if (
    resumeFromSetupSignature &&
    !canResumeSetupRecovery(
      persistedSetupRecovery(),
      persistedLendingPending(),
      resumeFromSetupSignature,
      actionReservationId,
    )
  ) {
    throw new Error('Confirmed account setup changed while the action was being prepared.')
  }
  assertCanStartLendingAction(persistedLendingPending(), params, resumeFromSetupSignature, actionReservationId)
  await promoteActionReservationToWalletPrompt(actionReservationId, {
    final: built.final,
    status: 'awaiting-signature',
    phase: 'wallet-prompt',
    setupRecoverySignature: resumeFromSetupSignature,
    intentId: built.intentId,
  })
  if (state.address !== params.wallet || account?.address !== params.wallet) {
    await clearActionReservation(actionReservationId)
    throw new Error('The connected wallet changed before the wallet handoff opened.')
  }
  state.handoff = {
    status: 'ready',
    label: labelOf(params) + (built.final ? '' : ' · account setup (1 of 2)'),
    wallet: wallet.name,
    url: signUrl(built.tx),
  }
}
export async function cancelHandoff() {
  const lendingPending = persistedLendingPending()
  if (lendingPending?.status === 'awaiting-signature') {
    try {
      const cleared = await clearLendingPending(lendingPending.signature, lendingPending.reservationId, lendingPending)
      if (!cleared) throw pendingActionError('The wallet handoff changed before it could be cancelled.')
    } catch (error) {
      state.handoff = { status: 'error', label: labelOf(lendingPending.params), error: error.message }
      return false
    }
    if (lendingPending.params?.swapFlow) saveLendingFlowOutcome(lendingPending.params, 'rejected').catch(() => {})
  }
  const pendingSwap = safe(() => JSON.parse(localStorage.getItem(SWAP_PENDING_KEY)))
  if (pendingSwap?.status === 'awaiting-signature') {
    try {
      if (!(await clearSwapPending(pendingSwap.reservationId)))
        throw pendingActionError('The swap handoff changed before it could be cancelled.')
    } catch (error) {
      state.handoff = { status: 'error', label: 'Swap', error: error.message }
      return false
    }
    saveSwapOutcome({ ...pendingSwap, status: 'rejected' })
  }
  state.handoff = null
  cancelPending?.(new Error('Transaction cancelled'))
  cancelPending = null
  return true
}
export const dismissHandoff = () => {
  state.handoff = null
}

export async function resumeLendingSetupRecovery() {
  const recovery = persistedSetupRecovery()
  const activePending = persistedLendingPending()
  if (!canResumeSetupRecovery(recovery, activePending, recovery?.signature)) {
    state.handoff = {
      status: 'error',
      label: 'Account setup',
      error: 'Resolve the current transaction before resuming account setup.',
    }
    return false
  }
  if (!wallet || !account || state.address !== recovery.wallet || account.address !== recovery.wallet) {
    state.handoff = {
      status: 'error',
      label: labelOf(recovery.params),
      error: 'Reconnect the wallet that confirmed account setup to continue.',
    }
    return false
  }
  if (state.setupRecoveryBusy) return false
  state.setupRecoveryBusy = true
  try {
    const continuation = await resumeConfirmedSetupContinuation({
      pending: recovery,
      chain: { status: 'confirmed' },
      wallet,
      accountAddress: account.address,
      userInitiated: true,
      continueDeeplink: async (params, setupSignature) => {
        await runAction(params, { resumeFromSetupSignature: setupSignature, handoffOnly: true })
      },
      continueDesktop: async (params, setupSignature) => {
        state.handoff = { status: 'sending', label: labelOf(params) }
        return await runAction(params, { resumeFromSetupSignature: setupSignature })
      },
    })
    if (continuation.mode === null) {
      state.handoff = {
        status: 'error',
        label: labelOf(recovery.params),
        error: 'Reconnect a wallet with transaction signing to resume account setup.',
      }
      return false
    }
    if (continuation.mode === 'deeplink') return true
    if (!continuation.result || state.address !== recovery.wallet || account?.address !== recovery.wallet) return false
    trackSuccess(recovery.params)
    if (recovery.params?.swapFlow) await saveLendingFlowOutcome(recovery.params, 'confirmed', continuation.result)
    state.handoff = { status: 'success', label: labelOf(recovery.params), signature: continuation.result }
    await loadAccount(true)
    return true
  } catch (error) {
    if (recovery.params?.swapFlow && !persistedLendingPending()) {
      const rejected = /reject|cancel/i.test(error?.message)
      await saveLendingFlowOutcome(recovery.params, rejected ? 'rejected' : 'failed').catch(() => {})
    }
    state.handoff = {
      status: 'error',
      label: labelOf(recovery.params),
      error: error?.message ?? 'The wallet did not complete the action. You can resume or cancel account setup.',
    }
    return false
  } finally {
    state.setupRecoveryBusy = false
  }
}

export function cancelLendingSetupRecovery() {
  const recovery = persistedSetupRecovery()
  const activePending = persistedLendingPending()
  const cancellation = cancelConfirmedSetupRecovery(recovery, activePending)
  if (!cancellation) {
    state.handoff = {
      status: 'error',
      label: 'Account setup',
      error: 'A transaction is still unresolved. Reconcile it before cancelling setup recovery.',
    }
    return false
  }
  const currentOutcome = state.swapOutcome
  const sameFlowOutcome =
    currentOutcome?.wallet === cancellation.outcome?.wallet &&
    currentOutcome?.flow === cancellation.outcome?.flow &&
    currentOutcome?.stage === cancellation.outcome?.stage &&
    currentOutcome?.market === cancellation.outcome?.market
  if (cancellation.outcome && (!currentOutcome || sameFlowOutcome || state.address === cancellation.outcome.wallet)) {
    saveSwapOutcome(cancellation.outcome)
  }
  clearSetupRecovery(cancellation.signature)
  return true
}

async function saveLendingFlowOutcome(params, status, signature = null) {
  const walletAddress = params?.wallet ?? account?.address
  if (!params?.swapFlow || !params?.swapFlowStage || !walletAddress) return
  if (state.address !== walletAddress || account?.address !== walletAddress) return
  const market = params.market
  const token = params.token
  let amountBaseUnits = params.flowAmountBaseUnits ?? null
  let finalStatus = status
  if (status === 'confirmed' && params.swapFlowStage === 'withdraw') {
    try {
      const transaction = signature ? await api(`/api/tx/${signature}`) : null
      if (
        state.address !== walletAddress ||
        account?.address !== walletAddress ||
        params.market !== market ||
        params.token !== token
      )
        return
      amountBaseUnits = confirmedSwapAmountFromTransaction(transaction, walletAddress, tok(params.token).mint)
    } catch {
      finalStatus = 'confirmed-amount-unknown'
      amountBaseUnits = null
    }
  }
  saveSwapOutcome({
    wallet: walletAddress,
    market,
    flow: params.swapFlow,
    stage: params.swapFlowStage,
    status: finalStatus,
    amountBaseUnits,
    signature,
    token,
  })
  return true
}

async function resumeDeeplink(ret) {
  const swapPending = safe(() => JSON.parse(localStorage.getItem(SWAP_PENDING_KEY)))
  if (swapPending?.status === 'awaiting-signature') {
    if (ret.error) {
      if (!(await clearSwapPending(swapPending.reservationId))) return
      saveSwapOutcome({ ...swapPending, status: 'rejected' })
      event('Transaction failed', { action: 'swap', reason: 'rejected' })
      state.handoff = { status: 'error', label: 'Swap', error: ret.error }
      return
    }
    if (state.address !== swapPending.wallet) {
      state.handoff = { status: 'error', label: 'Swap', error: 'The connected wallet changed while the swap was open.' }
      return
    }
    state.handoff = { status: 'sending', label: 'Swap' }
    try {
      const relayed = await persistSignedSwapBeforeRelay({
        pending: swapPending,
        signedTransaction: fromBase64(ret.signed),
        persist: persistSwapPending,
        relay: async ({ signedTransaction }) =>
          api('/api/swap-send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tx: base64(signedTransaction),
              wallet: state.address,
              intentId: swapPending.intentId,
            }),
          }),
      })
      if (relayed.terminalOutcome) {
        applySwapTerminalToHandoff(swapPending, relayed.terminalOutcome)
        return
      }
      if (relayed.pending.status === 'rejected') {
        await clearSwapPending(swapPending.reservationId, relayed.pending.signature)
        saveSwapOutcome({ ...swapPending, status: 'rejected', signature: relayed.pending.signature })
        throw relayed.error
      }
      if (relayed.error) {
        state.handoff = {
          status: 'error',
          label: 'Swap',
          error:
            'Relay outcome is unknown. Keep this page open while Nysa checks the signed transaction before allowing another swap.',
        }
        return
      }
      const outcome = await confirmedSwapOutcome(relayed.pending.signature, relayed.pending)
      state.handoff =
        outcome.status === 'confirmed'
          ? { status: 'success', label: 'Swap', signature: relayed.pending.signature }
          : { status: 'error', label: 'Swap', error: outcome.error }
      saveSwapOutcome(outcome)
    } catch (error) {
      state.handoff = { status: 'error', label: 'Swap', error: error.message }
    }
    return
  }
  const pending = persistedLendingPending()
  if (!pending) return
  const params = pending.params
  const label = labelOf(params)
  if (pending.status !== 'awaiting-signature' && pending.signature) {
    await reconcilePendingLendingFlow()
    return
  }
  if (pending.status !== 'awaiting-signature') return
  if (ret.error) {
    try {
      const cleared = await clearLendingPending(pending.signature, pending.reservationId, pending)
      if (!cleared) throw pendingActionError('The wallet handoff changed before its rejection was saved.')
    } catch (error) {
      state.handoff = { status: 'error', label, error: error.message }
      return
    }
    state.handoff = { status: 'error', label, error: ret.error }
    if (params?.swapFlow) await saveLendingFlowOutcome(params, 'rejected').catch(() => {})
    event('Transaction failed', { action: params.kind, reason: 'rejected' })
    return
  }
  if (state.address !== pending.wallet || account?.address !== pending.wallet) {
    state.handoff = {
      status: 'error',
      label,
      error: 'Reconnect the wallet that signed this transaction before Nysa can relay it.',
    }
    return
  }
  state.handoff = { status: 'sending', label }
  try {
    const relayed = await persistSignedSwapBeforeRelay({
      pending,
      signedTransaction: fromBase64(ret.signed),
      persist: (next) => persistActionPending(pending.reservationId, next),
      relay: async ({ signedTransaction }) =>
        api(params.loopAction ? '/api/loop-send' : '/api/tx/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tx: base64(signedTransaction), wallet: pending.wallet, intentId: pending.intentId }),
        }),
    })
    if (state.address !== pending.wallet || account?.address !== pending.wallet) return
    if (relayed.terminalOutcome) {
      applyActionTerminalToHandoff(relayed.pending, relayed.terminalOutcome)
      return
    }
    if (relayed.pending.status === 'rejected') {
      const cleared = await clearLendingPending(relayed.pending.signature, relayed.pending.reservationId)
      if (!cleared) return
      if (params?.swapFlow) await saveLendingFlowOutcome(params, 'rejected', relayed.pending.signature).catch(() => {})
      state.handoff = {
        status: 'error',
        label,
        error: relayed.error?.message ?? 'The transaction was refused before relay.',
      }
      return
    }
    if (relayed.error) {
      state.handoff = {
        status: 'error',
        label,
        error:
          'Relay outcome is unknown. Keep this page open while Nysa checks the signed transaction before allowing another action.',
      }
      return
    }
    await reconcilePendingLendingFlow()
  } catch (error) {
    state.handoff = { status: 'error', label, error: error.message }
  }
  loadAccount(true)
}

async function reconcilePendingSwap() {
  if (reconcilingSwap) return
  const pending = safe(() => JSON.parse(localStorage.getItem(SWAP_PENDING_KEY)))
  // Never signed (the page reloaded while the wallet prompt was open): the server refuses its 15 s intent, so it can't land.
  if (
    pending &&
    !pending.signature &&
    ['wallet-prompt', 'awaiting-signature'].includes(pending.status) &&
    swapAge(pending) > 60_000
  ) {
    await clearSwapPending(pending.reservationId)
    return
  }
  if (
    !['submitted', 'signed-pending', 'relay-unknown'].includes(pending?.status) ||
    !pending.signature ||
    state.address !== pending.wallet
  )
    return
  state.swapPending = pending
  reconcilingSwap = true
  try {
    const outcome = await settleSwapChainOutcome(pending.signature, pending)
    if (outcome.status === 'failed')
      state.handoff = { status: 'error', label: 'Swap', error: `Swap failed on-chain: ${outcome.error}` }
    else if (outcome.status === 'confirmed')
      state.handoff = { status: 'success', label: 'Swap', signature: pending.signature }
  } catch (error) {
    console.warn('[swap] pending reconciliation unavailable', error?.message)
  } finally {
    reconcilingSwap = false
  }
}

async function reconcilePendingLendingFlow() {
  // The action running in this page confirms its own transaction and shows its own result; this is for one left over.
  if (reconcilingLending || state.lendingActionBusy) return
  const pending = persistedLendingPending()
  if (
    !['signed-pending', 'submitted', 'relay-unknown', 'setup-confirmed'].includes(pending?.status) ||
    !pending.signature ||
    state.address !== pending.wallet ||
    account?.address !== pending.wallet
  )
    return
  reconcilingLending = true
  try {
    const chain =
      pending.status === 'setup-confirmed' ? { status: 'confirmed' } : await api(`/api/tx/${pending.signature}`)
    const current = persistedLendingPending()
    if (
      !pendingTransactionMatches(pending, current, state.address) ||
      account?.address !== pending.wallet ||
      current?.market !== pending.market ||
      current?.kind !== pending.kind
    )
      return
    const outcome = classifyPendingTransaction(pending, chain)
    if (outcome.status === 'pending') return
    if (outcome.status === 'failed') {
      const cleared = await settleLendingPending(pending, 'failed', outcome.error)
      if (!cleared) return
      if (pending.params?.swapFlow) await saveLendingFlowOutcome(pending.params, 'failed', pending.signature)
      state.handoff = {
        status: 'error',
        label: labelOf(pending.params),
        error: `Transaction failed on-chain: ${outcome.error}`,
      }
      return
    }
    if (outcome.status === 'setup-confirmed') {
      const recovery = recoverConfirmedSetupTransaction(pending, { status: 'confirmed' })
      const cleared = await settleLendingPending(pending, 'setup-confirmed')
      if (!cleared) return
      persistSetupRecovery(recovery)
      state.handoff = {
        status: 'error',
        label: labelOf(pending.params),
        error: 'Account setup confirmed. Choose Resume to sign the requested action, or Cancel to stop.',
      }
      return
    }
    if (pending.params?.loopAction && pending.kind === 'loop-close') {
      const accountSnapshot = await loadAccount(true)
      if (
        !accountSnapshot ||
        !loopPositionFullyClosed(
          accountSnapshot.loopPositions,
          pending.params.positionId,
          accountSnapshot.loopPositionReadStatus,
          pending.params.market,
        )
      ) {
        state.handoff = {
          status: 'error',
          label: labelOf(pending.params),
          signature: pending.signature,
          error:
            'The close signature is confirmed, but the selected position still has debt or collateral. Nysa will keep reconciling it before allowing another action.',
        }
        return
      }
    }
    const cleared = await settleLendingPending(pending, 'confirmed')
    if (!cleared) return
    if (pending.setupRecoverySignature) clearSetupRecovery(pending.setupRecoverySignature)
    if (state.address !== pending.wallet || account?.address !== pending.wallet) return
    trackSuccess(pending.params)
    if (pending.params?.swapFlow) await saveLendingFlowOutcome(pending.params, 'confirmed', pending.signature)
    state.handoff = { status: 'success', label: labelOf(pending.params), signature: pending.signature }
    await loadAccount(true)
  } catch (error) {
    const stillRecorded = persistedLendingPending()
    if (stillRecorded) {
      state.handoff = {
        status: 'error',
        label: labelOf(pending.params),
        error:
          'The transaction may still be pending. Nysa will keep checking its signature before another action is allowed.',
      }
    }
    console.warn('[lending flow] pending reconciliation unavailable', error?.message)
  } finally {
    reconcilingLending = false
  }
}

// Only once Surfpool proves the signature absent and its blockhash expired.
export async function reconcileLocalPendingAction() {
  const pending = persistedLendingPending()
  if (
    !pending ||
    !['signed-pending', 'submitted', 'relay-unknown'].includes(pending.status) ||
    typeof pending.signedTransactionBase64 !== 'string' ||
    !pending.signature ||
    !pending.wallet
  )
    return false
  const result = await api('/api/tx/reconcile-local', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wallet: pending.wallet, signature: pending.signature, tx: pending.signedTransactionBase64 }),
  })
  if (result.status === 'pending') {
    state.handoff = {
      status: 'error',
      label: labelOf(pending.params),
      signature: pending.signature,
      error: 'Surfpool still considers this signed transaction valid. Nysa will keep reconciling it.',
    }
    return false
  }
  if (result.status === 'confirmed') {
    await reconcilePendingLendingFlow()
    return true
  }
  if (result.status !== 'failed' || !(await settleLendingPending(pending, 'failed', result.error))) return false
  state.handoff = {
    status: 'error',
    label: labelOf(pending.params),
    signature: pending.signature,
    error: `Local transaction dropped safely: ${result.error}`,
  }
  await loadAccount(true)
  return true
}

async function reconcileConfirmedFlowAmount() {
  if (reconcilingFlowAmount) return
  const pending = state.swapOutcome
  if (
    pending?.status !== 'confirmed-amount-unknown' ||
    pending.stage !== 'withdraw' ||
    !pending.signature ||
    state.address !== pending.wallet
  )
    return
  reconcilingFlowAmount = true
  try {
    const transaction = await api(`/api/tx/${pending.signature}`)
    const amountBaseUnits = confirmedSwapAmountFromTransaction(
      transaction,
      pending.wallet,
      tok(pending.token ?? 'svm-usdy').mint,
    )
    if (state.address !== pending.wallet || state.swapOutcome?.signature !== pending.signature) return
    saveSwapOutcome({ ...pending, status: 'confirmed', amountBaseUnits })
  } catch (error) {
    console.warn('[swap flow] confirmed amount reconciliation unavailable', error?.message)
  } finally {
    reconcilingFlowAmount = false
  }
}

async function reconcileActivePendingTransactions() {
  refreshLendingBuildCancelable()
  await reconcilePendingSwap()
  await reconcilePendingLendingFlow()
  await reconcileConfirmedFlowAmount()
}

// First-time setup comes back as a separate transaction (final: false): send it, wait, then ask for the action.
async function runAction(
  params,
  { resumeFromSetupSignature = null, handoffOnly = false, verifyConfirmed = null } = {},
) {
  if (activeLendingActionReservation) throw pendingActionError()
  const id = reservationId()
  activeLendingActionReservation = { reservationId: id, params }
  state.lendingActionBusy = true
  state.lendingBuildCancelable = false
  let owner
  try {
    if (!wallet || !account) throw new Error('Connect a Solana wallet to continue.')
    if (state.sol === 0)
      throw new Error(
        'This wallet needs a little SOL for Solana network fees and new account rent: add about 0.01 SOL (0.05 before a first supply or borrow) and try again.',
      )
    if (state.setupRecoveryBusy && !resumeFromSetupSignature) {
      throw pendingActionError('An account setup action is being resumed. Finish or cancel that action first.')
    }
    owner = account.address
    params = { ...params, wallet: owner }
    let resumeSignature = resumeFromSetupSignature
    const reservation = {
      reservationId: id,
      createdAt: Date.now(),
      leaseExpiresAt: Date.now() + ACTION_BUILD_LEASE_MS,
      wallet: owner,
      params,
      final: null,
      market: params.market,
      kind: params.kind,
      flow: params.swapFlow ?? null,
      stage: params.swapFlowStage ?? null,
      signature: null,
      status: 'preparing',
      phase: 'building',
      setupRecoverySignature: resumeSignature,
    }
    await withActionReservationLock(() => {
      assertNoPendingSwapAction()
      const existingPending = persistedLendingPending()
      if (resumeSignature && !canResumeSetupRecovery(persistedSetupRecovery(), existingPending, resumeSignature)) {
        throw pendingActionError('Confirmed account setup no longer matches the requested resume action.')
      }
      assertCanStartLendingAction(existingPending, params, resumeSignature)
      const setupRecovery = persistedSetupRecovery()
      if (setupRecovery && setupRecovery.signature !== resumeSignature) {
        throw pendingActionError('Confirmed account setup must be resumed or cancelled before another action.')
      }
      persistLendingPending(reservation)
    }, requiresFeatureActionLock(params))
    startActionBuildLease(id)

    if (wallet.deeplink) {
      // The page leaves for the wallet app from the handoff card; this promise only settles if the user cancels.
      await deeplinkStep(params, { resumeFromSetupSignature: resumeSignature, reservationId: id })
      if (handoffOnly) return null
      return await new Promise((_, reject) => {
        cancelPending = reject
      })
    }

    let minSlot = 0
    for (let step = 0; step < 3; step++) {
      await updateActionReservation(id, {
        status: 'preparing',
        phase: 'building',
        setupRecoverySignature: resumeSignature,
      })
      const built = await buildTx(params)
      const intentExpiresAt = params.loopAction ? built?.expiresAt : built?.intentExpiresAt
      if (
        (params.loopAction || (params.swapFlow && params.swapFlowStage)) &&
        (!built?.intentId || !Number.isFinite(intentExpiresAt) || intentExpiresAt <= Date.now())
      ) {
        throw new Error('The transaction authorization expired before wallet signing. Build it again.')
      }
      if (state.address !== owner || account?.address !== owner)
        throw new Error('The connected wallet changed while the transaction was being prepared.')
      if (
        resumeSignature &&
        !canResumeSetupRecovery(persistedSetupRecovery(), persistedLendingPending(), resumeSignature, id)
      ) {
        throw pendingActionError('Confirmed account setup changed while the action was being prepared.')
      }
      assertCanStartLendingAction(persistedLendingPending(), params, resumeSignature, id)
      // Flows (exact build intent) and, on a local fork, every action: the wallet would send it to mainnet, not the fork.
      if (params.loopAction || (params.swapFlow && params.swapFlowStage) || state.localFork) {
        const sign = wallet.features['solana:signTransaction']?.signTransaction
        if (typeof sign !== 'function')
          throw new Error('This wallet cannot safely sign a recoverable Nysa flow transaction.')
        await promoteActionReservationToWalletPrompt(id, {
          phase: 'wallet-sign',
          final: built.final,
          intentId: built.intentId,
        })
        if (state.address !== owner || account?.address !== owner) {
          await clearActionReservation(id)
          throw new Error('The connected wallet changed before signing.')
        }
        let signed
        try {
          signed = await sign({
            account,
            chain: CHAIN,
            transaction: fromBase64(built.tx),
            options: { preflightCommitment: 'confirmed', minContextSlot: Math.max(built.minContextSlot ?? 0, minSlot) },
          })
        } catch (error) {
          await clearActionReservation(id) // signTransaction cannot broadcast the transaction
          throw error
        }
        const signedTransaction = signed?.[0]?.signedTransaction
        if (!(signedTransaction instanceof Uint8Array)) {
          await clearActionReservation(id)
          throw new Error('The wallet did not return a signed transaction.')
        }
        if (state.address !== owner || account?.address !== owner) {
          await clearActionReservation(id)
          throw new Error('The connected wallet changed while the transaction was being signed.')
        }
        if (
          resumeSignature &&
          !canResumeSetupRecovery(persistedSetupRecovery(), persistedLendingPending(), resumeSignature, id)
        ) {
          await clearActionReservation(id)
          throw pendingActionError('Confirmed account setup changed while the action was being signed.')
        }
        assertCanStartLendingAction(persistedLendingPending(), params, resumeSignature, id)
        const pending = {
          ...reservation,
          wallet: owner,
          params,
          final: built.final,
          market: params.market,
          kind: params.kind,
          flow: params.swapFlow,
          stage: params.swapFlowStage,
          setupRecoverySignature: resumeSignature,
          intentId: built.intentId,
        }
        const relayed = await persistSignedSwapBeforeRelay({
          pending,
          signedTransaction,
          persist: (next) => persistActionPending(id, next),
          relay: async ({ signedTransaction: bytes }) =>
            api(params.loopAction ? '/api/loop-send' : '/api/tx/send', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ tx: base64(bytes), wallet: owner, intentId: built.intentId }),
            }),
        })
        if (state.address !== owner || account?.address !== owner)
          throw new Error('The connected wallet changed while the transaction was being relayed.')
        if (relayed.pending.status === 'rejected') {
          await clearActionReservation(id)
          const error = new Error(relayed.error?.message ?? 'The transaction was refused before relay.')
          error.code = 'TRANSACTION_REJECTED'
          error.status = relayed.error?.status ?? 400
          throw error
        }
        if (relayed.error)
          throw pendingActionError('Relay outcome is unknown. Reconcile the signed transaction before retrying.')
        try {
          minSlot = await confirmed(relayed.pending.signature)
        } catch (error) {
          if (/failed on-chain/i.test(error.message)) await clearActionReservation(id)
          throw error
        }
        if (state.address !== owner || account?.address !== owner)
          throw new Error('The connected wallet changed while the transaction was confirming.')
        if (built.final) {
          if (
            typeof verifyConfirmed === 'function' &&
            (await verifyConfirmed({ signature: relayed.pending.signature })) !== true
          ) {
            state.handoff = {
              status: 'error',
              label: labelOf(params),
              signature: relayed.pending.signature,
              error:
                'The transaction is confirmed, but its final position state is not verified. Nysa will keep reconciling before allowing another action.',
            }
            throw pendingActionError(
              'The transaction is confirmed, but the selected loop position has not verified a full close. Reconcile it before retrying.',
            )
          }
          await clearActionReservation(id)
          if (resumeSignature) clearSetupRecovery(resumeSignature)
          return relayed.pending.signature
        }
        resumeSignature = relayed.pending.signature
        persistSetupRecovery(markSetupTransactionConfirmed(relayed.pending))
        await updateActionReservation(id, {
          signature: null,
          final: null,
          status: 'preparing',
          phase: 'building',
          setupRecoverySignature: resumeSignature,
        })
        continue
      }

      const send = wallet.features['solana:signAndSendTransaction']?.signAndSendTransaction
      if (typeof send !== 'function') throw new Error('This wallet cannot send Solana transactions.')
      assertCanStartLendingAction(persistedLendingPending(), params, resumeSignature, id)
      await promoteActionReservationToWalletPrompt(id, { phase: 'wallet-prompt', final: built.final })
      if (state.address !== owner || account?.address !== owner) {
        await clearActionReservation(id)
        throw new Error('The connected wallet changed before sending.')
      }
      let sent
      try {
        sent = await reauthorized(() =>
          send({
            account,
            chain: CHAIN,
            transaction: fromBase64(built.tx),
            options: { preflightCommitment: 'confirmed', minContextSlot: Math.max(built.minContextSlot, minSlot) },
          }),
        )
      } catch (error) {
        if (definiteWalletRejection(error)) await clearActionReservation(id)
        else {
          await preserveUnknownWalletSend(id, error)
          throw pendingActionError('Wallet send outcome is unknown. Reconcile it before starting another action.')
        }
        throw error
      }
      let sig
      try {
        sig = getBase58Decoder().decode(sent?.[0]?.signature)
      } catch (error) {
        await preserveUnknownWalletSend(id, error)
        throw pendingActionError(
          'Wallet returned no usable signature. Send outcome is unknown; reconcile before retrying.',
        )
      }
      const pending = await updateActionReservation(id, {
        wallet: owner,
        params,
        final: built.final,
        market: params.market,
        kind: params.kind,
        flow: params.swapFlow ?? null,
        stage: params.swapFlowStage ?? null,
        signature: sig,
        status: 'submitted',
        phase: 'submitted',
        setupRecoverySignature: resumeSignature,
      })
      if (state.address !== owner || account?.address !== owner)
        throw new Error('The connected wallet changed after sending; the signature is saved for reconciliation.')
      try {
        minSlot = await confirmed(sig)
      } catch (error) {
        if (/failed on-chain/i.test(error.message)) await clearActionReservation(id)
        throw error
      }
      if (state.address !== owner || account?.address !== owner)
        throw new Error('The connected wallet changed while the transaction was confirming.')
      if (built.final) {
        await clearActionReservation(id)
        if (resumeSignature) clearSetupRecovery(resumeSignature)
        return sig
      }
      resumeSignature = sig
      persistSetupRecovery(markSetupTransactionConfirmed(pending))
      await updateActionReservation(id, {
        signature: null,
        final: null,
        status: 'preparing',
        phase: 'building',
        setupRecoverySignature: resumeSignature,
      })
    }
    throw new Error('Account setup did not complete, please try again')
  } catch (error) {
    const pending = persistedLendingPending()
    if (
      pending?.reservationId === id &&
      ((pending.status === 'preparing' && pending.phase === 'building') ||
        (pending.status === 'wallet-prompt' && pending.phase === 'wallet-sign'))
    ) {
      await clearActionReservation(id) // no economic transaction was sent on this path
    }
    throw error
  } finally {
    if (activeLendingActionReservation?.reservationId === id) activeLendingActionReservation = null
    stopActionBuildLease(id)
    state.lendingActionBusy = false
    state.lendingBuildCancelable = canCancelBuildReservation(persistedLendingPending())
  }
}

export async function sendKaminoAction(
  kind,
  { market, token, amount, amountBaseUnits, all, swapFlow, swapFlowStage, flowAmountBaseUnits, beforeBalanceBaseUnits },
) {
  const walletAddress = account?.address
  const params = {
    wallet: walletAddress,
    kind,
    market: market.id,
    token: token.token_id,
    amount,
    amountBaseUnits,
    all,
    swapFlow,
    swapFlowStage,
    flowAmountBaseUnits,
    beforeBalanceBaseUnits,
  }
  try {
    const sig = await runAction(params)
    trackSuccess(params)
    if (params.swapFlow) await saveLendingFlowOutcome(params, 'confirmed', sig)
    return sig
  } catch (e) {
    if (e?.code === 'PENDING_TRANSACTION' || e?.code === 'ACTION_RESERVATION_LOCK_UNAVAILABLE') throw e
    const pending = persistedLendingPending()
    const stillPending =
      pending?.wallet === walletAddress &&
      pending?.params?.swapFlow === swapFlow &&
      pending?.params?.swapFlowStage === swapFlowStage &&
      ['preparing', 'wallet-prompt', 'awaiting-signature', 'signed-pending', 'submitted', 'relay-unknown'].includes(
        pending.status,
      )
    if (params.swapFlow && !stillPending) {
      const rejected = e?.code === 'TRANSACTION_REJECTED' || /reject|cancel/i.test(e?.message)
      await saveLendingFlowOutcome(params, rejected ? 'rejected' : 'failed').catch(() => {})
    }
    event('Transaction failed', { action: kind, reason: /reject|cancel/i.test(e?.message) ? 'rejected' : 'error' })
    throw e
  }
}

export async function sendLoopAction(
  kind,
  { market, amount, leverage, previewId, acknowledgementKey, positionId } = {},
) {
  if (!['loop-open', 'loop-close'].includes(kind)) throw new Error('Unsupported loop action.')
  const walletAddress = account?.address
  const params = {
    wallet: walletAddress,
    kind,
    market,
    amount,
    leverage,
    previewId,
    acknowledgementKey,
    positionId,
    loopAction: true,
  }
  try {
    const signature = await runAction(params, {
      verifyConfirmed:
        kind === 'loop-close'
          ? async () => {
              const accountSnapshot = await loadAccount(true)
              return (
                !!accountSnapshot &&
                loopPositionFullyClosed(
                  accountSnapshot.loopPositions,
                  positionId,
                  accountSnapshot.loopPositionReadStatus,
                  market,
                )
              )
            }
          : null,
    })
    event(kind === 'loop-open' ? 'Multiply loop opened' : 'Multiply loop fully closed', { market })
    await loadAccount(true)
    return signature
  } catch (error) {
    if (error?.code === 'PENDING_TRANSACTION' || error?.code === 'ACTION_RESERVATION_LOCK_UNAVAILABLE') throw error
    event('Transaction failed', {
      action: kind,
      reason: /reject|cancel/i.test(error?.message ?? '') ? 'rejected' : 'error',
    })
    throw error
  }
}

export async function sendLoopSetup({ market } = {}) {
  const walletAddress = account?.address
  if (!walletAddress) throw new Error('Connect a Solana wallet before initializing Kamino metadata.')
  const params = { wallet: walletAddress, kind: 'loop-setup', market, loopAction: true }
  try {
    const signature = await runAction(params)
    await loadAccount(true)
    return signature
  } catch (error) {
    if (error?.code === 'PENDING_TRANSACTION' || error?.code === 'ACTION_RESERVATION_LOCK_UNAVAILABLE') throw error
    event('Kamino metadata setup failed', {
      reason: /reject|cancel/i.test(error?.message ?? '') ? 'rejected' : 'error',
    })
    throw error
  }
}

async function act(params) {
  try {
    const sig = await runAction(params)
    trackSuccess(params)
    return sig
  } catch (e) {
    event('Transaction failed', {
      action: params.kind,
      reason: /reject|cancel/i.test(e?.message) ? 'rejected' : 'error',
    })
    throw e
  }
}
export const sendVaultAction = (kind, vault, { amount, all }) => act({ kind, vault: vault.id, amount, all })
export const claimRewards = (market) => act({ kind: 'claim', market: market.id })

export const loadLiquidationInfo = (market, borrower) => api(`/api/liquidation/${market.id}/${borrower}`)
export async function previewLiquidation(market, borrower, amount) {
  if (!account) throw new Error('Connect a Solana wallet to continue.')
  return (await buildTx({ kind: 'liquidate', market: market.id, borrower, amount, preview: true })).quote
}
export const liquidate = (market, borrower, amount) => act({ kind: 'liquidate', market: market.id, borrower, amount })

let pointsReq = null
export function loadPoints() {
  pointsReq ??= fetch('/api/points', { headers: { accept: 'text/csv' } })
    .then((res) => {
      if (!res.ok) throw new Error(`Points source responded ${res.status}`)
      return res.text()
    })
    .then((csv) => {
      state.points.board = parsePoints(csv)
      state.points.error = null
    })
    .catch((e) => {
      state.points.error = e.message || 'Could not load Farm Points.'
      pointsReq = null
    })
  return pointsReq
}
export const myPoints = () => state.points.board?.rows.find((r) => r.address === state.address) ?? null

const once = (path) => {
  let req = null
  return () =>
    (req ??= api(path).catch((e) => {
      req = null
      throw e
    }))
}
export const loadApyHistory = once('/api/apy-history')
export const loadMarketUpdates = once('/api/market-updates')

export const loadAnalytics = () => api('/api/analytics')
export const loadLiquidations = () => api('/api/liquidations').then((a) => a.liquidations)

let started = false
export function start() {
  if (started) return
  started = true
  registerMobileWalletAdapter()
  scanWallets()
  getWallets().on('register', scanWallets)
  listenMarket()
  loadSwapVisibility()
  const ret = readDeeplinkReturn()
  if (ret) skipNextPageview()
  if (ret?.action === 'connect' && ret.error)
    state.handoff = { status: 'error', label: 'Connect wallet', error: ret.error }
  else if (ret?.action === 'connect') {
    setAccount(deeplinkWallet(ret.wallet), { address: ret.address })
    event('Wallet connected', { wallet: ret.wallet, via: 'ios-app' })
  }
  reconcilePlumeMint()
  eagerConnect()
    .then(async () => {
      if (
        ret?.action === 'sign-all' ||
        (ret?.action === 'sign' && persistedPlumeMint()?.stage === 'awaiting-signature')
      )
        await resumePlumeDeeplink(ret)
      else if (ret?.action === 'sign') await resumeDeeplink(ret)
      await reconcileActivePendingTransactions()
    })
    .catch((error) => console.warn('[wallet] reconnect failed', error?.message))
  setInterval(() => document.visibilityState === 'visible' && loadAccount(), ACCOUNT_REFRESH_MS)
  stopActiveReconciliation = startVisibleReconciliationLoop({
    reconcile: reconcileActivePendingTransactions,
    isVisible: () => document.visibilityState === 'visible',
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadAccount()
      reconcileActivePendingTransactions()
    }
  })
}

export function useTx() {
  const tx = reactive({ status: 'idle', steps: [], i: 0, error: null, signature: null, note: null })
  return {
    tx,
    reset: () => Object.assign(tx, { status: 'idle', steps: [], i: 0, error: null, signature: null, note: null }),
    async run(steps) {
      if (tx.status === 'running') return false
      Object.assign(tx, {
        status: 'running',
        steps: steps.map((s) => s.label),
        i: 0,
        error: null,
        signature: null,
        note: null,
      })
      for (const [i, s] of steps.entries()) {
        tx.i = i
        try {
          const sig = await s.run()
          if (typeof sig === 'string') tx.signature = sig
        } catch (e) {
          if (e?.message === 'Transaction cancelled') return ((tx.status = 'idle'), false) // the user's own Cancel on the wallet sheet
          tx.error = `${s.label} — ${/reject/i.test(e?.message) ? 'Transaction rejected in your wallet.' : (e?.message ?? 'Transaction failed')}`
          tx.status = 'error'
          loadAccount(true)
          return false
        }
      }
      tx.status = 'success'
      loadAccount(true)
      return true
    },
  }
}

// ---- nOPAL rounds (plan Phase 5): the lever-up sequence, one step per prompt, and the repay-and-withdraw close ----------
// The server builds and verifies each step and records it only after it confirms on Solana (D8). The client signs what the
// server built, relays it, and asks again. Nothing is signed for a step the server has not built.

const nopalOwner = () => {
  if (!wallet || !account?.address) throw new Error('Connect a Solana wallet to continue.')
  return account.address
}

// The sequence on record and the wallet's position, read from the server. Resume reads this again.
export async function loadNopalRounds() {
  if (!account?.address) return null
  state.nopalRounds = await api(`/api/nopal-loop/sequence?wallet=${encodeURIComponent(account.address)}`)
  return state.nopalRounds
}

// Starts the previewed plan (US-05). Nothing is built or signed here; the first step is built by runNopalStep.
export async function startNopalRounds({ fundingAmount, leverage, acknowledged = false } = {}) {
  const owner = nopalOwner()
  const reply = await api('/api/nopal-loop/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ wallet: owner, fundingAmount, leverage, acknowledged }),
  })
  state.nopalRounds = reply
  return reply
}

// One step: `lever` (the next round's prompt), `close` (repay from balance, then withdraw), `unwind` (withdraw, redeem through
// Plume, repay, withdraw the rest; Phase 6) or `stop`. The step is built by the server; this signs it, relays it and asks the
// server to confirm and record it. A refused signature sends nothing.
// A redemption (unwind steps redeem, redeem-instant, redeem-standard) moves nOPAL out of the wallet at once. It is not signed
// until the user has confirmed the figures shown for it: without `confirmed`, or when the rebuilt redemption differs from the
// one confirmed (a fresh quote, RISK-08), this returns { status: 'needs-confirm', redemption } and sends nothing.
function sameRedemption(a, b) {
  return (
    !!a &&
    !!b &&
    a.mode === b.mode &&
    a.nopal === b.nopal &&
    a.expectedUsdc === b.expectedUsdc &&
    a.feeUsdc === b.feeUsdc &&
    a.settlementHours === b.settlementHours
  )
}
export async function runNopalStep(mode = 'lever', { confirmed = null } = {}) {
  if (!['lever', 'close', 'unwind', 'stop'].includes(mode)) throw new Error('Unknown nOPAL step.')
  if (!hasActionReservationLock()) throw actionReservationLockUnavailable()
  return withActionReservationLock(async () => {
    if (activeLendingActionReservation || state.lendingActionBusy) throw pendingActionError()
    const owner = nopalOwner()
    state.lendingActionBusy = true
    try {
      const next = await api('/api/nopal-loop/next', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: owner, mode }),
      })
      if (!next.tx) {
        await loadNopalRounds()
        return { status: next.step, ...next }
      }
      if (next.redemption && !sameRedemption(confirmed, next.redemption))
        return { status: 'needs-confirm', mode, intentId: next.intentId, redemption: next.redemption }
      if (wallet.deeplink)
        throw new Error('This wallet cannot sign nOPAL rounds in the app. Use a wallet that supports signing here.')
      const sign = wallet.features['solana:signTransaction']?.signTransaction
      if (typeof sign !== 'function')
        throw new Error('This wallet cannot sign nOPAL rounds. Use a wallet that supports signTransaction.')
      let outputs
      try {
        outputs = await reauthorized(() => sign({ account, chain: CHAIN, transaction: fromBase64(next.tx) }))
      } catch (error) {
        if (definiteWalletRejection(error)) event('Transaction failed', { action: `nopal-${mode}`, reason: 'rejected' })
        throw error
      }
      const signed = outputs?.[0]?.signedTransaction
      if (!(signed instanceof Uint8Array)) throw new Error('The wallet did not return the signed transaction.')
      if (account?.address !== owner) throw new Error('The connected wallet changed while the step was being signed.')
      const sent = await api('/api/nopal-loop/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wallet: owner, intentId: next.intentId, tx: base64(signed) }),
      })
      await loadNopalRounds()
      loadAccount(true).catch(() => {})
      return sent
    } finally {
      state.lendingActionBusy = false
    }
  })
}
