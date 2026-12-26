<script setup>
// native <details>: keyboard and screen readers work out of the box
// `name`: sections sharing one close each other (one open at a time)
defineProps({ title: String, open: Boolean, name: String })
</script>

<template>
  <details class="n-acc" :open="open" :name="name">
    <summary>
      <span class="n-acc-t">{{ title }}</span>
      <span class="n-acc-meta"><slot name="meta" /></span>
      <svg class="n-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M6 9l6 6 6-6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </summary>
    <div class="n-acc-body"><slot /></div>
  </details>
</template>
