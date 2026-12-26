<script>
// "hint" doesn't close an open menu; where it is unknown (Safari) it would never close by itself, so "auto" there.
const probe = document.createElement('div')
probe.setAttribute('popover', 'hint')
const TYPE = probe.popover === 'hint' ? 'hint' : 'auto'
</script>

<script setup>
// The "?" beside a label: hover, keyboard focus or tap opens a native popover; Esc or an outside tap closes it.
import { onBeforeUnmount, ref, useId } from 'vue'

defineProps({ label: String })
const id = useId()
const btn = ref(null)
const tip = ref(null)
const open = ref(false)
let leaving

function place() {
  const b = btn.value.getBoundingClientRect()
  const t = tip.value.getBoundingClientRect()
  const left = Math.min(Math.max(12, b.left + b.width / 2 - t.width / 2), innerWidth - t.width - 12)
  const above = b.top - t.height - 8
  tip.value.style.left = `${left}px`
  tip.value.style.top = `${above > 80 ? above : b.bottom + 8}px`
}
const isOpen = () => tip.value?.matches(':popover-open')
function show() {
  clearTimeout(leaving)
  if (!isOpen()) tip.value.showPopover()
}
const hide = () => isOpen() && tip.value.hidePopover()
// Time to move the pointer onto the text, which must stay open under it (WCAG 1.4.13).
const leave = () => (leaving = setTimeout(hide, 150))
const onToggle = (e) => {
  open.value = e.newState === 'open'
  if (!open.value) return removeEventListener('scroll', place)
  place()
  addEventListener('scroll', place, { passive: true })
}
onBeforeUnmount(() => {
  clearTimeout(leaving)
  removeEventListener('scroll', place)
})
// A finger also fires enter/leave: only a mouse opens on hover, a tap goes through the button's own popovertarget.
const mouse = (fn) => (e) => e.pointerType === 'mouse' && fn()
const onFocus = () => btn.value.matches(':focus-visible') && show()
</script>

<template>
  <button
    ref="btn"
    type="button"
    class="help"
    :aria-label="`About ${label}`"
    :aria-expanded="open"
    :popovertarget="id"
    popovertargetaction="show"
    @pointerenter="mouse(show)($event)"
    @pointerleave="mouse(leave)($event)"
    @focus="onFocus"
    @blur="hide"
  >
    ?
  </button>
  <span
    :id="id"
    ref="tip"
    class="help-tip"
    :popover="TYPE"
    role="tooltip"
    @toggle="onToggle"
    @pointerenter="mouse(show)($event)"
    @pointerleave="mouse(leave)($event)"
    ><slot
  /></span>
</template>

<style scoped>
.help {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: inline-grid;
  place-items: center;
  position: relative;
  border-radius: 50%;
  background: var(--n-bg-3);
  border: 1px solid var(--n-line-2);
  color: var(--n-text-3);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0;
}
.help::after {
  content: '';
  position: absolute;
  inset: -10px;
} /* a finger-sized target */
.help:hover,
.help[aria-expanded='true'] {
  color: #fff;
  border-color: #5a5a5a;
}
.help-tip {
  position: fixed;
  inset: auto;
  margin: 0;
  max-width: 260px;
  padding: 10px 12px;
  border: 1px solid var(--n-line-2);
  border-radius: 4px;
  background: var(--n-bg-2);
  color: var(--n-text-2);
  font-family: var(--display);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.6;
  letter-spacing: 0;
  text-transform: none;
}
</style>
