<script setup>
// One security check. Grey is a hollow ring and red carries a word, so the state never rests on colour alone.
import { computed } from 'vue'
const props = defineProps({ status: String, word: Boolean })
const WORD = { ok: 'Healthy', alert: 'Alert', off: 'Unavailable' }
const label = computed(() => WORD[props.status])
</script>

<template>
  <span class="sd" :class="status"
    ><i /><span v-if="word || status === 'alert'" class="w"
      ><slot>{{ label }}</slot></span
    ><span v-else class="sr">{{ label }}</span></span
  >
</template>

<style scoped>
.sd {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 400;
  color: var(--n-text-3);
}
i {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ok i {
  background: var(--n-green);
}
.alert i {
  background: var(--n-red);
  box-shadow: 0 0 0 4px #ff5d5d29;
}
.alert .w {
  color: var(--n-red);
  font-weight: 500;
}
.off i {
  border: 2px solid #5a5a5a;
}
@media (forced-colors: active) {
  i {
    forced-color-adjust: none; /* the colour is the information */
  }
}
</style>
