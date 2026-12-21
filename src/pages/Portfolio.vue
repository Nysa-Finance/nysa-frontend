<script setup>
import { event } from '../analytics.js'
import { ref, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { state, rowOf, priceOf, loadPoints, myPoints, riskOf, claimRewards, useTx } from '../store.js'
import { LIVE, LOOPS, LOOP_ENABLED, VAULTS, loopByMarket, loopMarket, tok, tokensOf } from '../../shared/config.js'
import {
  usd,
  usdFull,
  pct,
  amt,
  hfText as hfFmt,
  hfColor as hfTone,
  healthLevel,
  leverageText,
} from '../../shared/format.js'
import { healthFactor } from '../../shared/finance.js'
import TokenIcon from '../components/TokenIcon.vue'
import FarmPointsModal from '../components/FarmPointsModal.vue'
import TxProgress from '../components/TxProgress.vue'
import {
  loopPortfolioTotals,
  loopPositionView,
  netApyOnEquity,
  portfolioHealthFactor,
  reservesWithYield,
} from '../loop-positions.js'

const router = useRouter()
const view = ref('deposits')
const on = computed(() => !!state.address)
const loopPositions = computed(() => state.loopPositions ?? [])
// What USDY and the like earn through their price, by token id, as the Loop page shows it.
const yields = ref({})
async function loadYields() {
  try {
    const { strategies } = await (await fetch('/api/loop-strategies')).json()
    yields.value = Object.fromEntries(
      strategies.map((s) => [s.pair.collateral, s.carry?.assumptions?.collateralNativeApyPct]),
    )
  } catch {
    // Net APY stays "—" for whoever holds one of these tokens
  }
}
const rates = computed(() => reservesWithYield(state.reserves, yields.value))
const loopTotals = computed(() =>
  loopPortfolioTotals(
    loopPositions.value,
    Object.fromEntries(
      loopPositions.value.flatMap((p) => [p.collateral.tokenId, p.liability.tokenId]).map((id) => [id, priceOf(id)]),
    ),
    rates.value,
  ),
)
const loops = computed(() =>
  loopPositions.value.map((position) => {
    const loop = loopByMarket(position.market.id)
    const market = rates.value[loop.market]
    const pair = loopMarket(loop).pairs.find((p) => p.collateral === loop.collateral)
    const yieldMissing = loop.priceYield && yields.value[loop.collateral] == null
    const live = loopPositionView(position, {
      collateralPrice: priceOf(loop.collateral),
      debtPrice: priceOf(loop.debt),
      hold: yieldMissing ? null : market?.[loop.collateral]?.supplyAPR,
      borrow: market?.[loop.debt]?.borrowAPR,
      liqLtv: riskOf(loopMarket(loop), pair).liqLtv,
    })
    return { position, t: tok(loop.collateral), live }
  }),
)

const vaultDeposits = computed(() =>
  VAULTS.map((v) => ({ v, live: state.vaults[v.id], value: state.vaultPositions[v.id]?.value ?? 0 }))
    .filter((d) => d.value > 0)
    .map((d) => ({
      ...d,
      t: tok(d.live?.tokenId ?? 'svm-usdc'),
      usd: d.value * priceOf(d.live?.tokenId ?? 'svm-usdc'),
      apr: d.live?.apy ?? 0,
    })),
)
// Loan-token deposits here predate lending through the vaults.
const deposits = computed(() =>
  LIVE.flatMap((m) => tokensOf(m).map((t) => ({ m, t, units: rowOf(m, t.token_id)?.supplied ?? 0 })))
    .filter((d) => d.units > 0)
    .map((d) => ({
      ...d,
      usd: d.units * priceOf(d.t.token_id),
      apr: rates.value[d.m.id]?.[d.t.token_id]?.supplyAPR ?? 0,
    })),
)
const loans = computed(() =>
  LIVE.flatMap((m) =>
    m.loans.map((id) => {
      const units = rowOf(m, id)?.borrowed ?? 0
      const debtUsd = units * priceOf(id)
      const coll = m.collateral.map((c) => ({ t: tok(c), usd: (rowOf(m, c)?.supplied ?? 0) * priceOf(c) }))
      const collUsd = coll.reduce((s, c) => s + c.usd, 0)
      const pair = m.pairs.find((p) => p.liability === id)
      const liq = pair ? riskOf(m, pair).liqLtv : 0
      return {
        m,
        t: tok(id),
        units,
        usd: debtUsd,
        coll,
        collUsd,
        hf: healthFactor(collUsd, liq, debtUsd),
        apr: rowOf(m, id)?.reserve.borrowAPR ?? 0,
      }
    }),
  ).filter((l) => l.units > 0),
)
const loanPair = computed(
  () => loans.value[0] && loans.value[0].m.pairs.find((p) => p.liability === loans.value[0].t.token_id),
)
const supplied = computed(
  () =>
    deposits.value.reduce((s, d) => s + d.usd, 0) +
    vaultDeposits.value.reduce((s, d) => s + d.usd, 0) +
    loopTotals.value.suppliedUsd,
)
const directLending = computed(() => deposits.value.filter((d) => d.m.loans.includes(d.t.token_id)))
const borrowed = computed(() => loans.value.reduce((s, l) => s + l.usd, 0) + loopTotals.value.borrowedUsd)
const yieldUnknown = computed(() => {
  const held = [...deposits.value.map((d) => d.t.token_id), ...loopPositions.value.map((p) => p.collateral.tokenId)]
  return LOOPS.some((l) => l.priceYield && held.includes(l.collateral) && yields.value[l.collateral] == null)
})
const netApy = computed(() => {
  if (yieldUnknown.value) return null
  const earn =
    deposits.value.reduce((s, d) => s + d.usd * d.apr, 0) +
    vaultDeposits.value.reduce((s, d) => s + d.usd * d.apr, 0) -
    loans.value.reduce((s, l) => s + l.usd * l.apr, 0) +
    loopTotals.value.netAprUsd
  return netApyOnEquity(earn, supplied.value, borrowed.value)
})
const hf = computed(() =>
  portfolioHealthFactor(
    loans.value.map((loan) => loan.hf),
    loopTotals.value,
  ),
)
const hfText = (v) => (on.value ? (v === null ? '—' : hfFmt(v)) : '—')
const hfColor = (v) => (on.value && v !== null ? hfTone(v) : 'var(--n-text-3)')
const pointsOpen = ref(false)
function openPoints() {
  pointsOpen.value = true
  event('Farm Points opened', { from: 'portfolio' })
}
const points = computed(myPoints)
onMounted(() => {
  loadPoints()
  loadYields()
})
const go = (m, mode, tab, asset) =>
  router.push({ name: 'market-detail', params: { id: m.id }, query: { mode, tab, asset } })
const goVault = (v, tab) => router.push({ name: 'vault', params: { id: v.id }, query: { tab } })
const manageLoop = (position) => router.push({ name: 'loop', query: { position: position.id } })
const claimable = computed(() =>
  LIVE.map((m) => {
    const by = {}
    for (const p of state.claimable[m.id] ?? []) by[p.symbol] = (by[p.symbol] ?? 0) + p.amount
    return { m, items: Object.entries(by) }
  }).filter((c) => c.items.length),
)
const { tx: claimTx, run: runClaim, reset: resetClaim } = useTx()
const claim = (m) => runClaim([{ label: 'Claim rewards', run: () => claimRewards(m) }])
</script>

<template>
  <div class="n-page-head">
    <h1 class="n-h1">Portfolio</h1>
    <p class="n-sub">Track your positions across all markets</p>
  </div>
  <div v-if="!on" class="n-banner">Connect a wallet to see your positions.</div>

  <div class="n-stats stat-4">
    <div class="n-stat">
      <div class="k">Total deposits</div>
      <div class="v">{{ on ? usd(supplied) : '—' }}</div>
    </div>
    <div class="n-stat">
      <div class="k">Total Borrowed</div>
      <div class="v">{{ on ? usd(borrowed) : '—' }}</div>
    </div>
    <div class="n-stat">
      <div class="k">Net APY</div>
      <div class="v" :class="on && netApy < 0 ? 'neg' : 'accent'">{{ on ? pct(netApy) : '—' }}</div>
    </div>
    <div class="n-stat">
      <div class="k">Health Factor</div>
      <div class="v" :style="{ color: hfColor(hf) }">{{ hfText(hf) }}</div>
    </div>
  </div>

  <section v-if="on && loops.length" class="loops">
    <div class="loops-h">
      <h2 class="n-h2">Loop positions</h2>
      <span class="n-num">{{ usdFull(loopTotals.suppliedUsd - loopTotals.borrowedUsd) }} net value</span>
    </div>
    <div class="n-table">
      <div class="n-thead lp-grid">
        <div>Loop</div>
        <div>Net value</div>
        <div>Net APY</div>
        <div>Liquidation price</div>
        <div />
      </div>
      <div v-for="{ position, t, live } in loops" :key="position.id" class="n-tr lp-grid">
        <div class="n-cell">
          <div class="n-asset">
            <TokenIcon :token="t" size="sm" />{{ t.name }} loop
            <span v-if="live.leverage" class="n-chip">{{ leverageText(live.leverage) }}</span>
          </div>
        </div>
        <div class="n-cell n-num" data-label="Net value">{{ usdFull(live.net) }}</div>
        <div class="n-cell n-num apy" :class="live.netApy < 0 ? 'neg' : 'up'" data-label="Net APY">
          {{ pct(live.netApy) }}
        </div>
        <div class="n-cell n-num" data-label="Liquidation price">
          <div v-if="live.liqPrice" class="liq">
            ${{ live.liqPrice.toFixed(4) }}
            <div class="fall" :class="healthLevel(live.hf)[0]">
              {{ live.fall > 0 ? `${pct(live.fall, 1)} below today's price` : 'Can be liquidated now' }}
            </div>
          </div>
          <span v-else>—</span>
        </div>
        <div class="n-cell n-actions">
          <button v-if="LOOP_ENABLED || state.loopVisible" class="n-btn-sm ghost" @click="manageLoop(position)">
            Manage
          </button>
        </div>
      </div>
    </div>
  </section>

  <div v-if="on" class="n-banner split">
    <span v-if="points"
      >Farm Points: <b>#{{ points.rank }}</b> with <b>{{ amt(points.points, 2) }}</b> points.</span
    >
    <span v-else
      >Deposit in {{ VAULTS[0]?.name ?? 'an Earn vault' }} to start earning Farm Points. Points accrue as deposited
      balance × time, snapshotted every hour.</span
    >
    <button class="n-btn-sm ghost" @click="openPoints">View leaderboard</button>
  </div>

  <div v-for="c in claimable" :key="c.m.id" class="n-banner reward split">
    <span
      >Unclaimed rewards from {{ c.m.name }}:
      <b>{{ c.items.map(([name, a]) => `${amt(a, 4)} ${name}`).join(' + ') }}</b></span
    >
    <button class="n-btn-sm" :disabled="claimTx.status === 'running'" @click="claim(c.m)">Claim</button>
  </div>
  <TxProgress :tx="claimTx" @dismiss="resetClaim" />
  <div v-if="directLending.length && VAULTS[0]" class="n-banner">
    You have {{ directLending.map((d) => `${amt(d.units)} ${d.t.name}`).join(' + ') }} lent directly to a market.
    Lending now goes through
    <RouterLink :to="{ name: 'vault', params: { id: VAULTS[0].id } }" class="link">{{ VAULTS[0].name }}</RouterLink>:
    withdraw below and deposit there to earn the vault's yield.
  </div>
  <div v-if="state.swapVisible && loanPair" class="n-banner swap-portfolio-cta">
    Want {{ tok(loanPair.collateral).name }} after borrowing {{ tok(loanPair.liability).name }}?
    <RouterLink :to="{ name: 'swap', query: { input: loanPair.liability, output: loanPair.collateral } }" class="link"
      >Buy {{ tok(loanPair.collateral).name }} →</RouterLink
    >
    Locked collateral is never used for a swap.
  </div>

  <div class="n-seg toggle">
    <button :class="{ on: view === 'deposits' }" :aria-pressed="view === 'deposits'" @click="view = 'deposits'">
      Active deposits
    </button>
    <button :class="{ on: view === 'loans' }" :aria-pressed="view === 'loans'" @click="view = 'loans'">
      Active loans
    </button>
  </div>

  <div v-if="view === 'deposits'" class="n-table">
    <div class="n-thead dp-grid">
      <div>Vault / Market</div>
      <div>Deposited</div>
      <div>Value</div>
      <div />
    </div>
    <div v-if="!on" class="n-empty">Connect a wallet to see your deposits.</div>
    <div v-else-if="!deposits.length && !vaultDeposits.length" class="n-empty">No active deposits.</div>
    <template v-else
      ><div v-for="d in vaultDeposits" :key="d.v.id" class="n-tr dp-grid">
        <div class="n-cell" data-label="Market">
          <span class="mk">{{ d.live?.name ?? d.v.name }}</span> <span class="n-chip">Vault</span>
        </div>
        <div class="n-cell n-asset" data-label="Deposited">
          <TokenIcon :token="d.t" size="sm" /><span class="n-num">{{ amt(d.value) }} {{ d.t.name }}</span>
        </div>
        <div class="n-cell n-muted n-num" data-label="Value">{{ usd(d.usd) }}</div>
        <div class="n-cell n-actions">
          <button class="n-btn-sm" @click="goVault(d.v, 'deposit')">Deposit</button>
          <button class="n-btn-sm ghost" @click="goVault(d.v, 'withdraw')">Withdraw</button>
        </div>
      </div>
      <div v-for="d in deposits" :key="d.m.id + d.t.token_id" class="n-tr dp-grid">
        <div class="n-cell" data-label="Market">
          <span class="mk">{{ d.m.name }}</span> <span class="n-chip mainnet">Solana</span>
        </div>
        <div class="n-cell n-asset" data-label="Deposited">
          <TokenIcon :token="d.t" size="sm" /><span class="n-num">{{ amt(d.units) }} {{ d.t.name }}</span>
        </div>
        <div class="n-cell n-muted n-num" data-label="Value">{{ usd(d.usd) }}</div>
        <div class="n-cell n-actions">
          <button class="n-btn-sm ghost" @click="go(d.m, 'withdraw', undefined, d.t.token_id)">Withdraw</button>
        </div>
      </div></template
    >
  </div>

  <div v-else class="n-table">
    <div class="n-thead pl-grid">
      <div>Loan</div>
      <div>Loan value</div>
      <div>Collateral</div>
      <div>Collateral value</div>
      <div>Health factor</div>
      <div />
    </div>
    <div v-if="!on" class="n-empty">Connect a wallet to see your loans.</div>
    <div v-else-if="!loans.length" class="n-empty">No active loans.</div>
    <template v-else
      ><div v-for="l in loans" :key="l.m.id + l.t.token_id" class="n-tr pl-grid">
        <div class="n-cell n-asset" data-label="Loan">
          <TokenIcon :token="l.t" size="sm" /><span class="n-num">{{ amt(l.units) }} {{ l.t.name }}</span>
        </div>
        <div class="n-cell n-muted n-num" data-label="Loan value">{{ usd(l.usd) }}</div>
        <div class="n-cell" data-label="Collateral">
          <div class="n-tok-group"><TokenIcon v-for="c in l.coll" :key="c.t.token_id" :token="c.t" size="sm" /></div>
        </div>
        <div class="n-cell n-muted n-num" data-label="Collateral value">{{ usd(l.collUsd) }}</div>
        <div class="n-cell n-num" data-label="Health factor" :style="{ color: hfColor(l.hf), fontWeight: 600 }">
          {{ hfText(l.hf) }}
        </div>
        <div class="n-cell n-actions">
          <button class="n-btn-sm" @click="go(l.m, undefined, 'repay', l.t.token_id)">Repay</button>
          <button class="n-btn-sm ghost" @click="go(l.m, undefined, 'borrow', l.t.token_id)">Add collateral</button>
        </div>
      </div></template
    >
  </div>
  <FarmPointsModal v-if="pointsOpen" @close="pointsOpen = false" />
</template>

<style scoped>
.mk {
  font-weight: 600;
}
.link {
  color: var(--n-pink);
}
.swap-portfolio-cta {
  line-height: 1.6;
}
.loops {
  margin-bottom: 34px;
}
.loops-h {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 16px;
}
.loops-h .n-num {
  color: var(--n-text-3);
  font-size: 14px;
}
.lp-grid {
  grid-template-columns: 1.6fr 1fr 1fr 1.3fr 100px;
}
.lp-grid .n-chip {
  font-weight: 400;
}
.apy {
  font-weight: 600;
}
.up {
  color: var(--n-green);
}
.neg {
  color: var(--n-red);
}
.fall {
  color: var(--n-text-4);
  font-size: 12px;
}
.fall.warn {
  color: var(--n-amber);
}
.fall.bad {
  color: var(--n-red);
}
@media (max-width: 860px) {
  .liq {
    text-align: right;
  }
}
</style>
