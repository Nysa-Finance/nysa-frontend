<script setup>
// nOPAL rounds (plan Phase 5, AC-05.1, AC-05.2): round n of N, the LTV against the target, the next prompt, Stop here,
// Resume, and the close from balance. Each prompt is one step the server built; the store signs and relays it.
import { computed, ref } from 'vue'
import { loadNopalRounds, runNopalStep, state } from '../store.js'
import { amt } from '../../shared/format.js'

defineProps({ acting: Boolean })
const busy = ref(false)
const error = ref(null)
const note = ref(null)

const view = computed(() => state.nopalRounds)
const sequence = computed(() => view.value?.sequence ?? null)
const position = computed(() => view.value?.position ?? null)
const rounds = computed(() => sequence.value?.rounds ?? [])
const borrowed = computed(() => (sequence.value?.steps ?? []).filter((s) => s.kind === 'deposit-and-borrow').length)
const finished = computed(() => sequence.value?.finished === true)
const stopped = computed(() => sequence.value?.stopped === true)
const pending = computed(() => sequence.value?.pending ?? null)
const unwinding = computed(() => sequence.value?.kind === 'unwind')
const unwindRunning = computed(() => sequence.value?.kind === 'unwind' && !finished.value && !stopped.value)
// A redemption Plume reports as not finished (its USDC is not in the wallet yet). A failed or refunded one is no longer in
// flight; an unknown status (Plume off or unread) does not hide Close: the server decides, and repay from balance stays open (D7).
const redeemInFlight = computed(() => ['pending', 'completed'].includes(sequence.value?.redemption?.status))
// The close is offered once the sequence is finished or stopped, or while an unwind is idle (no pending transaction and no
// redemption in flight): the close supersedes the unwind (AC-06.1, Phase 6). The position must be open.
const canClose = computed(
  () =>
    !!position.value?.open &&
    (!sequence.value || finished.value || (unwindRunning.value && !pending.value && !redeemInFlight.value)),
)
const closeLabel = computed(() => (Number(position.value?.debtUsdc ?? 0) > 0 ? 'Repay from balance' : 'Withdraw nOPAL'))
// The lever-up's next round (not the unwind: its Continue is the unwind button).
const canContinue = computed(
  () => !!sequence.value && sequence.value.kind !== 'unwind' && !finished.value && !pending.value,
)
// Stop applies to a running lever-up or unwind: it records the stop; the position stays in Nysa until it is closed.
// A running unwind with a redemption in flight cannot stop: its USDC would be left unrepaid. The server refuses it too.
const stopBlockedByRedemption = computed(
  () => !!sequence.value && !finished.value && !pending.value && unwindRunning.value && redeemInFlight.value,
)
const canStop = computed(() => !!sequence.value && !finished.value && !pending.value && !stopBlockedByRedemption.value)
// The unwind (Phase 6): offered on an open position with no lever-up running; resumed while an unwind is running.
const canUnwind = computed(
  () => !!position.value?.open && (!sequence.value || finished.value || stopped.value || unwindRunning.value),
)
const unwindLabel = computed(() => (unwindRunning.value ? 'Continue unwind' : 'Unwind position'))
// Whole days of the recorded settlement time, as the server counts them (at least 1 when known).
const settleDays = (hours) => (hours == null ? null : Math.max(1, Math.round(hours / 24)))
// The redemption in flight (Plume's status, read by the server; unknown when the read failed). A standard redemption takes
// days and the debt stays until its USDC arrives, so it is said plainly.
const redemptionText = computed(() => {
  const r = sequence.value?.redemption
  if (!r) return null
  const status =
    {
      pending: 'pending',
      completed: 'completed',
      refunded: 'refunded, nOPAL returned',
      failed: 'failed',
      arrived: 'arrived',
      unknown: 'status unknown',
    }[r.status] ?? r.status
  const mode = r.mode === 'standard' ? 'Standard' : 'Instant'
  // The recorded settlement time of this redemption, not the generic 1 to 4 days alone (standard only).
  const days = r.settlementDays ?? settleDays(r.settlementHours)
  const warn =
    r.mode === 'standard'
      ? ` ${days != null ? `Settles in about ${days} day(s)` : 'Standard redemptions take 1 to 4 days'} (typically 1 to 4); the debt stays until the USDC arrives.`
      : ''
  return `${mode} redemption ${status}, expected ${r.expectedUsdc} USDC.${warn}`
})
// Lever-up: round n of N only once a round is borrowed; before that the sequence has not started (SHOULD-FIX 5).
// Unwind: the redemption rounds withdrawn so far, of the planned rounds.
const roundText = computed(() => {
  if (sequence.value?.kind === 'unwind') {
    const done = Number(sequence.value.rounds ?? 0)
    const planned = sequence.value.plan?.roundCount
    if (done === 0) return 'Unwind not started'
    return planned != null ? `Unwind round ${done} of ${planned}` : `Unwind round ${done}`
  }
  return borrowed.value === 0 ? 'Not started' : `Round ${borrowed.value} of ${rounds.value.length}`
})
// The next prompt and the prompts left, from the server's record of the sequence.
const nextText = computed(() => {
  const next = sequence.value?.nextStep
  if (!next || finished.value || stopped.value) return null
  if (next.kind === 'deposit-and-borrow') return `Next: deposit and borrow, round ${next.round}`
  if (next.kind === 'mint') return `Next: mint round ${next.round} in Plume`
  if (next.kind === 'final-deposit') return 'Next: deposit the last nOPAL'
  return null
})
const promptsText = computed(() =>
  sequence.value?.promptsLeft == null ? null : `${sequence.value.promptsLeft} prompts left`,
)

// A redemption waits for the user's confirm of its figures before the wallet is asked to sign (store runNopalStep).
const pendingRedeem = ref(null)
const redeemWarning = computed(() => {
  const r = pendingRedeem.value?.redemption
  if (!r) return ''
  const head = `${r.nopal} nOPAL leaves your wallet when you sign, and the Plume redemption is expected to deliver ${r.expectedUsdc} USDC.`
  const fee = `Plume fee ${r.feeUsdc} USDC at ${r.feePpm} ppm${r.feeAbovePlan ? ', above the 0.15% quoted when the plan was made' : ''}.`
  if (r.mode === 'standard')
    return `Standard redemption: settles in about ${r.settlementDays ?? 1} day(s) (typically 1 to 4). ${head} The USDC arrives later over CCTP; the debt stays until it arrives. ${fee}`
  return `Instant redemption. ${head} ${fee}`
})
function confirmRedeem() {
  const pending = pendingRedeem.value
  pendingRedeem.value = null
  act(pending.label, pending.mode, { confirmed: pending.redemption })
}
function cancelRedeem() {
  pendingRedeem.value = null
  note.value = 'Redemption cancelled. Nothing was signed or sent.'
}

async function act(label, mode, options = {}) {
  if (busy.value) return
  busy.value = true
  error.value = null
  note.value = null
  try {
    const result = await runNopalStep(mode, { confirmed: options.confirmed ?? null })
    if (result.status === 'needs-confirm') {
      pendingRedeem.value = { label, mode, redemption: result.redemption }
      return
    }
    if (result.status === 'pending') note.value = `${label} sent. It is confirming on Solana; resume to check.`
    else if (result.status === 'confirmed') note.value = `${label} confirmed.`
    else if (result.status === 'failed') error.value = result.error ?? `${label} failed on chain.`
    else if (result.status === 'await-mint') note.value = 'Waiting for Plume to deliver the nOPAL of the last round.'
    else if (result.status === 'await-redeem')
      note.value = 'Waiting for Plume to deliver the redeemed USDC. Nothing more to sign yet.'
    else if (result.status === 'done') note.value = 'All rounds are in. Nothing more to sign.'
    else if (result.status === 'stopped') note.value = 'Stopped. The position stays in Nysa until you repay it.'
  } catch (cause) {
    error.value = cause?.message ?? 'The step did not complete. Try again.'
  } finally {
    busy.value = false
  }
}
const resume = () => loadNopalRounds().catch((cause) => (error.value = cause?.message ?? 'Could not load the rounds.'))
</script>

<template>
  <section v-if="sequence || position?.open" class="n-panel rounds">
    <div class="panel-h">
      <span class="k">nOPAL rounds</span>
      <span v-if="sequence && !finished" class="n-chip">{{ roundText }}</span>
      <span v-else-if="finished" class="n-chip ok">Rounds complete</span>
    </div>
    <div class="n-stats">
      <div class="n-stat">
        <div class="k">Debt</div>
        <div class="v">{{ amt(Number(position?.debtUsdc ?? 0), 2) }} USDC</div>
      </div>
      <div class="n-stat">
        <div class="k">nOPAL in Nysa</div>
        <div class="v">{{ amt(Number(position?.collateralNopal ?? 0), 2) }}</div>
      </div>
      <div class="n-stat">
        <div class="k">LTV</div>
        <div class="v">
          {{ position?.ltvPct != null ? `${position.ltvPct}%` : '—' }}
          <span v-if="position?.targetLtvPct != null" class="why">of {{ position.targetLtvPct }}% target</span>
        </div>
      </div>
    </div>
    <p v-if="nextText" class="why">
      {{ nextText }}<span v-if="promptsText"> · {{ promptsText }}</span>
    </p>
    <p v-if="pending" class="why" role="status">A transaction is pending. Resume to check it.</p>
    <p v-if="stopBlockedByRedemption" class="why" role="status">
      Stop is unavailable while a redemption is in flight: its USDC has not reached the wallet yet.
    </p>
    <div class="actions">
      <button v-if="canContinue" class="n-btn-grad" :disabled="busy || acting" @click="act('Round step', 'lever')">
        {{ busy ? 'Working…' : 'Continue rounds' }}
      </button>
      <button v-if="canStop" class="n-btn-sm ghost" :disabled="busy || acting" @click="act('Stop', 'stop')">
        {{ unwinding ? 'Stop unwind' : 'Stop here' }}
      </button>
      <button v-if="sequence" class="n-btn-sm ghost" :disabled="busy" @click="resume">Resume</button>
      <button v-if="canClose" class="n-btn-sm ghost" :disabled="busy || acting" @click="act(closeLabel, 'close')">
        {{ closeLabel }}
      </button>
      <button v-if="canUnwind" class="n-btn-sm ghost" :disabled="busy || acting" @click="act(unwindLabel, 'unwind')">
        {{ unwindLabel }}
      </button>
    </div>
    <p v-if="redemptionText" class="why" role="status">{{ redemptionText }}</p>
    <div v-if="pendingRedeem" class="why" role="alert">
      <p>{{ redeemWarning }}</p>
      <button class="n-btn-sm" :disabled="busy" @click="confirmRedeem">
        Request {{ pendingRedeem.redemption.mode }} redemption
      </button>
      <button class="n-btn-sm ghost" :disabled="busy" @click="cancelRedeem">Cancel</button>
    </div>
    <p v-if="note" class="why" role="status">{{ note }}</p>
    <p v-if="error" class="err" role="status">{{ error }}</p>
  </section>
</template>

<style scoped>
.rounds {
  margin-bottom: 18px;
}
.panel-h {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
.k {
  color: var(--n-text-2);
  font-size: 13px;
}
.why {
  color: var(--n-text-3);
  font-size: 13px;
}
.actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 16px;
}
.n-chip.ok {
  color: var(--n-green);
  border-color: #3ddc8459;
}
</style>
