<script setup>
// Sentry's security checks on what RWA Prime is exposed to (server/sentry.ts decides every status).
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { loadSentry } from '../store.ts'
import { TOKENS, VAULTS, tok } from '../../shared/config.ts'
import TokenIcon from '../components/TokenIcon.vue'
import Section from '../components/Section.vue'
import HelpTip from '../components/HelpTip.vue'
import StatusDot from '../components/StatusDot.vue'

const POLL_MS = 5000
const STALE_SEC = 60 // as the server: an answer this old no longer says anything about now

const data = ref(null)
const receivedAt = ref(0)
const failed = ref(false) // only matters before the first answer: later the data just ages into "off"
const now = ref(Date.now())
async function load() {
  try {
    data.value = await loadSentry()
    receivedAt.value = now.value = Date.now()
  } catch {
    failed.value = true
  }
}
let poll, clock
const visible = () => document.visibilityState === 'visible' && load()
onMounted(() => {
  load()
  poll = setInterval(visible, POLL_MS)
  clock = setInterval(() => (now.value = Date.now()), 1000)
  document.addEventListener('visibilitychange', visible)
})
onUnmounted(() => {
  clearInterval(poll)
  clearInterval(clock)
  document.removeEventListener('visibilitychange', visible)
})

const ageSec = computed(() =>
  data.value?.ageSec == null
    ? null
    : data.value.ageSec + Math.max(0, Math.round((now.value - receivedAt.value) / 1000)),
)
const stale = computed(() => !data.value || (now.value - receivedAt.value) / 1000 > STALE_SEC)
const live = computed(() => !stale.value && data.value.live && ageSec.value <= STALE_SEC)
const seen = (status) => (stale.value ? 'off' : status)
const ago = computed(() => {
  const s = ageSec.value
  if (s == null) return ''
  if (s < 60) return `${s}s ago`
  return s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`
})
const alerting = computed(() => !!data.value && seen(data.value.status) === 'alert')
// Read out by screen readers when it changes: the badge itself ticks every second.
const announced = computed(() => {
  if (!data.value) return failed.value ? 'Security status unavailable' : ''
  if (alerting.value) return 'Alert triggered' // also while another check is unavailable
  if (!live.value) return 'Security status unavailable'
  return { ok: 'All checks healthy', off: 'Some checks unavailable' }[data.value.status]
})
const token = (t) => Object.values(TOKENS).find((x) => x.mint === t.mint) ?? { name: t.name }
const price = (v) => (v == null || stale.value ? '—' : `$${v.toFixed(4)}`)
const deviation = (f) => {
  if (stale.value || f.expected == null || f.current == null) return '—'
  const pct = Math.round((f.current / f.expected - 1) * 1e4) / 100
  return `${pct < 0 ? '−' : pct > 0 ? '+' : ''}${Math.abs(pct).toFixed(2)}%`
}

const MARKET_CHECKS = [
  [
    'reserve',
    'Reserve pause',
    'One of the reserves within the same market where the vault has exposure has been paused.',
  ],
  [
    'readOnly',
    'Read-only',
    'The market where the vault has exposure has entered read-only mode: no borrows, no liquidations.',
  ],
  ['borrow', 'Borrow pause', 'Borrowing operations have been paused.'],
  ['liquidations', 'Liquidations pause', 'Liquidation operations have been paused.'],
  [
    'multisig',
    'Multisig pause',
    'The multisig administrator has proposed or executed a pause of the entire market. “No multisig”: a single wallet controls the market, so a pause gives no advance notice.',
  ],
]
const TOKEN_CHECKS = [
  ['locks', 'Token locks', 'The exposed token has been frozen or locked by its smart contract.'],
  ['minting', 'Suspected minting', "The token's total supply experiences an abnormal spike."],
]
const FEED_CHECKS = [
  ['breaker', 'Kamino breaker', "Kamino's heuristic price-feed boundaries have been triggered."],
  ['expected', 'Expected vs current', 'The price feed deviates from the expected price of the underlying token.'],
]

const FAQ = [
  [
    'Are decisions made by AI?',
    [
      'No. Sentry is a deterministic agent. It reads Boolean values and evaluates them against predefined thresholds to determine whether an alert should be triggered.',
    ],
  ],
  [
    "What happens if Sentry's private key is compromised?",
    [
      'In Read-only Mode, Sentry has no private key. It only reads public on-chain data and cannot move funds.',
      'If automatic withdrawals are enabled in the future, Sentry will act as an Allocation Admin. It will manage allocations only for markets previously approved by a 3/4 multisig and protected by a 7-day timelocked wallet.',
      'It will not be able to create new allocations, so even an exposed private key could not move funds into suspicious markets.',
    ],
  ],
  [
    'What happens if Sentry triggers a false positive?',
    [
      'No funds move. In Read-only Mode, an alert only notifies the Nysa team, who review it before taking any action.',
      "If automatic withdrawals are enabled in the future, a false positive would leave RWA Prime's allocation in Reserve for a few hours without accruing any yield, until a human review reactivates it.",
      'We call this approach "Exit First, Ask Later."',
      'It reflects one of our fundamental principles: zero tolerance for bad exposure. Instantly withdrawable liquidity comes first.',
    ],
  ],
]
</script>

<template>
  <div class="n-page-head">
    <div class="title">
      <h1 class="n-h1">Sentry</h1>
      <span class="n-chip warn">Read-only Mode</span>
    </div>
    <p class="n-sub intro">
      Sentry is the deterministic agent designed to detect potential Bad Debt exposure across Nysa-Curated Lending
      Vaults. This dashboard provides all users with real-time visibility into the security checks performed by Sentry.
    </p>
    <p class="n-sub intro mode">
      In Read-only Mode, Sentry can only flag a potential Bad Debt risk. Any action is then validated by a human.
    </p>
  </div>

  <div class="bar">
    <div class="vault">
      <TokenIcon :token="tok('svm-usdc')" /><b>{{ VAULTS[0].name }}</b>
    </div>
    <span v-if="live" class="live" :class="{ bad: alerting }"
      ><i />Live<em>Updated {{ ago }}</em></span
    >
    <span v-else-if="data || failed" class="live off"
      >Status unavailable<template v-if="ago"> · last update {{ ago }}</template></span
    >
    <StatusDot v-if="alerting && !live" status="alert" word />
    <ul class="legend" role="list">
      <li><StatusDot status="ok" word /></li>
      <li><StatusDot status="off" word /></li>
      <li><StatusDot status="alert" word>Alert triggered</StatusDot></li>
    </ul>
    <p class="sr" role="status">{{ announced }}</p>
  </div>

  <div v-if="!data" class="n-table wait">
    <div class="n-empty">
      {{ failed ? 'Security checks are temporarily unavailable.' : 'Reading security checks…' }}
    </div>
  </div>
  <!-- The explicit roles repeat the tags on purpose: with display: grid Safari can drop a table's semantics. -->
  <template v-else>
    <section>
      <h2 id="sentry-markets" class="n-h2">Market exposure</h2>
      <div class="n-table">
        <table role="table" aria-labelledby="sentry-markets">
          <thead>
            <tr class="n-thead m-grid" role="row">
              <th scope="col" role="columnheader">Market</th>
              <th
                v-for="[k, label, text] in MARKET_CHECKS"
                :key="k"
                class="th"
                scope="col"
                role="columnheader"
                :abbr="label"
              >
                {{ label }}<HelpTip :label="label">{{ text }}</HelpTip>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in data.markets.rows" :key="m.market" class="n-tr m-grid" role="row">
              <th class="n-cell n-asset head" scope="row" role="rowheader" :abbr="m.name">
                <TokenIcon :token="tok(m.collateral[0]) ?? { name: m.name }" size="sm" />{{ m.name
                }}<StatusDot :status="seen(m.status)" class="dot" />
              </th>
              <td v-for="[k, label, text] in MARKET_CHECKS" :key="k" class="n-cell" role="cell">
                <span class="lab"
                  >{{ label }}<HelpTip :label="label">{{ text }}</HelpTip></span
                ><span v-if="seen(m.checks[k]) === 'none'" class="none">No multisig</span
                ><StatusDot v-else :status="seen(m.checks[k])" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
    <div class="two">
      <section>
        <h2 id="sentry-tokens" class="n-h2 st">Tokens exposure<StatusDot :status="seen(data.tokens.status)" word /></h2>
        <div class="n-table">
          <table role="table" aria-labelledby="sentry-tokens">
            <thead>
              <tr class="n-thead t-grid" role="row">
                <th scope="col" role="columnheader">Token</th>
                <th
                  v-for="[k, label, text] in TOKEN_CHECKS"
                  :key="k"
                  class="th"
                  scope="col"
                  role="columnheader"
                  :abbr="label"
                >
                  {{ label }}<HelpTip :label="label">{{ text }}</HelpTip>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in data.tokens.rows" :key="t.mint" class="n-tr t-grid" role="row">
                <th class="n-cell n-asset head" scope="row" role="rowheader">
                  <TokenIcon :token="token(t)" size="sm" />{{ token(t).name }}
                </th>
                <td v-for="[k, label, text] in TOKEN_CHECKS" :key="k" class="n-cell" role="cell">
                  <span class="lab"
                    >{{ label }}<HelpTip :label="label">{{ text }}</HelpTip></span
                  ><StatusDot :status="seen(t.checks[k])" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <h2 id="sentry-feeds" class="n-h2 st">Price feeds<StatusDot :status="seen(data.feeds.status)" word /></h2>
        <div class="n-table">
          <table role="table" aria-labelledby="sentry-feeds">
            <thead>
              <tr class="n-thead f-grid" role="row">
                <th scope="col" role="columnheader">Feed</th>
                <th
                  v-for="[k, label, text] in FEED_CHECKS"
                  :key="k"
                  class="th"
                  scope="col"
                  role="columnheader"
                  :abbr="label"
                >
                  {{ label }}<HelpTip :label="label">{{ text }}</HelpTip>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in data.feeds.rows" :key="f.mint" class="n-tr f-grid" role="row">
                <th class="n-cell n-asset head" scope="row" role="rowheader">
                  <TokenIcon :token="token(f)" size="sm" />{{ token(f).name }}
                </th>
                <td
                  v-for="[k, label, text] in FEED_CHECKS"
                  :key="k"
                  class="n-cell"
                  role="cell"
                  :class="{ exp: k === 'expected' }"
                >
                  <span class="lab"
                    >{{ label }}<HelpTip :label="label">{{ text }}</HelpTip></span
                  ><StatusDot :status="seen(f.checks[k])" />
                  <div v-if="k === 'expected'" class="nums n-num">
                    <span><em>Expected</em>{{ price(f.expected) }}</span>
                    <span><em>Current</em>{{ price(f.current) }}</span>
                    <span :class="{ bad: seen(f.checks.expected) === 'alert' }"
                      ><em>Deviation</em>{{ deviation(f) }}</span
                    >
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </template>

  <section>
    <h2 class="n-h2">Frequently asked questions</h2>
    <div class="faq">
      <Section v-for="([q, a], i) in FAQ" :key="q" :title="q" name="sentry-faq" :open="i === 0">
        <p v-for="p in a" :key="p">{{ p }}</p>
      </Section>
    </div>
  </section>
</template>

<style scoped>
.title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 14px;
}
.mode {
  margin-top: 8px;
  color: var(--n-text);
}
.intro {
  max-width: 860px;
  line-height: 1.6;
}
.bar {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 36px;
}
.vault {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 18px;
}
.vault b {
  font-weight: 600;
}
.live {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 13px;
  border: 1px solid var(--n-line-2);
  border-radius: 999px;
  font-size: 12px;
  color: var(--n-text);
}
.live i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--n-green);
  animation: beat 2s ease-out infinite;
  --c: #3ddc8466;
}
.live.bad i {
  background: var(--n-red);
  --c: #ff5d5d66;
}
.live em {
  font-style: normal;
  color: var(--n-text-3);
}
.live.off {
  color: var(--n-amber);
  border-color: #e8b33959;
}
@keyframes beat {
  0% {
    box-shadow: 0 0 0 0 var(--c);
  }
  70%,
  100% {
    box-shadow: 0 0 0 7px transparent;
  }
}
@media (forced-colors: active) {
  .live i {
    forced-color-adjust: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .live i {
    animation: none;
  }
}
.legend {
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  margin-left: auto;
  font-size: 12px;
  color: var(--n-text-3);
}
.legend li {
  display: flex;
  align-items: center;
  gap: 8px;
}
table,
thead,
tbody {
  display: block;
}
th {
  text-align: start;
}
.n-thead th {
  font-weight: 400;
}
section {
  margin-bottom: 40px;
  min-width: 0;
}
.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 620px), 1fr)); /* side by side once both tables fit */
  gap: 0 24px;
}
.wait {
  margin-bottom: 40px;
}
.st {
  display: flex;
  align-items: center;
  gap: 14px;
}
.th {
  display: flex;
  align-items: center;
  gap: 8px;
}
.m-grid {
  grid-template-columns: 1.7fr 1.05fr 0.9fr 1.05fr 1.3fr 1.1fr;
}
.t-grid {
  grid-template-columns: 1.1fr 1fr 1.2fr;
}
.f-grid {
  grid-template-columns: 1fr 1fr 2.1fr;
}
.two .n-tr {
  min-height: 82px;
}
.lab {
  display: none;
}
.none {
  font-size: 13px;
  color: var(--n-text-3);
}
.exp {
  display: flex;
  align-items: center;
  gap: 14px;
}
.nums {
  display: flex;
  gap: 16px;
  font-size: 13px;
}
.nums span {
  display: flex;
  flex-direction: column;
}
.nums em {
  font-style: normal;
  font-size: 11px;
  color: var(--n-text-3);
}
.nums .bad {
  color: var(--n-red);
}
.faq {
  display: grid;
  gap: 12px;
}
.faq p {
  max-width: 860px;
  color: var(--n-text-2);
  font-size: 14px;
  line-height: 1.6;
}
.faq p + p {
  margin-top: 10px;
}
@media (max-width: 860px) {
  .n-tr > .n-cell::before {
    content: none;
  } /* the label is in the cell, with its "?" */
  .lab {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--n-text-3);
  }
  .head {
    justify-content: flex-start !important;
  }
  .head .dot {
    margin-left: auto;
  }
  .two .n-tr {
    min-height: 0;
  }
  .exp {
    flex-wrap: wrap;
  }
  .nums {
    width: 100%;
    justify-content: space-between;
  }
  .legend {
    margin-left: 0;
  }
}
</style>
