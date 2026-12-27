<script setup>
// The app's sections by group: in the sidebar, where `strip` leaves only the icons, and in the phone drawer.
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { state } from '../store.js'
import { DOCS_URL, LOOP_ENABLED } from '../../shared/config.js'

defineProps({ strip: Boolean })

const GROUPS = [
  {
    label: 'Earn',
    links: [
      { to: '/earn', label: 'Vaults', icon: 'icon-vault.svg' },
      { to: '/loop', label: 'Loops', icon: 'icon-borrow.png' },
    ],
  },
  { label: 'Borrow', links: [{ to: '/borrow', label: 'Isolated Markets', icon: 'icon-loans.png' }] },
  {
    label: 'Tools',
    links: [
      { to: '/swap', label: 'Buy Collateral', icon: 'icon-swap.png' },
      { to: '/portfolio', label: 'Portfolio', icon: 'icon-portfolio.png' },
    ],
  },
  { label: 'Security', links: [{ to: '/sentry', label: 'Sentry', icon: 'icon-sentry.png' }] },
]
const shown = (link) =>
  (link.to !== '/swap' || state.swapVisible) && (link.to !== '/loop' || LOOP_ENABLED || state.loopVisible)
const groups = computed(() => GROUPS.map((group) => ({ ...group, links: group.links.filter(shown) })))
const route = useRoute()
const active = (link) => route.path === link.to || route.path.startsWith(`${link.to}/`) // a vault or market page keeps its section lit
</script>

<template>
  <nav class="side-nav" :class="{ strip }" aria-label="Primary">
    <div v-for="group in groups" :key="group.label" class="group">
      <div class="group-label">{{ group.label }}</div>
      <RouterLink
        v-for="link in group.links"
        :key="link.to"
        :to="link.to"
        class="link"
        :class="{ on: active(link) }"
        :title="strip ? link.label : undefined"
        ><img :src="`/app/${link.icon}`" alt="" /><span class="label">{{ link.label }}</span></RouterLink
      >
    </div>
    <a class="link docs" :href="DOCS_URL" target="_blank" rel="noopener noreferrer" :title="strip ? 'Docs' : undefined">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 7v14M3 18V4h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5v14h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
      </svg>
      <span class="label">Docs ↗&#xFE0E;</span>
    </a>
  </nav>
</template>

<style scoped>
.side-nav {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.group {
  margin-bottom: 20px;
}
.group-label {
  padding: 0 12px 6px;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.6px;
  color: var(--n-text-3);
}
.link {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 4px;
  font-size: 14px;
  font-weight: 500;
  color: var(--n-text-2);
  white-space: nowrap;
  transition:
    background 0.15s,
    color 0.15s;
}
.link:hover,
.link.on {
  color: #fff;
  background: var(--n-bg-3);
}
.link:focus-visible {
  outline: 2px solid var(--n-pink);
  outline-offset: 2px;
}
.link img,
.link svg {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}
.link img {
  opacity: 0.85;
}
.link svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.docs {
  margin-top: auto;
  color: var(--n-text-3);
}
/* Icons only: names stay for screen readers and as tooltips, a line tells the groups apart. */
.side-nav.strip .link {
  justify-content: center;
  padding-inline: 0;
}
.side-nav.strip .label {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.side-nav.strip .group-label {
  display: none;
}
.side-nav.strip .group {
  margin-bottom: 8px;
}
.side-nav.strip .group + .group {
  padding-top: 8px;
  border-top: 1px solid var(--n-line);
}
@media (max-width: 860px) {
  .link {
    padding-block: 13px;
    font-size: 15px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .link {
    transition: none;
  }
}
</style>
