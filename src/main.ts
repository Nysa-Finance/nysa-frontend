// @ts-nocheck
import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import { startAnalytics } from './analytics.ts'
import { reportCrashes } from './report.ts'
import { applySeo } from './seo.ts'
import { reporter } from './store.ts'
import App from './App.vue'
import { LOOPS, VAULTS } from '../shared/config.ts'
// Fonts from our own origin (no Google Fonts request): only the weights the UI uses, latin subset.
import '@fontsource/poppins/latin-300.css'
import '@fontsource/poppins/latin-400.css'
import '@fontsource/poppins/latin-500.css'
import '@fontsource/poppins/latin-600.css'
import '@fontsource/poppins/latin-700.css'
import '@fontsource/instrument-serif/latin-400-italic.css'
import '@fontsource/jetbrains-mono/latin-400.css'
import '@fontsource/jetbrains-mono/latin-500.css'
import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'
import './style.css'

const router = createRouter({
  history: createWebHistory(),
  // New page → top; same page with a different query (a panel tab) → keep position.
  scrollBehavior: (to, from) => (to.path === from.path ? false : { top: 0 }),
  routes: [
    { path: '/', redirect: { name: 'earn' } },
    { path: '/earn', name: 'earn', component: () => import('./pages/Earn.vue') },
    { path: '/earn/:id', name: 'vault', component: () => import('./pages/VaultDetail.vue') },
    { path: '/borrow', name: 'borrow', component: () => import('./pages/Borrow.vue') },
    { path: '/borrow/:id', name: 'market-detail', component: () => import('./pages/MarketDetail.vue') },
    { path: '/portfolio', name: 'portfolio', component: () => import('./pages/Portfolio.vue') },
    { path: '/swap', name: 'swap', component: () => import('./pages/Swap.vue') },
    {
      path: `/loop/:asset(${LOOPS.map((l) => l.id).join('|')})?`,
      name: 'loop',
      component: () => import('./pages/Loop.vue'),
    }, // a 404 page unless the wallet is in LOOP_WALLETS
    // Old links: Lend is now Earn (the vault); a market page is now its borrow page.
    { path: '/lend', redirect: { name: 'earn' } },
    {
      path: '/market/:id',
      redirect: (to) =>
        to.query.mode === 'lend' && VAULTS[0]
          ? { name: 'vault', params: { id: VAULTS[0].id } }
          : { name: 'market-detail', params: to.params, query: to.query },
    },
    // Hidden for now, open by direct link only. To publish: drop noindex, add it to SideNav and to the sitemap in server/main.ts.
    { path: '/sentry', name: 'sentry', component: () => import('./pages/Sentry.vue'), meta: { noindex: true } },
    { path: '/analytics', name: 'analytics', component: () => import('./pages/Analytics.vue') },
    { path: '/liquidations', name: 'liquidations', component: () => import('./pages/Liquidations.vue') },
    { path: '/dashboard', redirect: { name: 'earn' } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('./pages/NotFound.vue') },
  ],
})

router.afterEach(applySeo)

// Phones with a comma-decimal locale show "," on the decimal keypad: turned into "." before v-model reads it.
document.addEventListener(
  'input',
  ({ target: el }) => {
    if (el.inputMode !== 'decimal' || !el.value.includes(',')) return
    const caret = el.selectionStart
    el.value = el.value.replaceAll(',', '.')
    el.setSelectionRange(caret, caret)
  },
  true,
)

const app = createApp(App).use(router)
reportCrashes(app, reporter)
app.mount('#app')
startAnalytics()
