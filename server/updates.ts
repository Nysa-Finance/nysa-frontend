// The position list replaces getProgramAccounts, which rate-limited RPC plans refuse (Alchemy free).
import { createRequire } from 'node:module'
import { address, getBase58Decoder, getBase58Encoder, type Signature } from '@solana/kit'
import { rpc, type SolanaRpc } from './rpc.ts'
import { LIVE, VAULTS, TOKENS, type Market, type Token, type Vault } from '../shared/config.ts'
import { getVault } from './market.ts'
import { compact, usd, dur, short } from '../shared/format.ts'
import { read, write, INDEX } from './storage.ts'
import { recordIndexedObligation } from './positions.ts'
import { TokenInstruction } from '@solana-program/token'
import { TOKEN_PROGRAMS } from './account.ts'

const require = createRequire(import.meta.url)
const KLEND = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD'
const KVAULT = 'KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd'

// Everything read so far from the markets' and vaults' transactions, as saved on disk.
type Update = {
  id: string
  sig: string
  ts: number
  source: string // the market's or vault's address
  target: string
  action: string | null
  value: string | null
}
type Liquidation = { id: string; sig: string; ts: number; market: string } & ReturnType<typeof liquidation>
export type MarketIndex = {
  lastSig: Record<string, string>
  updates: Update[]
  liquidations: Liquidation[]
  obligations: Record<string, string[]>
  owners: Record<string, string>
  vaultUsers: Record<string, string[]>
}
type Source = { address: string; vault?: { name: string; token: Token | null | undefined } }

type Instruction = {
  programIdIndex: number
  accounts: readonly number[]
  data: string
  stackHeight?: number | null
}
type Transfer = { source: string; dest: string; amount: bigint }
type Base58Encoder = ReturnType<typeof getBase58Encoder>
type Definition = { name: string; layout: any } // layout: the SDK's own decoder, untyped

const ADMIN: Record<string, string | null> = {
  initLendingMarket: 'Market created',
  updateLendingMarket: null,
  updateLendingMarketOwner: 'Market ownership transferred',
  initReserve: 'Reserve created',
  seedDepositOnInitReserve: 'Initial deposit seeded',
  updateReserveConfig: null,
  cloneReserveConfig: 'Reserve config cloned',
  initFarmsForReserve: 'Rewards farm initialized',
  withdrawProtocolFee: 'Protocol fees withdrawn',
  socializeLoss: 'Bad debt socialized',
  socializeLossV2: 'Bad debt socialized',
}
const kl = (name: string) => require(`@kamino-finance/klend-sdk/dist/@codegen/klend/instructions/${name}.js`)
// initObligation: indexed (the position list), not listed.
const IX_NAMES = [
  ...Object.keys(ADMIN),
  'initObligation',
  'liquidateObligationAndRedeemReserveCollateral',
  'liquidateObligationAndRedeemReserveCollateralV2',
]
const IXS: Record<string, Definition> = Object.fromEntries(
  IX_NAMES.map((name) => [Buffer.from(kl(name).DISCRIMINATOR).toString('hex'), { name, layout: kl(name).layout }]),
)
const MARKET_MODES: Record<string, string> = Object.fromEntries(
  Object.values<any>(require('@kamino-finance/klend-sdk/dist/@codegen/klend/types/UpdateLendingMarketMode.js'))
    .filter((c) => typeof c === 'function' && 'discriminator' in c)
    .map((c) => [c.discriminator, c.kind]),
)

const MAX64 = 0xffffffffffffffffn
const u64 = (v: Buffer, o = 0) => v.readBigUInt64LE(o)
const pctOf = (x: number | bigint) => `${+Number(x).toFixed(2)}%`
const bps = (n: number | bigint) => pctOf(Number(n) / 100)
const text = (v: Buffer) => v.toString('utf8').replace(/\0+$/, '')
const addr = (v: Buffer) => short(getBase58Decoder().decode(v.subarray(0, 32)), 4, 4)
const secs = (n: bigint) => dur(Number(n))
const chain = (v: Buffer) =>
  [0, 2, 4, 6]
    .map((i) => v.readUInt16LE(i))
    .filter((x) => x !== 0xffff)
    .join(' → ') || 'none'
const amount = (n: bigint, t?: Token | null) => {
  if (n === MAX64) return 'unlimited'
  if (!t) return String(n)
  const v = Number(n) / 10 ** t.decimals
  return v > 0 && v < 1 ? `${+v.toPrecision(3)} ${t.name}` : compact(v, t.name) // small minimums stay visible (0.001 USDC)
}
// an interval of 0 turns the cap off (klend)
const withdrawalCap = (v: Buffer, t?: Token | null) =>
  u64(v, 8) ? `${amount(u64(v), t)} per ${secs(u64(v, 8))}` : 'off'
function curve(v: Buffer) {
  const pts: string[] = []
  for (let i = 0; i + 8 <= v.length; i += 8) {
    const p = `${pctOf(v.readUInt32LE(i) / 100)}: ${pctOf(v.readUInt32LE(i + 4) / 100)}`
    if (pts.at(-1) !== p) pts.push(p)
  }
  return pts.join(', ')
}

// Each setting's label, and how its raw bytes read.
type Setting = [label: string, format?: (v: Buffer, token?: Token | null) => string]

const RESERVE: Record<string, Setting> = {
  UpdateLoanToValuePct: ['Max LTV', (v) => pctOf(v[0])],
  UpdateLiquidationThresholdPct: ['Liquidation LTV', (v) => pctOf(v[0])],
  UpdateMaxLiquidationBonusBps: ['Max liquidation bonus', (v) => bps(v.readUInt16LE(0))],
  UpdateMinLiquidationBonusBps: ['Min liquidation bonus', (v) => bps(v.readUInt16LE(0))],
  UpdateBadDebtLiquidationBonusBps: ['Bad-debt liquidation bonus', (v) => bps(v.readUInt16LE(0))],
  UpdateProtocolLiquidationFee: ['Protocol liquidation fee', (v) => pctOf(v[0])],
  UpdateProtocolTakeRate: ['Protocol take rate', (v) => pctOf(v[0])],
  UpdateFeesOriginationFee: ['Borrow origination fee', (v) => pctOf((Number(u64(v)) / 2 ** 60) * 100)],
  UpdateFeesFlashLoanFee: ['Flash loan fee', (v) => pctOf((Number(u64(v)) / 2 ** 60) * 100)],
  UpdateDepositLimit: ['Supply cap', (v, t) => amount(u64(v), t)],
  UpdateBorrowLimit: ['Borrow cap', (v, t) => amount(u64(v), t)],
  UpdateBorrowLimitOutsideElevationGroup: ['Borrow cap outside elevation groups', (v, t) => amount(u64(v), t)],
  UpdateDepositWithdrawalCap: ['Deposit withdrawal cap', withdrawalCap],
  UpdateDebtWithdrawalCap: ['Debt withdrawal cap', withdrawalCap],
  UpdateBorrowRateCurve: ['Interest rate curve', curve],
  UpdateBorrowFactor: ['Borrow factor', (v) => pctOf(u64(v))],
  UpdateReserveStatus: ['Reserve status', (v) => ['Active', 'Obsolete', 'Hidden'][v[0]] ?? String(v[0])],
  UpdateScopePriceFeed: ['Oracle · Scope price feed', addr],
  UpdatePythPrice: ['Oracle · Pyth feed', addr],
  UpdateSwitchboardFeed: ['Oracle · Switchboard feed', addr],
  UpdateSwitchboardTwapFeed: ['Oracle · Switchboard TWAP feed', addr],
  UpdateTokenInfoScopeChain: ['Oracle · Scope price chain', chain],
  UpdateTokenInfoScopeTwap: ['Oracle · Scope TWAP chain', chain],
  UpdateTokenInfoPriceMaxAge: ['Oracle · max price age', (v) => secs(u64(v))],
  UpdateTokenInfoTwapMaxAge: ['Oracle · max TWAP age', (v) => secs(u64(v))],
  UpdateTokenInfoTwapDivergence: ['Oracle · max TWAP divergence', (v) => bps(u64(v))],
  UpdateTokenInfoLowerHeuristic: ['Oracle · price sanity lower bound', (v) => String(u64(v))],
  UpdateTokenInfoUpperHeuristic: ['Oracle · price sanity upper bound', (v) => String(u64(v))],
  UpdateTokenInfoExpHeuristic: ['Oracle · price sanity exponent', (v) => String(u64(v))],
  UpdateTokenInfoName: ['Token name', text],
  UpdateDeleveragingThresholdDecreaseBpsPerDay: ['Deleveraging threshold decrease', (v) => `${bps(u64(v))}/day`],
  UpdateDeleveragingBonusIncreaseBpsPerDay: ['Deleveraging bonus increase', (v) => `${bps(u64(v))}/day`],
}
const MARKET: Record<string, Setting> = {
  UpdateName: ['Market name', (v) => text(v)],
  UpdateOwner: ['Market owner', addr],
  UpdateEmergencyCouncil: ['Emergency council', addr],
  UpdateProposerAuthority: ['Proposer authority', addr],
  UpdatePermissioningAuthority: ['Permissioning authority', addr],
  UpdateLiquidationCloseFactor: ['Liquidation close factor', (v) => pctOf(v[0])],
  UpdateInsolvencyRiskLtv: ['Insolvency risk LTV', (v) => pctOf(v[0])],
  UpdatePriceRefreshTriggerToMaxAgePct: ['Price refresh trigger', (v) => `${pctOf(v[0])} of max age`],
  UpdateLiquidationMaxValue: ['Max liquidatable debt at once', (v) => usd(Number(u64(v)))],
  UpdateGlobalAllowedBorrow: ['Global borrow limit', (v) => usd(Number(u64(v)))],
  UpdateMinFullLiquidationThreshold: ['Min full-liquidation value', (v) => usd(Number(u64(v)))],
  UpdateMinValueLtvSkipPriorityLiqCheck: ['Min value to skip LTV priority check', (v) => usd(Number(u64(v)))],
  UpdateMinValueBfSkipPriorityLiqCheck: ['Min value to skip borrow-factor priority check', (v) => usd(Number(u64(v)))],
  UpdateReferralFeeBps: ['Referral fee', (v) => bps(v.readUInt16LE(0))],
  UpdateIndividualAutodeleverageMarginCallPeriodSecs: ['Auto-deleverage margin call period', (v) => secs(u64(v))],
}
const humanize = (kind: string) =>
  kind
    .replace(/^Update/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/ ([A-Z])(?=[a-z])/g, (_, c) => ' ' + c.toLowerCase())
const isFlag = (kind: string) =>
  /Enabled$|Disabled$|EmergencyMode$|ImmutableFlag$|DisableNonceBlock$|PermissionedOps$/.test(kind)

// `args` is what the SDK's layout decoded, or {} when it couldn't.
export function describe(
  name: string,
  args: any,
  token?: Token | null,
): { action: string | null; value: string | null } {
  if (name === 'updateReserveConfig') {
    const kind = Object.keys(args.mode)[0]
    const [label, fmt]: Setting = RESERVE[kind] ?? [humanize(kind)]
    return { action: label, value: fmt ? safe(() => fmt(Buffer.from(args.value), token)) : null }
  }
  if (name === 'updateLendingMarket') {
    const kind = MARKET_MODES[Number(args.mode)] ?? `Mode ${args.mode}`
    const v = Buffer.from(args.value)
    if (isFlag(kind)) return { action: humanize(kind), value: v[0] ? 'on' : 'off' }
    const [label, fmt]: Setting = MARKET[kind] ?? [humanize(kind), (b) => String(u64(b))]
    return { action: label, value: safe(() => fmt!(v)) }
  }
  if (name === 'initFarmsForReserve')
    return { action: ADMIN[name], value: ['collateral', 'debt'][Number(args.mode)] ?? null }
  return { action: ADMIN[name], value: null }
}
function safe(fn: () => string) {
  try {
    return fn()
  } catch {
    return null
  }
}

const RESERVES = new Map(LIVE.flatMap((m) => Object.entries(m.reserves).map(([id, reserve]) => [reserve, TOKENS[id]])))

function transfers(ixs: readonly Instruction[], keys: string[], b58: Base58Encoder) {
  const out: Transfer[] = []
  for (const ix of ixs) {
    if (!(TOKEN_PROGRAMS as ReadonlySet<string>).has(keys[ix.programIdIndex])) continue
    const data = Buffer.from(b58.encode(ix.data))
    const accounts = ix.accounts.map((i) => keys[i])
    // Transfer: source, destination, …  TransferChecked: source, mint, destination, …  Both carry the amount at byte 1.
    if (data[0] === TokenInstruction.Transfer && data.length >= 9)
      out.push({ source: accounts[0], dest: accounts[1], amount: data.readBigUInt64LE(1) })
    if (data[0] === TokenInstruction.TransferChecked && data.length >= 10)
      out.push({ source: accounts[0], dest: accounts[2], amount: data.readBigUInt64LE(1) })
  }
  return out
}

// Debt repaid into the repay reserve's liquidity vault; collateral paid out of the withdraw reserve's (fees included).
// accounts: liquidator, obligation, lendingMarket, authority, repayReserve, repayMint, repaySupply, withdrawReserve,
// withdrawMint, collateralMint, collateralSupply, withdrawLiquiditySupply, …
export function liquidation(accounts: string[], moves: Transfer[], owners: Record<string, string> = {}) {
  const repay = RESERVES.get(accounts[4])
  const withdraw = RESERVES.get(accounts[7])
  const sum = (pick: (m: Transfer) => boolean) => moves.filter(pick).reduce((s, m) => s + m.amount, 0n)
  const units = (n: bigint, t?: Token) => (t ? Number(n) / 10 ** t.decimals : null)
  return {
    obligation: accounts[1],
    owner: owners[accounts[1]] ?? null,
    liquidator: accounts[0],
    repaid: units(
      sum((m) => m.dest === accounts[6]),
      repay,
    ),
    repaidToken: repay?.name ?? short(accounts[5], 4, 4),
    seized: units(
      sum((m) => m.source === accounts[11]),
      withdraw,
    ),
    seizedToken: withdraw?.name ?? short(accounts[8], 4, 4),
  }
}

const kv = (name: string) => require(`@kamino-finance/klend-sdk/dist/@codegen/kvault/instructions/${name}.js`)
const VAULT_ADMIN: Record<string, string | null> = {
  initVault: 'Vault created',
  updateVaultConfig: null,
  updateReserveAllocation: 'Allocation',
  updateReserveAllocationV2: 'Allocation',
  removeAllocation: 'Allocation removed',
  updateAdmin: 'Vault admin transferred',
  addUpdateWhitelistedReserve: 'Reserve whitelist updated',
  withdrawPendingFees: 'Fees withdrawn',
  giveUpPendingFees: 'Pending fees waived',
  updateSharesMetadata: 'Shares name/symbol updated',
}
const VAULT_DEPOSITS = ['deposit', 'depositWithMinSharesOut', 'buy', 'buyWithMinSharesOut'] // accounts[0] = user
const VIXS: Record<string, Definition> = Object.fromEntries(
  [...Object.keys(VAULT_ADMIN), ...VAULT_DEPOSITS].map((name) => [
    Buffer.from(kv(name).DISCRIMINATOR).toString('hex'),
    { name, layout: kv(name).layout },
  ]),
)
const bool = (v: Buffer) => (v[0] ? 'on' : 'off')
const VAULT_FIELDS: Record<string, Setting> = {
  PerformanceFeeBps: ['Performance fee', (v) => bps(u64(v))],
  ManagementFeeBps: ['Management fee', (v) => bps(u64(v))],
  DepositCap: ['Deposit cap', (v, t) => (u64(v) ? amount(u64(v), t) : 'unlimited')], // 0 = uncapped
  MinDepositAmount: ['Min deposit', (v, t) => amount(u64(v), t)],
  MinWithdrawAmount: ['Min withdrawal', (v, t) => amount(u64(v), t)],
  MinInvestAmount: ['Min invest amount', (v, t) => amount(u64(v), t)],
  MinInvestDelaySlots: ['Min invest delay', (v) => `${u64(v)} slots`],
  CrankFundFeePerReserve: ['Crank fee per reserve', (v) => `${u64(v)} lamport${u64(v) === 1n ? '' : 's'}`],
  UnallocatedWeight: ['Unallocated weight', (v) => String(u64(v))],
  UnallocatedTokensCap: ['Unallocated cap', (v, t) => amount(u64(v), t)],
  WithdrawalPenaltyBps: ['Withdrawal penalty', (v) => bps(u64(v))],
  WithdrawalPenaltyLamports: ['Withdrawal penalty (fixed)', (v, t) => amount(u64(v), t)],
  PendingVaultAdmin: ['Vault admin transfer proposed', addr],
  AllocationAdmin: ['Allocation admin', addr],
  Farm: ['Rewards farm', addr],
  FirstLossCapitalFarm: ['First-loss capital farm', addr],
  LookupTable: ['Lookup table', addr],
  Name: ['Vault name', text],
  AllowAllocationsInWhitelistedReservesOnly: ['Allocations only in whitelisted reserves', bool],
  AllowInvestInWhitelistedReservesOnly: ['Invest only in whitelisted reserves', bool],
}

export function describeVault(
  name: string,
  args: any,
  vaultToken?: Token | null,
  reserveToken?: Token | null,
): { action: string | null; value: string | null } {
  if (name === 'updateVaultConfig') {
    const kind = Object.keys(args.entry ?? {})[0] ?? 'config'
    const [label, fmt]: Setting = VAULT_FIELDS[kind] ?? [humanize(kind)]
    return { action: label, value: fmt ? safe(() => fmt(Buffer.from(args.data), vaultToken)) : null }
  }
  if (name.startsWith('updateReserveAllocation')) {
    return {
      action: 'Allocation',
      value: `weight ${args.weight}${args.cap != null ? `, cap ${amount(BigInt(String(args.cap)), reserveToken)}` : ''}`,
    }
  }
  return { action: VAULT_ADMIN[name], value: null }
}

async function indexNew(src: Source, state: MarketIndex, client: SolanaRpc = rpc!) {
  const marketAddr = src.address
  const b58 = getBase58Encoder()
  const sigs: { signature: Signature; err: unknown }[] = []
  for (let before: Signature | undefined; ;) {
    const page = await client
      .getSignaturesForAddress(address(marketAddr), {
        limit: 1000,
        before,
        until: (state.lastSig[marketAddr] as Signature) ?? undefined,
      })
      .send()
    sigs.push(...page)
    if (page.length < 1000) break
    before = page.at(-1)!.signature
  }
  if (!sigs.length) return false
  const seen = new Set([...state.updates, ...state.liquidations].map((u) => u.id))
  const ok = sigs.filter((s) => !s.err).reverse()
  for (let i = 0; i < ok.length; i += 4) {
    // Version 1 is Solana's newer transaction format; asking for 0 would fail on those. (The installed kit only types 0.)
    const txs = await Promise.all(
      ok
        .slice(i, i + 4)
        .map((s) =>
          client.getTransaction(s.signature, { encoding: 'json', maxSupportedTransactionVersion: 1 as 0 }).send(),
        ),
    )
    txs.forEach((t, j) => {
      if (!t) return
      const sig = ok[i + j].signature
      const keys = [
        ...t.transaction.message.accountKeys,
        ...(t.meta?.loadedAddresses?.writable ?? []),
        ...(t.meta?.loadedAddresses?.readonly ?? []),
      ].map(String)
      // Inner instructions too (CPI, e.g. through a multisig), each with the calls it made.
      // ponytail: a liquidation called through another program shares that group, so a flash loan from the same
      // reserve in the same group would count toward "repaid"; split by stackHeight further if a bot ever does that.
      const all: { ix: Instruction; calls: readonly Instruction[] }[] = []
      t.transaction.message.instructions.forEach((ix, i) => {
        const inner: readonly Instruction[] = t.meta?.innerInstructions?.find((g) => g.index === i)?.instructions ?? []
        all.push({ ix, calls: inner })
        inner.forEach((x, j) => {
          const end = inner.findIndex((y, k) => k > j && (y.stackHeight ?? 2) <= (x.stackHeight ?? 2))
          all.push({ ix: x, calls: inner.slice(j + 1, end === -1 ? undefined : end) })
        })
      })
      all.forEach(({ ix, calls }, k) => {
        if (src.vault) return indexVaultIx(src, state, seen, sig, t, k, ix, keys, b58)
        if (keys[ix.programIdIndex] !== KLEND) return
        const data = Buffer.from(b58.encode(ix.data))
        const def = IXS[data.subarray(0, 8).toString('hex')]
        const accounts = ix.accounts.map((a) => keys[a])
        if (!def || !accounts.includes(marketAddr)) return
        if (def.name === 'initObligation') {
          // accounts: owner, feePayer, obligation, lendingMarket, …
          recordIndexedObligation(
            { obligations: state.obligations, owners: state.owners },
            marketAddr,
            accounts[2],
            accounts[0],
          )
          return
        }
        const id = `${sig}:${k}`
        if (seen.has(id)) return
        seen.add(id)
        if (def.name.startsWith('liquidate')) {
          state.liquidations.push({
            id,
            sig,
            ts: Number(t.blockTime),
            market: marketAddr,
            ...liquidation(accounts, transfers(calls, keys, b58), state.owners),
          })
          return
        }
        const reserve = accounts.find((a) => RESERVES.has(a))
        const token = (reserve && RESERVES.get(reserve)) as Token | undefined
        let args = {}
        try {
          args = def.layout.decode(data.subarray(8))
        } catch {
          /* keep generic description */
        }
        state.updates.push({
          id,
          sig,
          ts: Number(t.blockTime),
          source: marketAddr,
          target: token ? `${token.name} reserve` : 'Market',
          ...describe(def.name, args, token),
        })
      })
    })
  }
  state.lastSig[marketAddr] = sigs[0].signature
  return true
}

function indexVaultIx(
  src: Source,
  state: MarketIndex,
  seen: Set<string>,
  sig: string,
  t: { blockTime: bigint | null },
  k: number,
  ix: Instruction,
  keys: string[],
  b58: Base58Encoder,
) {
  if (keys[ix.programIdIndex] !== KVAULT) return
  const data = Buffer.from(b58.encode(ix.data))
  const def = VIXS[data.subarray(0, 8).toString('hex')]
  const accounts = ix.accounts.map((a) => keys[a])
  if (!def || !accounts.includes(src.address)) return
  if (VAULT_DEPOSITS.includes(def.name)) {
    const users = (state.vaultUsers[src.address] ??= [])
    if (!users.includes(accounts[0])) users.push(accounts[0])
    return
  }
  const id = `${sig}:${k}`
  if (seen.has(id)) return
  seen.add(id)
  // Only allocation-type changes are about a reserve; config changes may list reserves too but apply to the vault.
  const reserve = def.name === 'updateVaultConfig' ? null : accounts.find((a) => RESERVES.has(a))
  let args = {}
  try {
    args = def.layout.decode(data.subarray(8))
  } catch {
    /* keep generic description */
  }
  state.updates.push({
    id,
    sig,
    ts: Number(t.blockTime),
    source: src.address,
    target: reserve ? `${src.vault!.name} → ${RESERVES.get(reserve)!.name} reserve` : `${src.vault!.name} vault`,
    ...describeVault(def.name, args, src.vault!.token, (reserve && RESERVES.get(reserve)) as Token | undefined),
  })
}

function vaultToken(v: Vault) {
  try {
    return Object.values(TOKENS).find((t) => t.mint === String(getVault(v.id).state.tokenMint))
  } catch {
    return null
  }
}

// Also how the snapshot finds every position and vault depositor without getProgramAccounts.
export async function refreshIndex(
  client: SolanaRpc = rpc!,
  {
    markets = LIVE as Market[],
    vaults = VAULTS,
    readIndex = () => read(INDEX),
    writeIndex = (serialized: string) => write(INDEX, serialized),
    resolveVaultToken = vaultToken,
  } = {},
) {
  const state: MarketIndex = {
    lastSig: {},
    updates: [],
    liquidations: [],
    obligations: {},
    owners: {},
    vaultUsers: {},
    ...JSON.parse((await readIndex()) ?? '{}'),
  }
  let changed = false
  for (const m of markets) changed = (await indexNew({ address: m.kaminoMarket }, state, client)) || changed
  for (const v of vaults)
    changed =
      (await indexNew({ address: v.address, vault: { name: v.name, token: resolveVaultToken(v) } }, state, client)) ||
      changed
  if (changed) await writeIndex(JSON.stringify(state))
  return state
}

let cached: Promise<MarketIndex> | null = null
let cachedAt = 0
export function freshIndex() {
  if (!cached || Date.now() - cachedAt > 60_000) {
    cachedAt = Date.now()
    cached = refreshIndex().catch((e) => {
      cached = null
      throw e
    })
  }
  return cached
}

export const marketUpdates = async () => ({ updates: [...(await freshIndex()).updates].sort((a, b) => b.ts - a.ts) })
export const marketLiquidations = async () => ({
  liquidations: [...(await freshIndex()).liquidations].sort((a, b) => b.ts - a.ts),
})
