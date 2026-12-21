<script setup>
// How close a loan-to-value is to liquidation: a green-to-red track, the LTV as a white marker, the limit as a tick.
import { pct } from '../../shared/format.js'

defineProps({ ltv: { type: Number, required: true }, liqLtv: { type: Number, required: true } }) // both in %
</script>

<template>
  <div class="bar" aria-hidden="true">
    <span class="lim" :style="{ left: `${liqLtv}%` }"></span
    ><span class="mark" :style="{ left: `${Math.min(ltv, 100)}%` }"></span>
  </div>
  <div class="bar-l">
    <span>LTV {{ pct(ltv, 1) }}</span
    ><span>liquidation {{ pct(liqLtv, 0) }}</span>
  </div>
</template>

<style scoped>
.bar {
  position: relative;
  height: 6px;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--n-green) 0%, var(--n-green) 45%, var(--n-amber) 70%, var(--n-red) 100%);
  margin: 6px 0 0;
  opacity: 0.85;
}
.bar .mark {
  position: absolute;
  top: -5px;
  width: 3px;
  height: 16px;
  border-radius: 2px;
  background: #fff;
  transform: translateX(-50%);
  transition: left 0.2s;
}
.bar .lim {
  position: absolute;
  top: -3px;
  width: 1px;
  height: 12px;
  background: #fff8;
}
.bar-l {
  display: flex;
  justify-content: space-between;
  color: var(--n-text-4);
  font-size: 12px;
}
@media (prefers-reduced-motion: reduce) {
  .bar .mark {
    transition: none;
  }
}
</style>
