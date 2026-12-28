// Earn page headline numbers from public APIs: TVL as DefiLlama lists Nysa, depositors as Kamino counts vault holders.
import { VAULTS } from '../shared/config.ts'

const EVERY_MS = 10 * 60_000
let at = 0
let stats: { tvl: number; depositors: number } | null = null

async function getJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res.json()
}

async function load() {
  const [tvl, ...vaults] = await Promise.all([
    getJson('https://api.llama.fi/tvl/nysa'),
    ...VAULTS.map((v) => getJson(`https://api.kamino.finance/kvaults/${v.address}/metrics`)),
  ])
  if (!Number.isFinite(tvl)) throw new Error('DefiLlama returned no TVL')
  return { tvl, depositors: vaults.reduce((s, m) => s + (Number(m.numberOfHolders) || 0), 0) }
}

// Never waits on the APIs: the market refresh serves the last value and a stale one reloads in the background.
export function earnStats() {
  if (Date.now() - at > EVERY_MS) {
    at = Date.now()
    load()
      .then((s) => (stats = s))
      .catch((e) => console.error('[stats] refresh failed', e.message))
  }
  return stats
}
