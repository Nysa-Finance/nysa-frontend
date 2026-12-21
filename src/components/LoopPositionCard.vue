<script setup>
// One open loop: what it is worth, what it earns, how far it is from liquidation, and the button that closes it.
import { computed } from 'vue'
import { tok } from '../../shared/config.js'
import { amt, pct, usdFull, hfText, leverageText, healthLevel } from '../../shared/format.js'
import TokenIcon from './TokenIcon.vue'
import LtvBar from './LtvBar.vue'

const props = defineProps({
  position: { type: Object, required: true },
  view: { type: Object, required: true }, // loopPositionView (loop-positions.js) plus readiness (Loop.vue positionView)
  picked: Boolean, // just opened, or linked to from the portfolio
  acting: Boolean, // a transaction is running
})
defineEmits(['close'])
const coll = computed(() => tok(props.position.collateral.tokenId))
const debt = computed(() => tok(props.position.liability.tokenId))
const level = computed(() => healthLevel(props.view.hf))
</script>

<template>
  <section class="n-panel position" :class="{ picked }">
    <div class="head">
      <TokenIcon :token="coll" />
      <h2>{{ coll.name }} loop</h2>
      <span v-if="view.leverage" class="n-chip">{{ leverageText(view.leverage) }}</span>
    </div>
    <div class="n-stats pos-stats">
      <div class="n-stat">
        <div class="k">Net value</div>
        <div class="v n-num">{{ usdFull(view.net) }}</div>
        <div class="s">Collateral minus debt</div>
      </div>
      <div class="n-stat">
        <div class="k">Net APY</div>
        <div class="v n-num" :class="view.netApy < 0 ? 'neg' : 'up'">{{ pct(view.netApy) }}</div>
        <div v-if="view.monthlyUsd != null" class="s">
          ≈ {{ view.monthlyUsd < 0 ? '−' : '' }}{{ usdFull(Math.abs(view.monthlyUsd)) }} a month at today's rates
        </div>
      </div>
      <div class="n-stat">
        <div class="k">Liquidation price</div>
        <div class="v n-num">{{ view.liqPrice ? `$${view.liqPrice.toFixed(4)}` : '—' }}</div>
        <div class="s">{{ coll.name }} is ${{ view.collateralPrice.toFixed(4) }} now</div>
      </div>
    </div>
    <div v-if="view.liqPrice" class="health">
      <div class="n-kv">
        <span class="k">{{
          view.fall > 0
            ? `Liquidated if ${coll.name} falls ${pct(view.fall, 1)}`
            : 'Past the limit: it can be liquidated now'
        }}</span><span class="n-chip" :class="level[0]">{{ level[1] }}</span>
      </div>
      <LtvBar :ltv="view.ltv" :liq-ltv="view.liqLtv" />
    </div>
    <details class="n-more">
      <summary>Details</summary>
      <div class="n-kv">
        <span class="k">Collateral</span
        ><span class="v"
          >{{ amt(view.coll, 2) }} {{ coll.name }}<small>{{ usdFull(view.collUsd) }}</small></span
        >
      </div>
      <div class="n-kv">
        <span class="k">Debt</span
        ><span class="v"
          >{{ amt(Number(position.liability.amount), 2) }} {{ debt.name
          }}<small>{{ usdFull(view.debtUsd) }}</small></span
        >
      </div>
      <div class="n-kv">
        <span class="k">Borrow APY</span><span class="v">{{ pct(view.borrow) }}</span>
      </div>
      <div class="n-kv">
        <span class="k">Health factor</span
        ><span class="v">{{ position.healthFactor == null ? '—' : hfText(position.healthFactor) }}</span>
      </div>
    </details>
    <div class="close">
      <span v-if="!view.readiness?.executionEnabled" class="why">Closing isn't available yet.</span>
      <button class="n-btn-sm ghost" :disabled="acting || !view.readiness?.executionEnabled" @click="$emit('close')">
        {{ acting ? 'Preparing…' : 'Close loop' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
/* The button sits by the title; on phones it comes last, under the numbers. */
.position {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-areas: 'head close' 'stats stats' 'health health' 'more more';
  gap: 18px;
  align-items: center;
  margin-bottom: 18px;
}
.position.picked {
  border-color: var(--n-pink);
}
.head {
  grid-area: head;
  display: flex;
  align-items: center;
  gap: 12px;
}
.head h2 {
  font-size: 18px;
  font-weight: 600;
}
.pos-stats {
  grid-area: stats;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.pos-stats .n-stat {
  padding: 18px 20px;
}
.pos-stats .n-stat .v {
  font-size: 22px;
}
.n-stat .v.up {
  color: var(--n-green);
}
.health {
  grid-area: health;
}
.health :deep(.bar) {
  margin: 12px 0 8px;
}
.n-chip.bad {
  color: var(--n-red);
  border-color: #ff5d5d66;
}
.n-more {
  grid-area: more;
  margin: 0;
}
.n-kv .v {
  color: var(--n-text);
}
.n-kv .v small {
  margin-left: 6px;
  color: var(--n-text-4);
  font-size: 12px;
  font-weight: 400;
}
.close {
  grid-area: close;
  display: flex;
  align-items: center;
  gap: 16px;
}
.why {
  color: var(--n-text-3);
  font-size: 13px;
}
@media (max-width: 860px) {
  .position {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: 'head' 'stats' 'health' 'more' 'close';
    padding: 18px;
  }
  .pos-stats .n-stat {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    padding: 14px 16px;
  }
  .pos-stats .n-stat .k {
    margin: 0;
  }
  .pos-stats .n-stat .v {
    font-size: 18px;
  }
  .pos-stats .n-stat .s {
    flex-basis: 100%;
    margin-top: 2px;
    text-align: right;
  }
  .close {
    flex-direction: column;
    align-items: stretch;
  }
  .why {
    text-align: center;
  }
}
</style>
