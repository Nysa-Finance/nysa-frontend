<script setup>
// Every window in the app is a native modal <dialog>: the browser moves focus in, keeps Tab inside, makes the page
// behind inert and closes it on Esc or the phone's back gesture. The parent shows it with v-if and hides it on `close`.
import { ref, onMounted, onBeforeUnmount } from 'vue'
const props = defineProps({ closable: { type: Boolean, default: true } })
const emit = defineEmits(['close'])
const el = ref(null)
let leaving = false
onMounted(() => el.value.showModal?.()) // absent where tests mount it without a DOM
// Closing it before Vue removes it hands focus back to the button that opened it.
onBeforeUnmount(() => {
  leaving = true
  el.value.close?.()
})
// Esc on a window that must stay (a running transaction, the Terms) does nothing.
const onCancel = (e) => !props.closable && e.preventDefault()
// Browsers may still close it on a repeated Esc: reopen what must stay.
function onClose() {
  if (leaving) return
  if (props.closable) emit('close')
  else el.value.showModal()
}
// A click on the backdrop: the dialog element covers it, so test the pointer, not the target. Press and release both
// outside, so a text selection dragged past the edge doesn't close it.
const outside = (e) => {
  if (e.target !== el.value) return false
  const r = el.value.getBoundingClientRect()
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
}
let pressedOutside = false
const onDown = (e) => (pressedOutside = outside(e))
const onUp = (e) => props.closable && pressedOutside && outside(e) && emit('close')
</script>

<template>
  <dialog ref="el" class="n-dialog" @cancel="onCancel" @close="onClose" @pointerdown="onDown" @pointerup="onUp">
    <slot />
  </dialog>
</template>
