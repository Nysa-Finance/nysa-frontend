<script setup>
// Get nOPAL (Phase 3): mints nOPAL from USDC through Plume, with Nysa's fee. The server builds and checks both
// transactions; the wallet signs them; the status below follows the mint, then the Nysa fee.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  continuePlumeMint,
  dismissPlumeMint,
  plumeAvailable,
  plumeMintSettled,
  quotePlumeMint,
  refreshPlumeMint,
  startPlumeMint,
  state,
} from '../store.js'

const props = defineProps({ plumeBlocked: { type: Boolean, default: false } })

const amount = ref('')
const quote = ref(null)
const quoteError = ref('')
const busy = ref(false)
// Whether the server runs Get nOPAL at all (PLUME_NEST_API): known before an amount is typed. null until it answers.
const available = ref(null)
const error = ref('')
let quoteTimer = null
let poll = null

onMounted(() => {
  plumeAvailable()
    .then((res) => (available.value = res.available === true))
    .catch(() => {})
})

const amountOk = computed(() => /^\d+(\.\d{1,6})?$/.test(amount.value.trim()) && Number(amount.value) > 0)
const pending = computed(() => state.plumeMint)
const settled = computed(() => plumeMintSettled(pending.value))

// A quote for the amount typed, once typing pauses; a quote for an older amount or wallet is dropped.
watch([amount, () => state.address], () => {
  clearTimeout(quoteTimer)
  quote.value = null
  quoteError.value = ''
  if (!amountOk.value || !state.address || props.plumeBlocked) return
  quoteTimer = setTimeout(loadQuote, 400)
})

async function loadQuote() {
  const wanted = `${amount.value.trim()}|${state.address}`
  try {
    const next = await quotePlumeMint(amount.value.trim())
    if (`${amount.value.trim()}|${state.address}` === wanted) quote.value = next
  } catch (e) {
    if (`${amount.value.trim()}|${state.address}` !== wanted) return
    // The server's own reason (beta, Plume's restriction, sanctions) is shown as it is. 503 is shown without its detail.
    quoteError.value = e.status === 503 ? 'Get nOPAL is unavailable right now.' : e.message
  }
}

const expectedNopal = computed(() => quote.value?.expectedNopalFormatted ?? '')
const plumeFees = computed(() => {
  const f = quote.value?.plumeFees
  return f ? `${f.cctpUsdc} USDC cross-chain and ${f.vaultUsdc} USDC vault deposit` : ''
})

async function go() {
  if (busy.value || !quote.value || !amountOk.value) return
  busy.value = true
  error.value = ''
  try {
    await startPlumeMint(amount.value.trim())
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

async function continueSigning() {
  busy.value = true
  error.value = ''
  try {
    await continuePlumeMint()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

// The status of a request is read while it is open: a sent one, or an unknown one whose mint signature is known (Plume is
// asked until it knows the signature). Every 10 seconds; the server caches Plume's answer for 5 seconds.
const watching = (record) => record?.stage === 'sent' || (record?.stage === 'unknown' && !!record.signature)
watch(
  () => [pending.value?.stage, !!pending.value?.signature, settled.value],
  () => {
    clearInterval(poll)
    poll = null
    if (!watching(pending.value) || settled.value) return
    refreshPlumeMint().catch(() => {})
    poll = setInterval(() => refreshPlumeMint().catch(() => {}), 10_000)
  },
  { immediate: true },
)
onBeforeUnmount(() => clearInterval(poll))

const MINT_TEXT = {
  pending: 'Waiting for Solana',
  confirmed: 'Confirmed on Solana',
  failed: 'Failed on Solana',
  expired: 'Expired before it landed',
  unconfirmed: 'Not confirmed in time',
}
const FEE_TEXT = {
  held: 'Nysa fee held until the mint confirms',
  sent: 'Nysa fee sent',
  dropped: 'Nysa fee not taken, the mint did not confirm',
  none: 'No Nysa fee',
  unknown: 'Nysa fee status unknown: the server no longer has it, so it may not have been sent',
}
// Plume's fast path: the only path this panel quotes (planMint). Plume's quote carries no time, so none is stated for another path.
const expectedTime = computed(() =>
  quote.value?.finality === 'fast'
    ? "About a minute (Plume's fast path)"
    : "Plume's standard path (the quote states no time)",
)
</script>

<template>
  <section class="get-nopal" aria-labelledby="get-nopal-title">
    <h3 id="get-nopal-title">Get nOPAL</h3>
    <p class="sub">Mint nOPAL from USDC through Plume. Nysa's fee is taken in USDC with the mint.</p>

    <p v-if="plumeBlocked" class="n-note" role="status">
      Plume doesn't allow nOPAL from your country. You can still repay and withdraw.
    </p>
    <p v-else-if="!state.address" class="why">Connect a beta wallet to get nOPAL.</p>

    <template v-else-if="!pending">
      <p v-if="available === false" class="err" role="status">Get nOPAL is unavailable right now.</p>
      <label class="amt">
        <span>USDC to convert</span>
        <input v-model="amount" type="text" inputmode="decimal" placeholder="0.00" aria-describedby="get-nopal-quote" />
      </label>

      <dl v-if="quote" id="get-nopal-quote" class="quote">
        <div>
          <dt>You get about</dt>
          <dd>{{ expectedNopal }} nOPAL</dd>
        </div>
        <div>
          <dt>Mint amount</dt>
          <dd>{{ quote.mintUsdc }} USDC</dd>
        </div>
        <div>
          <dt>Nysa fee</dt>
          <dd>{{ quote.feeUsdc }} USDC ({{ quote.feeBps }} bps)</dd>
        </div>
        <div>
          <dt>Plume fees</dt>
          <dd>{{ plumeFees }}</dd>
        </div>
        <div>
          <dt>Expected time</dt>
          <dd>{{ expectedTime }}</dd>
        </div>
        <div>
          <dt>Wallet approvals</dt>
          <dd>One, or two if your wallet signs one transaction at a time</dd>
        </div>
      </dl>
      <p v-else-if="quoteError" class="err" role="status">{{ quoteError }}</p>

      <button class="n-btn-block" :disabled="busy || !quote || !amountOk || available === false" @click="go">
        {{ busy ? 'Starting…' : 'Get nOPAL' }}
      </button>
    </template>

    <div v-else class="status" aria-live="polite">
      <template v-if="pending.stage === 'awaiting-signature'">
        <p>Waiting for your wallet to sign {{ pending.mintUsdc }} USDC of nOPAL.</p>
        <button class="n-btn-sm ghost" :disabled="busy" @click="continueSigning">Continue in wallet</button>
        <button class="n-btn-sm ghost" :disabled="busy" @click="dismissPlumeMint">Cancel</button>
      </template>
      <p v-else-if="pending.stage === 'sending'">Sending to Plume…</p>
      <template v-else-if="pending.stage === 'unknown'">
        <p class="err" role="status">
          We could not confirm whether this request was sent. Check your nOPAL balance before trying again.
        </p>
        <p v-if="pending.signature" class="why">Checking Plume for this request. It stays here until Plume knows it.</p>
        <button class="n-btn-sm ghost" @click="dismissPlumeMint">Dismiss</button>
      </template>
      <template v-else-if="pending.stage === 'sent'">
        <ul>
          <li>Mint: {{ MINT_TEXT[pending.solanaMint] ?? 'Waiting for Solana' }}</li>
          <li>{{ FEE_TEXT[pending.feeState] ?? 'Nysa fee status unknown' }}</li>
          <li v-if="pending.plumeStatus">Plume status: {{ pending.plumeStatus }}</li>
        </ul>
        <button v-if="settled" class="n-btn-sm ghost" @click="dismissPlumeMint">Done</button>
      </template>
      <p v-if="error" class="err" role="status">{{ error }}</p>
    </div>

    <p v-if="error && !pending" class="err" role="status">{{ error }}</p>
  </section>
</template>

<style scoped>
.get-nopal {
  display: grid;
  gap: 12px;
}
.sub,
.why {
  margin: 0;
  opacity: 0.8;
}
.amt {
  display: grid;
  gap: 4px;
}
.quote {
  display: grid;
  gap: 6px;
  margin: 0;
}
.quote div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.quote dt,
.quote dd {
  margin: 0;
}
.status ul {
  margin: 0 0 8px;
  padding-left: 18px;
}
</style>
