<script setup>
// What a list of the visitor's own things says when it has no rows. "None" (the slot) is only claimed once a connected
// wallet has been read: before that it asks for the wallet, or says it is still reading.
import { state } from '../store.js'
defineProps({ what: String, unread: Boolean }) // unread: part of this list could not be read
</script>

<template>
  <div class="n-empty">
    <div v-if="!state.address" class="ask">
      Connect a wallet to see your {{ what }}.
      <button class="n-btn-sm" @click="state.connectOpen = true">Connect wallet</button>
    </div>
    <template v-else-if="state.walletError || (state.walletRead && unread)"
      >Your {{ what }} could not be read. Retrying shortly.</template
    >
    <template v-else-if="!state.walletRead">Reading your {{ what }}…</template>
    <slot v-else />
  </div>
</template>

<style scoped>
.ask {
  display: grid;
  justify-items: center;
  gap: 16px;
}
</style>
