<script setup>
import Boost from '../components/Boost.vue'
import { ref, computed } from 'vue'
import { useRouter } from 'vue-router'
import { state, vaultApyNote } from '../store.ts'
import { VAULTS, tok } from '../../shared/config.ts'
import { usd, pct } from '../../shared/format.ts'
import TokenIcon from '../components/TokenIcon.vue'
import FarmPointsModal from '../components/FarmPointsModal.vue'

const router = useRouter()
const pointsOpen = ref(false)
const rows = computed(() => VAULTS.map((v) => ({ v, live: state.vaults[v.id] })))
const go = (v) => router.push({ name: 'vault', params: { id: v.id } })
// across vaults, weighted by deposits
const utilization = computed(() => {
  const live = Object.values(state.vaults)
  const total = live.reduce((s, x) => s + x.totalUsd, 0)
  return total > 0 ? live.reduce((s, x) => s + x.utilization * x.totalUsd, 0) / total : null
})
</script>

<template>
  <div class="n-page-head">
    <h1 class="n-h1">Earn</h1>
    <p class="n-sub">Select a Nysa-curated Vault to earn yield on your assets according to your risk profile.</p>
  </div>
  <div class="n-stats ea-stats">
    <div class="n-stat">
      <div class="k">TVL</div>
      <div class="v">
        <span v-if="state.stats">{{ usd(state.stats.tvl) }}</span><span v-else class="n-skel" />
      </div>
    </div>
    <div class="n-stat">
      <div class="k">Active depositors</div>
      <div class="v">
        <span v-if="state.stats">{{ state.stats.depositors.toLocaleString('en-US') }}</span><span
          v-else
          class="n-skel"
        />
      </div>
    </div>
    <div class="n-stat">
      <div class="k">Utilization rate</div>
      <div class="v">
        <span v-if="utilization != null">{{ pct(utilization) }}</span><span v-else class="n-skel" />
      </div>
    </div>
  </div>
  <div class="n-banner split">
    <div>
      <div class="n-banner-t">Nysa Vaults are now safer than ever.</div>
      <div class="n-banner-s">
        Introducing Sentry: A deterministic agent (currently in Read-Only Mode) designed to detect potential Bad Debt
        scenarios across markets where Nysa Lending Vaults have exposure.
      </div>
    </div>
    <RouterLink to="/sentry" class="n-btn-sm ghost">Explore Sentry →</RouterLink>
  </div>
  <div class="n-table ea-table">
    <div class="n-thead ea-grid">
      <div>Vault</div>
      <div>Network</div>
      <div>Infra</div>
      <div>APY</div>
      <div>Exposure</div>
      <div>Total Deposits</div>
    </div>
    <template v-if="state.loaded">
      <div v-for="x in rows" :key="x.v.id" class="n-tr click ea-grid" @click="go(x.v)">
        <div class="n-cell n-asset" data-label="Vault">
          <div class="vault-id">
            <TokenIcon v-if="x.live?.tokenId" :token="tok(x.live.tokenId)" />
            <div class="name-col">
              <span class="name">{{ x.live?.name ?? x.v.name }}</span>
              <button
                v-if="x.v.farmPoints"
                type="button"
                class="n-farm-points"
                title="View the Farm Points leaderboard"
                @click.stop="pointsOpen = true"
              >
                Farm Points
              </button>
            </div>
          </div>
        </div>
        <div class="n-cell" data-label="Network"><span class="n-chip mainnet">Solana</span></div>
        <div class="n-cell" data-label="Infra"><span class="n-chip">Kamino</span></div>
        <div class="n-cell n-accent n-num" data-label="APY">
          <span
            >{{ x.live ? pct(x.live.apy) : '—' }}<Boost v-if="x.live?.rewardsApy" :title="vaultApyNote(x.live)"
          /></span>
        </div>
        <div class="n-cell" data-label="Exposure">
          <div class="n-tok-group" :title="x.live?.exposureTokens.map((t) => tok(t).name).join(', ')">
            <TokenIcon v-for="t in x.live?.exposureTokens ?? []" :key="t" :token="tok(t)" size="sm" />
          </div>
        </div>
        <div class="n-cell n-num" data-label="Total Deposits">{{ x.live ? usd(x.live.totalUsd) : '—' }}</div>
      </div>
      <div v-if="!rows.length" class="n-empty">No vaults are live yet.</div>
    </template>
    <div v-else class="n-tr ea-grid"><span v-for="i in 6" :key="i" class="n-skel" /></div>
  </div>
  <div class="ea-cards">
    <template v-if="state.loaded">
      <div
        v-for="x in rows"
        :key="x.v.id"
        class="ea-card"
        role="link"
        tabindex="0"
        @click="go(x.v)"
        @keydown.enter="go(x.v)"
      >
        <div class="ea-head">
          <div class="vault-id">
            <TokenIcon v-if="x.live?.tokenId" :token="tok(x.live.tokenId)" />
            <div class="name-col">
              <span class="name">{{ x.live?.name ?? x.v.name }} <span class="arrow">→</span></span>
              <button
                v-if="x.v.farmPoints"
                type="button"
                class="n-farm-points"
                title="View the Farm Points leaderboard"
                @click.stop="pointsOpen = true"
              >
                Farm Points
              </button>
            </div>
          </div>
          <div class="ea-apy">
            <span class="n-accent"
              >{{ x.live ? pct(x.live.apy) : '—' }}<Boost v-if="x.live?.rewardsApy" :title="vaultApyNote(x.live)"
            /></span>
            <span class="k">APY</span>
          </div>
        </div>
        <div class="ea-rows">
          <div class="ea-row"><span class="k">Network</span><span class="n-chip mainnet">Solana</span></div>
          <div class="ea-row"><span class="k">Infra</span><span class="n-chip">Kamino</span></div>
          <div class="ea-row">
            <span class="k">Exposure</span>
            <div class="n-tok-group" :title="x.live?.exposureTokens.map((t) => tok(t).name).join(', ')">
              <TokenIcon v-for="t in x.live?.exposureTokens ?? []" :key="t" :token="tok(t)" size="sm" />
            </div>
          </div>
          <div class="ea-row">
            <span class="k">Total Deposits</span><span class="n-num">{{ x.live ? usd(x.live.totalUsd) : '—' }}</span>
          </div>
        </div>
      </div>
      <div v-if="!rows.length" class="n-empty">No vaults are live yet.</div>
    </template>
    <div v-else class="ea-card"><span class="n-skel" /></div>
  </div>
  <FarmPointsModal v-if="pointsOpen" @close="pointsOpen = false" />
</template>

<style scoped>
.ea-stats {
  grid-template-columns: repeat(3, 1fr);
  margin-bottom: 22px;
}
.ea-grid {
  grid-template-columns: 1.8fr 1fr 1fr 1.1fr 1fr 1.1fr;
}
.vault-id {
  display: flex;
  align-items: center;
  gap: 12px;
}
.name-col {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}
.ea-cards {
  display: none;
  flex-direction: column;
  gap: 14px;
}
.ea-card {
  border: 1px solid var(--n-line);
  border-radius: 12px;
  background: var(--n-bg-2);
  padding: 20px 22px 12px;
  cursor: pointer;
  transition: border-color 0.15s;
}
.ea-card:hover,
.ea-card:focus-visible {
  border-color: var(--n-line-2);
}
.ea-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--n-line);
}
.ea-head .vault-id {
  align-items: flex-start;
}
.ea-head .name {
  font-size: 18px;
  white-space: nowrap;
  line-height: 32px;
}
.arrow {
  margin-left: 4px;
  color: var(--n-text-3);
  font-weight: 400;
}
.ea-apy {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ea-apy .k {
  font-size: 11px;
  font-weight: 400;
}
.k {
  color: var(--n-text-3);
}
.ea-rows {
  padding-top: 8px;
}
.ea-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 48px;
  font-size: 14px;
}
@media (max-width: 860px) {
  .ea-table {
    display: none;
  }
  .ea-cards {
    display: flex;
  }
}
.name {
  font-weight: 600;
}
</style>
