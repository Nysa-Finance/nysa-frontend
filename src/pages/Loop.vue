<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  loadNopalRounds,
  runNopalStep,
  sendLoopAction,
  sendLoopSetup,
  startNopalRounds,
  state,
  priceOf,
  useTx,
} from '../store.js'
import { LOOP_ENABLED, LOOPS, loopById, loopByMarket, loopMarket, swapTokens, tok } from '../../shared/config.js'
import { amt, pct, usd, num, cleanAmount, leverageText as lev } from '../../shared/format.js'
import { floorTo } from '../../shared/finance.js'
import { loopPreviewRequestMatches } from '../loop-preview-request.js'
import { selectedLoopCloseReadiness } from '../loop-positions.js'
import TokenIcon from '../components/TokenIcon.vue'
import LoopTable from '../components/LoopTable.vue'
import LoopPositionCard from '../components/LoopPositionCard.vue'
import LoopEarnings from '../components/LoopEarnings.vue'
import GetNopal from '../components/GetNopal.vue'
import NopalRounds from '../components/NopalRounds.vue'
import TxProgress from '../components/TxProgress.vue'
import NotFound from './NotFound.vue'

const route = useRoute()
const router = useRouter()
// /loop lists the loops (or your positions), /loop/<id> opens one. One component, so the progress sheet survives the move.
const asset = computed(() => route.params.asset || null)
const loop = computed(() => loopById(asset.value) ?? LOOPS[0]) // the open form's loop
const coll = computed(() => tok(loop.value.collateral)) // also what funds the loop: only the borrowed debt is swapped into more
const debt = computed(() => tok(loop.value.debt))
const fundingAmount = ref('')
// At most 6 decimals, as every other panel: a 9-decimal token (oTFY) would show 0.047368319; Max leaves under 1e-6 behind.
const inputDecimals = computed(() => Math.min(coll.value.decimals, 6))
watch(fundingAmount, (v) => {
  fundingAmount.value = cleanAmount(v, inputDecimals.value)
})
const leverage = ref(loop.value.maxLeverage)
watch(loop, (l) => {
  leverage.value = l.maxLeverage
})
const strategy = ref(null)
const preview = ref(null)
const loading = ref(false)
const { tx, run, reset } = useTx()
const acting = computed(() => tx.status === 'running')
const carryAcknowledged = ref(false)
const error = ref(null)
// The outcome of a rounds start's first step and whether it is running (the rounds panel's buttons wait on it too).
const roundsNote = ref(null)
const startingRounds = ref(false)
const previewError = ref(null)
const quotedAt = ref(0)
const clock = ref(Date.now())
const highlight = ref(null)
const setupRequired = ref(false)
const setupLoading = ref(false)
const setupError = ref(null)
const previewBinding = ref(null)
let previewRequestSequence = 0
// The nOPAL round plan (plume-rounds loops, POST /api/nopal-loop/preview): read-only, from the same inputs as the form.
// It never sets the atomic preview above, so the open button stays disabled until rounds are enabled.
const nopalPlan = ref(null)
const nopalError = ref(null)
const nopalLoading = ref(false)
const nopalAcknowledged = ref(false)
const nopalQuotedAt = ref(0)
let nopalSequence = 0
let setupStatusSequence = 0
const tab = ref(route.query.position ? 'positions' : 'loops')
watch(
  () => route.query.position,
  (p) => {
    if (p) tab.value = 'positions'
  },
)
const openAsset = (l) => router.push({ name: 'loop', params: { asset: l.id } })
const strategies = computed(() => strategy.value?.strategies ?? [])
const strategyOf = (l) => strategies.value.find((item) => item.id === l?.market)
// Only loops whose market the Nysa vault actually lends into are offered, to everyone (beta wallets included): a
// market without that allocation (sUSDai's, for now) stays hidden. A betaOnly loop (oTFY) shows to LOOP_WALLETS only,
// allocated or not. Open positions still show, so they can be closed.
const allocated = (l) =>
  !!strategyOf(l) && !strategyOf(l).unavailableReasons?.some((reason) => reason.code === 'no-actual-allocation')
const offered = (l) => (l.betaOnly ? state.loopBeta : allocated(l))
const visibleLoops = computed(() => LOOPS.filter(offered))
watch([asset, strategy], () => {
  if (asset.value && strategy.value && !loop.value.betaOnly && !allocated(loop.value)) router.replace({ name: 'loop' })
})
// A plume-rounds loop (nOPAL) has no atomic open or close yet: it opens in rounds through Plume (server/routes/loop.js).
const roundsOnly = computed(() => loop.value.execution === 'plume-rounds')
// A rounds loop starts from the nOPAL preview (nopalPlan): its plan is available, any carry acknowledgement is given,
// Plume allows the wallet's country, and the wallet is a beta wallet (the server refuses the rest). MUST-FIX 4.
const roundsCanStart = computed(
  () =>
    roundsOnly.value &&
    !!nopalPlan.value?.available &&
    (!nopalPlan.value?.carry?.requiresAcknowledgement || nopalAcknowledged.value) &&
    !plumeBlocked.value &&
    !!state.loopBeta &&
    !!state.address,
)
// The close of a rounds loop, from the debt of its own position: a debt is repaid first, then nOPAL is withdrawn. The
// position's debt, not the rounds record: the list page does not load that record (SHOULD-FIX 3).
const roundsDebtOf = (position) => Number(position.liability?.amount ?? 0) > 0
const roundsCloseLabelOf = (position) => (roundsDebtOf(position) ? 'Repay from balance' : 'Withdraw nOPAL')
// The detail blurb's last clause: a rounds loop mints more through Plume in rounds, not in one transaction.
const loopBuys = computed(() =>
  roundsOnly.value
    ? `, then mints more ${coll.value.name} through Plume in rounds.`
    : ' to buy more, in one transaction.',
)
// Plume's country restriction, read before the user starts (AC-01.4); the server's list decides it (server/http.js).
const plumeBlocked = ref(false)
const executionMode = computed(() => preview.value?.executionMode ?? strategy.value?.executionMode ?? null)
const localForkMode = computed(() => executionMode.value === 'surfpool-local')
const fees = computed(() => preview.value?.fees ?? [])
const feeBps = computed(() => fees.value[0]?.bps ?? state.feeBps ?? 0) // Nysa's swap fee; 0 = none
const positions = computed(() => state.loopPositions ?? [])
const currentPreviewRequest = () => ({
  fundingAmount: fundingAmount.value,
  leverage: Number(leverage.value),
  wallet: state.address ?? null,
})
const previewIsCurrent = computed(
  () =>
    !!preview.value &&
    !!previewBinding.value &&
    loopPreviewRequestMatches({
      request: previewBinding.value,
      current: currentPreviewRequest(),
      requestId: previewBinding.value.requestId,
      currentRequestId: previewRequestSequence,
    }),
)
const openReadiness = computed(() => {
  const readiness = preview.value?.actionReadiness ?? strategyOf(loop.value)?.actions?.open ?? null
  const unavailableReasons = (readiness?.unavailableReasons ?? []).filter(
    (reason) =>
      !(
        carryAcknowledged.value &&
        ['carry-acknowledgement-required', 'preview-acknowledgement-invalid'].includes(reason.code)
      ),
  )
  const carryIsAcknowledged = !preview.value?.carry?.requiresAcknowledgement || carryAcknowledged.value
  return {
    ...readiness,
    unavailableReasons,
    executionEnabled:
      previewIsCurrent.value && !!preview.value?.available && carryIsAcknowledged && unavailableReasons.length === 0,
  }
})
const entryBlockers = computed(() => {
  const reasons = preview.value
    ? [...(preview.value.unavailableReasons ?? []), ...(openReadiness.value?.unavailableReasons ?? [])]
    : [
        ...(strategyOf(loop.value)?.unavailableReasons ?? []),
        ...(strategyOf(loop.value)?.actions?.open?.unavailableReasons ?? []),
      ]
  const acknowledgementReasons = ['carry-acknowledgement-required', 'preview-acknowledgement-invalid']
  const visibleReasons = preview.value
    ? reasons
    : reasons.filter((reason) => !acknowledgementReasons.includes(reason.code))
  const filtered = visibleReasons.filter(
    (reason) => !(carryAcknowledged.value && acknowledgementReasons.includes(reason.code)),
  )
  return [...new Map(filtered.map((reason) => [reason.message, reason])).values()]
})

// Quotes come by themselves, like a swap app's: once typing settles, then every ~15s while the page is visible. A failed
// refresh keeps the last good quote. Opening always takes a fresh one (openLoop).
let quoteTimer = null
const scheduleQuote = (ms = 600) => {
  clearTimeout(quoteTimer)
  quoteTimer = setTimeout(runPreview, ms)
}
function invalidatePreview() {
  previewRequestSequence++
  preview.value = null
  previewBinding.value = null
  carryAcknowledged.value = false
  loading.value = false
  previewError.value = null
  nopalSequence++
  nopalPlan.value = null
  nopalError.value = null
  nopalLoading.value = false
  nopalAcknowledged.value = false
  roundsNote.value = null
  scheduleQuote()
}
watch([fundingAmount, leverage, loop], invalidatePreview)
const ticker = setInterval(() => {
  clock.value = Date.now()
  if (
    asset.value &&
    document.visibilityState === 'visible' &&
    !acting.value &&
    !loading.value &&
    previewIsCurrent.value &&
    clock.value - quotedAt.value > 15_000
  )
    runPreview()
  // A rounds loop's plan refreshes on the same cadence (its preview is not the atomic one, so previewIsCurrent is false).
  if (
    asset.value &&
    roundsOnly.value &&
    nopalPlan.value &&
    document.visibilityState === 'visible' &&
    !nopalLoading.value &&
    clock.value - nopalQuotedAt.value > 15_000
  )
    runNopalPreview()
}, 1000)
onBeforeUnmount(() => {
  clearInterval(ticker)
  clearTimeout(quoteTimer)
})
watch(
  () => state.address,
  () => {
    invalidatePreview()
    if (state.address) loadSetupStatus()
    else {
      setupStatusSequence++
      setupRequired.value = false
      setupLoading.value = false
      setupError.value = null
    }
  },
)

async function loadStrategies() {
  try {
    const response = await fetch('/api/loop-strategies')
    const body = await response.json()
    if (!response.ok) throw new Error(body.error ?? 'Could not load loop strategies.')
    strategy.value = body
  } catch (cause) {
    error.value = cause.message
  }
}

async function loadSetupStatus() {
  const wallet = state.address
  const requestId = ++setupStatusSequence
  if (!wallet) {
    setupRequired.value = false
    setupLoading.value = false
    return
  }
  setupLoading.value = true
  setupError.value = null
  try {
    const response = await fetch(`/api/loop-setup-status?wallet=${encodeURIComponent(wallet)}`)
    const body = await response.json()
    if (!response.ok) throw new Error(body.error ?? 'Could not check Kamino setup.')
    if (state.address === wallet && requestId === setupStatusSequence) setupRequired.value = body.required === true
  } catch (cause) {
    if (state.address === wallet && requestId === setupStatusSequence) setupError.value = cause.message
  } finally {
    if (requestId === setupStatusSequence) setupLoading.value = false
  }
}

async function initializeKaminoMetadata() {
  if (!state.address || !setupRequired.value || acting.value) return
  const wallet = state.address
  setupError.value = null
  if (
    (await run([{ label: 'Set up Kamino account', run: () => sendLoopSetup({ market: loop.value.market }) }])) &&
    state.address === wallet
  ) {
    setupRequired.value = false
    await loadSetupStatus()
    invalidatePreview()
  }
}

async function runPreview() {
  if (roundsOnly.value) return runNopalPreview()
  if (!state.address || !(num(fundingAmount.value) > 0)) return
  const request = currentPreviewRequest()
  const requestId = ++previewRequestSequence
  const binding = { ...request, requestId }
  loading.value = true
  try {
    const response = await fetch('/api/loop-preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        marketId: loop.value.market,
        fundingAmount: request.fundingAmount,
        leverage: request.leverage,
        wallet: request.wallet,
      }),
    })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error ?? 'Could not build the preview.')
    if (
      !loopPreviewRequestMatches({
        request,
        current: currentPreviewRequest(),
        requestId,
        currentRequestId: previewRequestSequence,
      })
    )
      return
    // A refresh keeps the user's acknowledgement while the new quote still needs one.
    carryAcknowledged.value = carryAcknowledged.value && body.carry?.requiresAcknowledgement === true
    preview.value = body
    previewBinding.value = binding
    quotedAt.value = Date.now()
    previewError.value = null
  } catch (cause) {
    if (
      loopPreviewRequestMatches({
        request,
        current: currentPreviewRequest(),
        requestId,
        currentRequestId: previewRequestSequence,
      })
    )
      previewError.value = friendly(cause)
  } finally {
    if (requestId === previewRequestSequence) loading.value = false
  }
}

const nopalStillCurrent = (request, requestId) =>
  loopPreviewRequestMatches({
    request,
    current: currentPreviewRequest(),
    requestId,
    currentRequestId: nopalSequence,
  })

// The round plan of an nOPAL loop. Answers with a plan for every case the server can plan (refusals included, e.g. the
// carry or a cap); other errors carry only `error` (the Plume refusal text, a non-beta wallet, bad input).
async function runNopalPreview() {
  if (!state.address || !(num(fundingAmount.value) > 0)) return
  const request = currentPreviewRequest()
  const requestId = ++nopalSequence
  nopalLoading.value = true
  try {
    const response = await fetch('/api/nopal-loop/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wallet: request.wallet,
        fundingAmount: request.fundingAmount,
        leverage: request.leverage,
      }),
    })
    const body = await response.json()
    if (!response.ok && !body.refusals) throw new Error(body.error ?? 'Could not plan the rounds.')
    if (!nopalStillCurrent(request, requestId)) return
    // A refresh keeps the acknowledgement while the new plan still needs one.
    nopalAcknowledged.value = nopalAcknowledged.value && body.carry?.requiresAcknowledgement === true
    nopalPlan.value = body
    nopalQuotedAt.value = Date.now()
    nopalError.value = null
  } catch (cause) {
    if (nopalStillCurrent(request, requestId)) {
      nopalPlan.value = null
      nopalError.value = friendly(cause)
    }
  } finally {
    if (requestId === nopalSequence) nopalLoading.value = false
  }
}

// Server answers that only mean "time or prices moved": nothing was sent, so the action is rebuilt once with a fresh
// quote and the wallet asked again. Anything else (a rejection in the wallet, a balance, a failed transaction) is shown.
const MOVED = /intent|expired|preview|stale|changed after|authorization changed|quote|oracle|carry|simulation effects/i
const retriable = (e) =>
  (e?.code === 'TRANSACTION_REJECTED' || [400, 503].includes(e?.status)) && MOVED.test(e?.message ?? '')
function friendly(e) {
  const message = e?.message ?? String(e ?? '')
  if (/reject|cancel/i.test(message) || e?.code === 'PENDING_TRANSACTION') return message
  if (MOVED.test(message)) return 'Prices moved while this was being prepared. Try again.'
  if (/failed on-chain/i.test(message)) {
    const reason = message.split(/failed on-chain:?\s*/i)[1]
    return `The transaction failed on-chain, so nothing changed (only the network fee was spent). ${reason && !reason.startsWith('{') ? reason : 'Try again.'}`
  }
  return message
}
// Runs a loop action in the shared progress sheet; once, a "prices moved" answer rebuilds it with a fresh quote.
async function loopAction(label, attempt) {
  return run([
    {
      label,
      run: async () => {
        for (let tries = 0; ; tries++) {
          try {
            const signature = await attempt()
            tx.steps[0] = label
            return signature
          } catch (e) {
            if (tries === 0 && retriable(e)) {
              tx.steps[0] = 'Quote refreshed: approve the updated transaction'
              continue
            }
            throw new Error(friendly(e), { cause: e })
          }
        }
      },
    },
  ])
}

// The build reuses the preview's swap quote, which must be seconds old: a fresh quote first, then the build at once.
async function openLoop() {
  if (roundsOnly.value) return roundsCanStart.value ? startRounds() : undefined
  if (!openReadiness.value?.executionEnabled) return
  const selectedLoop = loop.value
  const collToken = coll.value
  const debtToken = debt.value
  const before = new Set(positions.value.map((p) => p.id))
  const ok = await loopAction('Open loop', async () => {
    await runPreview()
    const actionPreview = preview.value
    const request = currentPreviewRequest()
    if (!openReadiness.value?.executionEnabled || !previewIsCurrent.value || !actionPreview?.previewId) {
      // The fresh quote's own reason (leverage, price impact, a busy quote provider), not a generic sentence.
      throw new Error(
        status.value ?? previewError.value ?? "This loop can't be opened right now. Try again in a moment.",
      )
    }
    return sendLoopAction('loop-open', {
      market: selectedLoop.market,
      amount: request.fundingAmount,
      leverage: request.leverage,
      previewId: actionPreview.previewId,
      acknowledgementKey: actionPreview.carry?.requiresAcknowledgement
        ? actionPreview.carry.acknowledgementKey
        : undefined,
    })
  })
  if (!ok) return
  const opened = positions.value.find((p) => !before.has(p.id)) ?? positions.value[0]
  if (opened) {
    const v = positionView(opened)
    highlight.value = opened.id
    tx.note = `${amt(v.coll, 2)} ${collToken.name} collateral, ${amt(Number(opened.liability.amount), 2)} ${debtToken.name} debt, ${v.leverage ? lev(v.leverage) : ''} leverage. Liquidation if ${collToken.name} falls to $${v.liqPrice?.toFixed(4)}.`
  }
  fundingAmount.value = ''
  tab.value = 'positions'
  router.push({ name: 'loop' })
}

// A rounds loop starts with the previewed plan: the server records it, and each prompt is then one step (US-05, D8). The
// page stays on the rounds, and the first step opens at once (a lever step needs no confirm). Its outcome reads as the rounds
// panel's Continue does (NopalRounds.vue act).
async function startRounds() {
  const request = currentPreviewRequest()
  error.value = null
  roundsNote.value = null
  startingRounds.value = true
  try {
    await startNopalRounds({
      fundingAmount: request.fundingAmount,
      leverage: request.leverage,
      acknowledged: nopalAcknowledged.value,
    })
    fundingAmount.value = ''
    const result = await runNopalStep('lever')
    if (result.status === 'failed') error.value = result.error ?? 'Round step failed on chain.'
    else if (result.status === 'pending')
      roundsNote.value = 'Round step sent. It is confirming on Solana; resume to check.'
    else if (result.status === 'confirmed') roundsNote.value = 'Round step confirmed.'
    else if (result.status === 'await-mint')
      roundsNote.value = 'Waiting for Plume to deliver the nOPAL of the last round.'
    else if (result.status === 'done') roundsNote.value = 'All rounds are in. Nothing more to sign.'
  } catch (cause) {
    error.value = cause?.message ?? 'The rounds could not start. Try again.'
    loadNopalRounds().catch(() => {})
  } finally {
    startingRounds.value = false
  }
}

const positionIsRounds = (position) => loopByMarket(position.market.id)?.execution === 'plume-rounds'

// Repay from balance (the close of a rounds loop, D8). The repay and the withdraw are two transactions, each with its own
// prompt: one click sends the repay and, when nOPAL is still in the position, the withdraw. A failed step is an error; a
// pending one is said so, and nothing is reported as returned until a confirmed withdraw moves the balance.
async function closeRounds(position) {
  const token = tok(position.collateral.tokenId)
  const before = state.balances[token.token_id] ?? 0
  const repaying = roundsDebtOf(position)
  let last = null
  const repaid = await loopAction(roundsCloseLabelOf(position), async () => {
    last = await runNopalStep('close')
    if (last?.status === 'failed') throw new Error(last.error ?? 'The transaction failed.')
  })
  if (!repaid) return
  // The withdraw is its own prompt after a confirmed repay: its refusal or failure is reported as the withdraw, and the
  // repay stays a repay that succeeded.
  if (repaying && last?.status === 'confirmed') {
    let withdrawError = null
    const withdrawn = await loopAction('Withdraw nOPAL', async () => {
      try {
        last = await runNopalStep('close')
        if (last?.status === 'failed') throw new Error(last.error ?? 'The transaction failed.')
      } catch (cause) {
        withdrawError = cause
        throw cause
      }
    })
    if (!withdrawn) {
      if (tx.status === 'error')
        tx.error = `Debt repaid; the withdraw was not completed (${withdrawError?.message ?? 'not sent'}). Press Withdraw nOPAL to finish.`
      else tx.note = 'Debt repaid. Press Withdraw nOPAL to get your nOPAL back.'
      return
    }
  }
  const returned = Math.max(0, (state.balances[token.token_id] ?? 0) - before)
  if (last?.status === 'pending') tx.note = 'Still pending on Solana. Check again in a moment.'
  else if (returned > 0) tx.note = `${amt(returned, 2)} ${token.name} returned to your wallet.`
  else if (last?.status === 'confirmed' && repaying) tx.note = 'Debt repaid. Press Withdraw nOPAL to get it back.'
}

async function closeLoop(position) {
  if (positionIsRounds(position)) return closeRounds(position)
  if (!positionView(position).readiness?.executionEnabled) return
  const c = tok(position.collateral.tokenId) // closing sells only the collateral that repays the debt; the rest comes back
  const before = state.balances[c.token_id] ?? 0
  const ok = await loopAction('Close loop', () =>
    sendLoopAction('loop-close', { market: position.market.id, positionId: position.id }),
  )
  if (ok)
    tx.note = `${amt(Math.max(0, (state.balances[c.token_id] ?? 0) - before), 2)} ${c.name} returned to your wallet.`
}

// Estimates for the chosen leverage, before any quote: the summary moves with the slider; a preview replaces the token
// amounts with the quoted ones.
const ratesOf = (l) => {
  const a = strategyOf(l)?.carry?.assumptions ?? {}
  const supply = Number(a.collateralSupplyAprPct ?? 0)
  const native = a.collateralNativeApyPct
  const borrow = a.liabilityBorrowAprPct
  return {
    hold: supply + Number(native ?? 0),
    native: native ?? null,
    nativeSource: a.collateralNativeApySource,
    borrow: borrow ?? null,
  }
}
const rates = computed(() => ratesOf(loop.value))
const netApyOf = (l, L) => {
  const r = ratesOf(l)
  return r.borrow == null ? null : r.hold * L - r.borrow * (L - 1)
}
const netApyAt = (L) => netApyOf(loop.value, L)
const maxNetApy = computed(() => netApyAt(loop.value.maxLeverage))
const reserve = (l, id) => state.reserves[l.market]?.[id]
const marketOf = (l) => ({
  deposited: reserve(l, l.collateral)?.supplyUsd,
  liquidity: reserve(l, l.debt) ? reserve(l, l.debt).availableLiquidity * reserve(l, l.debt).price : undefined,
})
const market = computed(() => marketOf(loop.value))
const liqLtvOf = (l) =>
  reserve(l, l.collateral)?.liqLtv ?? loopMarket(l).pairs.find((p) => p.collateral === l.collateral)?.liqLtv
const liqLtv = computed(() => liqLtvOf(loop.value))
const collPrice = computed(() => priceOf(loop.value.collateral))
const amount = computed(() => num(fundingAmount.value))
// Your funding (in the collateral) is the equity: the borrowed debt buys the rest, up to `leverage` times its value.
const est = computed(() => {
  const L = Number(leverage.value)
  const ltv = (L - 1) / L
  const quoted =
    previewIsCurrent.value && preview.value?.exposure?.source === 'kamino-sdk-net-route' ? preview.value.exposure : null
  const debtPrice = priceOf(loop.value.debt)
  const equityUsd = amount.value * collPrice.value
  const debtAmount = quoted ? Number(quoted.debtAmount) : (equityUsd * (L - 1)) / debtPrice
  return {
    collateral: quoted ? Number(quoted.collateralAmount) : (equityUsd * L) / collPrice.value,
    debt: debtAmount,
    swap: debtAmount * debtPrice, // only the borrowed debt is swapped, in dollars
    ltv: ltv * 100,
    hf: liqLtv.value / 100 / ltv,
    liqPrice: (collPrice.value * ltv) / (liqLtv.value / 100),
    netApy: netApyAt(L),
  }
})
const setPct = (p) => {
  fundingAmount.value = String(floorTo(((state.balances[coll.value.token_id] ?? 0) * p) / 100, inputDecimals.value))
}

const USER_REASONS = new Set([
  'borrow-capacity-exceeded',
  'flash-liquidity-exceeded',
  'projected-ltv-cap',
  'leverage-cap',
  'price-impact-cap',
  'slippage-cap',
  'stale-quote',
  'stale-oracle',
  'risk-data-unavailable',
  'swap-quotes-unavailable',
  'market-data-stale',
  'quote-unavailable',
  'loop-preview-stale',
])
const quoted = computed(() => previewIsCurrent.value && !!preview.value)
// The preview needs only an amount; opening also needs the Kamino setup and no blocker.
const status = computed(() => {
  if (!state.address) return 'Connect a wallet to open a loop.'
  // Kamino keeps one Multiply position per wallet and pair
  if (positions.value.some((p) => p.market.id === loop.value.market))
    return 'You already have an open loop. Close it to open a new one.'
  // The button says why (ROUNDS_TEXT): no quote or message repeats it here.
  if (roundsOnly.value) return null
  if (!(amount.value > 0)) return 'Enter an amount.'
  if (amount.value > (state.balances[coll.value.token_id] ?? 0))
    return `You only hold ${amt(state.balances[coll.value.token_id] ?? 0)} ${coll.value.name}.`
  if (strategy.value?.maxFunding && amount.value * collPrice.value > strategy.value.maxFunding)
    return `Loops are capped at $${strategy.value.maxFunding} during the beta.`
  if (setupLoading.value) return 'Checking Kamino setup…'
  if (setupRequired.value) return 'Complete the one-time Kamino setup to open it.'
  if (!quoted.value) return previewError.value ?? 'Getting a quote…'
  // Reasons the user can act on (amount, leverage, a moving quote) are shown as they are, before the click; release and
  // configuration gates stay behind the generic sentence.
  const shown = entryBlockers.value.find((reason) => USER_REASONS.has(reason.code))
  if (shown) return shown.message
  if (entryBlockers.value.some((reason) => reason.code === 'carry-acknowledgement-required'))
    return 'Confirm the rate notice above to open this loop.'
  if (entryBlockers.value.length)
    return localForkMode.value
      ? "This loop can't be opened on the local fork right now."
      : "Loops aren't open on Nysa yet."
  return null
})
const canAct = computed(
  () =>
    !acting.value &&
    !status.value &&
    (roundsOnly.value ? roundsCanStart.value : !!openReadiness.value?.executionEnabled),
)
const quoteAge = computed(() =>
  quotedAt.value && quoted.value ? Math.max(0, Math.round((clock.value - quotedAt.value) / 1000)) : null,
)

const positionView = (position) => {
  const loopConfig = loopByMarket(position.market.id)
  const rates = ratesOf(loopConfig)
  const coll = Number(position.collateral.amount)
  const collUsd = coll * priceOf(position.collateral.tokenId)
  const debtUsd = Number(position.liability.amount) * priceOf(position.liability.tokenId)
  const net = collUsd - debtUsd
  const fullClose = strategyOf(loopConfig)?.actions?.fullClose ?? null
  return {
    roundsReason: fullClose?.unavailableReasons?.find((item) => item.code === 'loop-execution-rounds')?.message ?? null,
    net,
    coll,
    leverage: net > 0 ? collUsd / net : null,
    netApy: net > 0 && rates.borrow != null ? (rates.hold * collUsd - rates.borrow * debtUsd) / net : null,
    liqPrice: coll > 0 ? debtUsd / (coll * (liqLtvOf(loopConfig) / 100)) : null,
    hf: Number(position.healthFactor),
    ltv: collUsd > 0 ? (debtUsd / collUsd) * 100 : 0,
    readiness: selectedLoopCloseReadiness(fullClose, position, state.address, state.loopPositionReadStatus),
  }
}
const positionCards = computed(() => positions.value.map((position) => ({ position, view: positionView(position) })))
// The nOPAL rounds on record for this wallet, read when the page opens a rounds loop (and again after each step).
watch(
  () => [state.address, roundsOnly.value],
  ([address, rounds]) => {
    if (address && rounds) loadNopalRounds().catch(() => {})
  },
  { immediate: true },
)
const loopRows = computed(() =>
  visibleLoops.value.map((l) => ({ loop: l, netApy: netApyOf(l, l.maxLeverage), ...marketOf(l) })),
)
onMounted(() => {
  loadStrategies()
  loadSetupStatus()
  fetch('/api/geo')
    .then((response) => response.json())
    .then((geo) => (plumeBlocked.value = geo.plumeBlocked === true))
    .catch(() => {})
})
</script>

<template>
  <NotFound v-if="!LOOP_ENABLED && !state.loopVisible" />
  <!-- A betaOnly loop's page is a 404 for every wallet outside LOOP_WALLETS (its list entry is hidden too). -->
  <NotFound v-else-if="asset && loop.betaOnly && !state.loopBeta" />

  <template v-else-if="!asset">
    <div class="n-page-head head-center">
      <h1 class="n-h1">Loops</h1>
      <p class="n-sub">Multiply your yield by borrowing against it.</p>
    </div>
    <div class="n-seg toggle seg-center">
      <button :class="{ on: tab === 'loops' }" :aria-pressed="tab === 'loops'" @click="tab = 'loops'">Loops</button>
      <button :class="{ on: tab === 'positions' }" :aria-pressed="tab === 'positions'" @click="tab = 'positions'">
        Manage positions
      </button>
    </div>

    <LoopTable v-if="tab === 'loops'" :rows="loopRows" :loaded="!!strategy" @open="openAsset" />

    <template v-else>
      <div v-if="!positions.length" class="n-table">
        <div class="n-empty">No open loops yet. <button class="link" @click="tab = 'loops'">Explore loops</button></div>
      </div>
      <LoopPositionCard
        v-for="{ position, view } in positionCards"
        :key="position.id"
        :position="position"
        :view="view"
        :picked="route.query.position === position.id || highlight === position.id"
        :acting="acting"
        :rounds="positionIsRounds(position)"
        :close-label="roundsCloseLabelOf(position)"
        @close="closeLoop(position)"
      />
    </template>
  </template>

  <template v-else>
    <button class="n-back" @click="router.push({ name: 'loop' })">← Loops</button>
    <div class="detail">
      <div class="d-head">
        <div class="title-row">
          <TokenIcon :token="coll" />
          <h1 class="n-h1">{{ coll.name }} Loop</h1>
          <span v-if="coll.rwa" class="n-chip">RWA Loop</span>
          <span class="n-chip">{{ loopMarket(loop).name }}</span>
          <span class="oracle"
            >{{ coll.name }} oracle price <b>${{ collPrice.toFixed(4) }}</b></span
          >
        </div>
        <p class="n-sub blurb">
          {{ loop.blurb }} A loop deposits your {{ coll.name }} on Kamino and borrows {{ debt.name }} against it{{
            loopBuys
          }}
        </p>
        <div class="n-stats d-stats">
          <div class="n-stat">
            <div class="k">Max net APY</div>
            <div class="v" :class="maxNetApy < 0 ? 'neg' : 'up'">{{ maxNetApy == null ? '—' : pct(maxNetApy) }}</div>
          </div>
          <div class="n-stat">
            <div class="k">Max leverage</div>
            <div class="v">{{ lev(loop.maxLeverage) }}</div>
          </div>
          <div class="n-stat">
            <div class="k">Total deposits</div>
            <div class="v">{{ usd(market.deposited) }}</div>
          </div>
          <div class="n-stat">
            <div class="k">Available liquidity</div>
            <div class="v">{{ usd(market.liquidity) }}</div>
          </div>
        </div>
      </div>

      <aside class="n-panel d-side">
        <h2 class="side-h">Open position</h2>
        <div class="n-label row">
          <span>Deposit</span
          ><span class="hint"
            >In wallet: {{ state.address ? `${amt(state.balances[coll.token_id] ?? 0)} ${coll.name}` : '—' }}</span
          >
        </div>
        <div class="input-unit">
          <input
            v-model="fundingAmount"
            class="n-input"
            inputmode="decimal"
            autocomplete="off"
            placeholder="0.00"
            :aria-label="`${coll.name} amount`"
          />
          <span class="unit"><TokenIcon :token="coll" size="sm" />{{ coll.name }}</span>
        </div>
        <div class="n-quick">
          <button v-for="p in [25, 50, 75]" :key="p" :disabled="!state.address" @click="setPct(p)">{{ p }}%</button>
          <button :disabled="!state.address" @click="setPct(100)">Max</button>
        </div>
        <!-- Balance read and exactly 0: point to Buy Collateral (a link, not a second gradient button in the panel). -->
        <p
          v-if="
            state.swapVisible &&
            state.balances[coll.token_id] === 0 &&
            swapTokens.some((t) => t.token_id === coll.token_id)
          "
          class="n-note buy"
        >
          Are you looking to buy {{ coll.name }}?
          <RouterLink :to="{ name: 'swap', query: { input: debt.token_id, output: coll.token_id } }"
            >Buy {{ coll.name }} →</RouterLink
          >
        </p>

        <div class="n-label borrow-l">Borrow asset</div>
        <div class="borrow-asset">
          <span class="pair"><TokenIcon :token="debt" size="sm" />{{ debt.name }}</span
          ><span class="rate">{{ rates.borrow == null ? '—' : `${pct(rates.borrow)} APY` }}</span>
        </div>

        <div class="lev">
          <div class="n-label row">
            <span>Leverage</span><b>{{ lev(leverage) }}</b>
          </div>
          <input
            v-model.number="leverage"
            class="slider"
            type="range"
            min="1.1"
            :max="loop.maxLeverage"
            step="0.01"
            aria-label="Leverage"
            :style="{ '--fill': `${((leverage - 1.1) / (loop.maxLeverage - 1.1)) * 100}%` }"
          />
          <div class="ticks">
            <span>1.1×</span><span>{{ lev(loop.maxLeverage) }}</span>
          </div>
        </div>

        <div class="ba" aria-label="Position after the loop">
          <div class="ba-row">
            <span class="k">Collateral</span><span class="to">{{ amt(est.collateral, 2) }} {{ coll.name }}</span>
          </div>
          <div class="ba-row">
            <span class="k">Debt</span><span class="to">{{ amt(est.debt, 2) }} {{ debt.name }}</span>
          </div>
          <div class="ba-row">
            <span class="k">Net APY</span
            ><span class="to" :class="{ neg: est.netApy < 0 }">{{ est.netApy == null ? '—' : pct(est.netApy) }}</span>
          </div>
          <div class="ba-row">
            <span class="k">Liquidation price</span><span class="to">${{ est.liqPrice.toFixed(4) }}</span>
          </div>
        </div>

        <section v-if="state.address && setupRequired" class="setup">
          <p>
            One-time Kamino setup: creates your Kamino user account. No deposit, borrow or Nysa fee; Kamino may charge
            network rent.
          </p>
          <button class="n-btn-sm ghost" :disabled="acting || setupLoading" @click="initializeKaminoMetadata">
            {{ acting ? 'Setting up…' : 'Set up' }}
          </button>
        </section>
        <p v-if="setupError" class="err" role="status">{{ setupError }}</p>

        <!-- The round plan's carry: the same acknowledgement as the atomic loop, shown before the button (still disabled). -->
        <label v-if="roundsOnly && nopalPlan?.carry?.requiresAcknowledgement" class="ack"
          ><input v-model="nopalAcknowledged" type="checkbox" /><span
            >At current rates this loop earns less than it costs. I understand rates can change.</span
          ></label
        >

        <label v-if="quoted && preview.carry?.requiresAcknowledgement" class="ack"
          ><input v-model="carryAcknowledged" type="checkbox" /><span
            >At current rates this loop earns less than it costs. I understand rates can change.</span
          ></label
        >

        <p v-if="roundsOnly && plumeBlocked" class="n-note" role="status">
          Plume doesn't allow nOPAL rounds from your country, so this loop can't be opened here. You can still repay and
          withdraw.
        </p>
        <button class="n-btn-block go" :disabled="!canAct || startingRounds" @click="openLoop">
          {{ acting ? 'Opening…' : roundsOnly ? 'Start nOPAL rounds' : `Loop ${lev(leverage)}` }}
        </button>
        <p v-if="status" class="why">{{ status }}</p>
        <p v-if="state.address && amount > 0" class="fresh" aria-live="polite">
          {{ loading ? 'Updating quote…' : quoteAge != null ? `Quote updated ${quoteAge}s ago` : '' }}
        </p>
        <details v-if="quoted && entryBlockers.length" class="more">
          <summary>Why</summary>
          <ul>
            <li v-for="reason in entryBlockers" :key="reason.code + reason.message">{{ reason.message }}</li>
          </ul>
        </details>
        <p v-if="error" class="err" role="status">{{ error }}</p>
        <p v-else-if="roundsOnly && roundsNote" class="why" role="status">{{ roundsNote }}</p>
      </aside>

      <NopalRounds v-if="roundsOnly" class="d-body" :acting="acting || startingRounds" />
      <GetNopal v-if="roundsOnly" class="d-body" :plume-blocked="plumeBlocked" />

      <LoopEarnings
        class="d-body"
        :loop="loop"
        :coll="coll"
        :debt="debt"
        :leverage="Number(leverage)"
        :rates="rates"
        :est="est"
        :liq-ltv="liqLtv"
        :coll-price="collPrice"
        :fee-bps="feeBps"
        :quote="quoted ? preview : null"
        :rates-as-of="strategyOf(loop)?.carry?.asOf"
        :nopal-plan="roundsOnly ? nopalPlan : null"
        :nopal-loading="nopalLoading"
        :nopal-error="roundsOnly ? nopalError : null"
      />
    </div>
  </template>

  <template v-if="LOOP_ENABLED || state.loopVisible">
    <TxProgress :tx="tx" @dismiss="reset" />
    <div v-if="localForkMode" class="n-banner mode-banner">
      Local Surfpool only: transactions use the loopback validator and have no Mainnet effect.
    </div>
  </template>
</template>

<style scoped>
.head-center {
  text-align: center;
}
.seg-center {
  margin: 0 auto 26px;
}
.up {
  color: var(--n-green);
  font-weight: 600;
}
.neg {
  color: var(--n-red);
  font-weight: 600;
} /* a negative yield is a loss: red, so it never reads as a gain */
.link {
  color: var(--n-pink);
  font-weight: 500;
}
/* Detail: header and breakdown on the left, the panel sticky on the right; on phones the panel follows the header */
.detail {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
  grid-template-areas: 'head side' 'body side';
  gap: 24px 40px;
  align-items: start;
}
.d-head {
  grid-area: head;
}
.d-side {
  grid-area: side;
  position: sticky;
  top: 96px;
}
.d-body {
  grid-area: body;
}
.title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.title-row .n-h1 {
  margin: 0;
}
.oracle {
  margin-left: auto;
  color: var(--n-text-3);
  font-size: 13px;
}
.oracle b {
  color: var(--n-text);
  font-weight: 600;
}
.blurb {
  max-width: 640px;
  line-height: 1.6;
  font-size: 14px;
  margin-bottom: 22px;
}
.d-stats {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.d-stats .n-stat {
  padding: 18px 20px;
}
.d-stats .n-stat .v {
  font-size: 22px;
}
.side-h {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 16px;
}
.pair {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--n-text-2);
  font-size: 13px;
}
.row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.row b {
  color: var(--n-text);
  font-weight: 600;
  font-size: 15px;
}
.hint {
  color: var(--n-text-4);
}
.input-unit {
  position: relative;
}
.input-unit .n-input {
  font-size: 22px;
  font-weight: 500;
  padding-right: 110px;
}
.input-unit .unit {
  position: absolute;
  right: 14px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--n-text-2);
  font-weight: 500;
}
.n-quick {
  margin-top: 8px;
}
.buy {
  margin-top: 10px;
}
.buy a {
  color: var(--n-pink);
  font-weight: 500;
  white-space: nowrap;
}
.buy a:hover {
  text-decoration: underline;
}
.borrow-l {
  margin-top: 20px;
}
.borrow-asset {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 14px;
  border: 1px solid var(--n-line);
  border-radius: 4px;
}
.borrow-asset .pair {
  color: var(--n-text);
  font-size: 14px;
  font-weight: 500;
}
.borrow-asset .rate {
  color: var(--n-text-3);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.lev {
  margin-top: 20px;
}
.ticks {
  display: flex;
  justify-content: space-between;
  color: var(--n-text-4);
  font-size: 12px;
  margin-top: 2px;
}
.ba {
  margin-top: 20px;
  border: 1px solid var(--n-line);
  border-radius: 4px;
}
.ba-row {
  display: flex;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 14px;
  font-size: 13px;
  border-bottom: 1px solid var(--n-hair);
  font-variant-numeric: tabular-nums;
}
.ba-row:last-child {
  border-bottom: 0;
}
.ba-row .k {
  color: var(--n-text-3);
}
.ba-row .to {
  font-weight: 600;
  text-align: right;
}
.ba-row .to.neg {
  color: var(--n-red);
}
.setup {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-top: 18px;
  padding: 14px;
  border: 1px solid var(--n-line);
  border-radius: 4px;
  font-size: 13px;
  color: var(--n-text-3);
}
.ack {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 16px;
  color: var(--n-amber);
  font-size: 13px;
}
.ack input {
  margin-top: 1px;
}
.go {
  margin-top: 20px;
}
.why {
  display: block;
  margin-top: 10px;
  text-align: center;
  color: var(--n-text-3);
  font-size: 13px;
}
.fresh {
  margin-top: 6px;
  text-align: center;
  color: var(--n-text-4);
  font-size: 12px;
}
.err {
  margin-top: 10px;
  color: var(--n-red);
  font-size: 13px;
  text-align: center;
}
.more {
  margin-top: 12px;
  color: var(--n-text-3);
  font-size: 13px;
}
.more summary {
  cursor: pointer;
  list-style: none;
}
.more summary::before {
  content: '+ ';
  color: var(--n-pink);
}
.more[open] summary::before {
  content: '− ';
}
.more ul {
  margin: 8px 0 0 18px;
  display: grid;
  gap: 4px;
}
.mode-banner {
  margin-top: 22px;
}
@media (max-width: 1080px) {
  .d-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 860px) {
  .detail {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: 'head' 'side' 'body';
  }
  .d-side {
    position: static;
  }
  .d-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
  } /* the global phone rule stacks every stat */
  .d-stats .n-stat {
    padding: 14px 16px;
  }
  .d-stats .n-stat .v {
    font-size: 18px;
  }
  .oracle {
    margin-left: 0;
    width: 100%;
  }
}
@media (max-width: 480px) {
  .setup {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
