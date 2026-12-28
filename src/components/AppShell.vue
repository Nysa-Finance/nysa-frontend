<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { state, disconnect } from '../store.ts'
import { explorer } from '../../shared/config.ts'
import { short } from '../../shared/format.ts'
import { medium, narrow } from '../narrow.ts'
import NDialog from './NDialog.vue'
import SideNav from './SideNav.vue'
import ConnectModal from './ConnectModal.vue'
import WalletHandoff from './WalletHandoff.vue'
import BlockedWallet from './BlockedWallet.vue'

const menu = ref(false)
const drawer = ref(false) // the sections on phones
// The sidebar as a strip of icons: always where the page needs the room, elsewhere if the visitor chose it.
const STRIP_KEY = 'nysa-sidebar-strip'
const chosen = ref(false)
try {
  chosen.value = localStorage.getItem(STRIP_KEY) === '1'
} catch {
  /* storage blocked: it starts open */
}
const strip = computed(() => medium.value || chosen.value)
function toggleStrip() {
  chosen.value = !chosen.value
  try {
    localStorage.setItem(STRIP_KEY, chosen.value ? '1' : '0')
  } catch {
    /* storage blocked: the choice lasts until the page is reloaded */
  }
}
const copied = ref(false)
const route = useRoute()
watch(
  () => route.path,
  () => {
    drawer.value = false
    menu.value = false
  },
)
// The account menu closes on Esc, like every overlay.
const onKey = (e) => {
  if (e.key === 'Escape') menu.value = false
}
onMounted(() => addEventListener('keydown', onKey))
onBeforeUnmount(() => removeEventListener('keydown', onKey))
async function copyAddress() {
  try {
    await navigator.clipboard.writeText(state.address)
    copied.value = true
    setTimeout(() => {
      copied.value = false
    }, 1500)
  } catch {
    /* clipboard refused: nothing to do */
  }
}
</script>

<template>
  <div class="n-app" :class="{ strip }">
    <div v-if="state.loading && !state.loaded" class="n-progress" />
    <aside v-if="!narrow" class="side">
      <div class="side-head">
        <RouterLink to="/" class="n-brand" aria-label="nysa"
          ><img src="/app/logo.png" alt="" /><span v-if="!strip">nysa</span></RouterLink
        >
        <button
          v-if="!medium"
          class="icon-btn"
          :aria-label="strip ? 'Expand sidebar' : 'Collapse sidebar'"
          :aria-expanded="!strip"
          @click="toggleStrip"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM10 5v14" /></svg>
        </button>
      </div>
      <SideNav :strip="strip" />
    </aside>
    <header class="n-nav" :class="{ raised: menu }">
      <button
        class="icon-btn menu-btn"
        aria-label="Open menu"
        aria-haspopup="dialog"
        :aria-expanded="drawer"
        @click="drawer = true"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
      </button>
      <RouterLink to="/" class="n-brand"><img src="/app/logo.png" alt="" /><span>nysa</span></RouterLink>
      <div class="n-nav-right">
        <span class="n-pill net"><span class="n-dot" />Solana</span>
        <button v-if="!state.address" class="n-btn-grad" @click="state.connectOpen = true">Connect wallet</button>
        <button v-else class="n-pill account" :class="{ open: menu }" :aria-expanded="menu" @click="menu = !menu">
          <span class="n-dot" />{{ short(state.address)
          }}<svg
            class="chev"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <button
          class="n-wallet-btn"
          :class="{ on: state.address, open: menu }"
          :aria-label="state.address ? `Wallet ${short(state.address)}` : 'Connect wallet'"
          :aria-expanded="state.address ? menu : undefined"
          @click="state.address ? (menu = !menu) : (state.connectOpen = true)"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M17 8V5a1 1 0 0 0-1-1H6a2 2 0 0 0 0 4h12a1 1 0 0 1 1 1v3m0 4v3a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V6" />
            <path d="M20 12v4h-4a2 2 0 0 1 0-4h4" />
          </svg>
          <span v-if="state.address" class="n-dot" />
        </button>
        <template v-if="state.address">
          <div v-if="menu" class="n-menu-shade" @click="menu = false" />
          <div v-if="menu" class="n-menu" role="menu" @click="menu = false">
            <div class="n-menu-addr">
              <span>{{ short(state.address, 6) }}</span><button class="copy" @click.stop="copyAddress">
                {{ copied ? 'Copied ✓' : 'Copy' }}
              </button>
            </div>
            <RouterLink to="/portfolio" active-class="on">Portfolio</RouterLink>
            <a :href="explorer(state.address)" target="_blank" rel="noopener noreferrer">View on Solscan ↗&#xFE0E;</a>
            <hr class="n-menu-sep" />
            <button class="danger" @click="disconnect">Disconnect</button>
          </div>
        </template>
      </div>
    </header>
    <main class="n-main">
      <div v-if="state.error" class="n-banner warn" role="status">
        Could not load market data — {{ state.error }}. Reconnecting automatically.
      </div>
      <div v-if="state.walletError" class="n-banner warn" role="status">
        Could not read your wallet balances — {{ state.walletError }}. Retrying shortly.
      </div>
      <slot />
    </main>
    <footer class="n-footer">
      <span>Nysa · the on-chain credit market for tokenized assets</span>
      <nav>
        <RouterLink to="/analytics">Analytics</RouterLink><RouterLink to="/liquidations">Liquidations</RouterLink>
      </nav>
    </footer>
    <NDialog v-if="drawer && narrow" class="drawer" aria-label="Menu" @close="drawer = false">
      <div class="side-head">
        <RouterLink to="/" class="n-brand" @click="drawer = false"
          ><img src="/app/logo.png" alt="" /><span>nysa</span></RouterLink
        >
        <button class="icon-btn" aria-label="Close menu" autofocus @click="drawer = false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </div>
      <SideNav @click="drawer = false" />
    </NDialog>
    <ConnectModal v-if="state.connectOpen" @close="state.connectOpen = false" />
    <WalletHandoff />
    <BlockedWallet />
  </div>
</template>

<style scoped>
.n-app {
  --side: 232px;
}
.n-app.strip {
  --side: 68px;
}
.side,
.drawer {
  display: flex;
  flex-direction: column;
  padding: 0 12px 20px;
}
.side {
  position: fixed;
  inset: 0 auto 0 0;
  width: var(--side);
  z-index: 40;
  border-right: 1px solid var(--n-line);
  background: var(--n-bg);
  overflow: hidden auto;
}
.side-head {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  height: 76px;
  margin-bottom: 12px;
  padding-left: 6px;
}
.strip .side .side-head {
  flex-direction: column;
  gap: 8px;
  height: auto;
  padding: 21px 0 0;
}
.icon-btn {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  color: var(--n-text-3);
  transition:
    background 0.15s,
    color 0.15s;
}
.icon-btn:hover {
  color: #fff;
  background: var(--n-bg-3);
}
.icon-btn:focus-visible,
.n-brand:focus-visible {
  outline: 2px solid var(--n-pink);
  outline-offset: 2px;
}
.icon-btn svg {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.menu-btn {
  display: none;
}
@media (min-width: 861px) {
  .n-app {
    padding-left: var(--side);
  }
  .n-nav > .n-brand {
    display: none;
  }
}
@media (max-width: 860px) {
  .menu-btn {
    display: grid;
    margin-left: -10px;
  }
  .icon-btn {
    width: 42px;
    height: 42px;
    color: #fff;
  }
  .icon-btn svg {
    width: 24px;
    height: 24px;
  }
}
.drawer {
  width: min(300px, 82vw);
  height: 100dvh;
  max-height: none;
  margin: 0 auto 0 0;
  padding-bottom: calc(20px + env(safe-area-inset-bottom));
  border-width: 0 1px 0 0;
  border-radius: 0 16px 16px 0;
  animation: n-drawer 0.2s ease-out;
}
@keyframes n-drawer {
  from {
    transform: translateX(-100%);
  }
}
@media (prefers-reduced-motion: reduce) {
  .drawer {
    animation: none;
  }
  .icon-btn {
    transition: none;
  }
}
</style>
