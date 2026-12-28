// @ts-nocheck
import { ref } from 'vue'

function matches(media) {
  const query = globalThis.matchMedia?.(media)
  const match = ref(!!query?.matches)
  query?.addEventListener('change', (e) => {
    match.value = e.matches
  })
  return match
}
// the same breakpoints as the 860px and 1180px blocks in the CSS
export const narrow = matches('(max-width: 860px)')
export const medium = matches('(max-width: 1180px)')
