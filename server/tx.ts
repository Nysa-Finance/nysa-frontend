// @ts-nocheck
// The server never holds keys: it builds and simulates, the wallet signs. First-time setup (Kamino user accounts) or an
// oversized transaction comes back in two steps: the setup first, then, asked again, the action (`final: true`).
import Decimal from 'decimal.js'
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget'
import { pointFlashRepayAtBorrow } from './loop-composition.ts'
import { KaminoAction, KaminoVault, U64_MAX, PROGRAM_ID, obligationFarmStatePda } from '@kamino-finance/klend-sdk'
import {
  address,
  createNoopSigner,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  compileTransaction,
  getTransactionEncoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  fetchEncodedAccounts,
  TRANSACTION_SIZE_LIMIT,
} from '@solana/kit'
import { createRequire } from 'node:module'
import { LIVE, marketById, vaultById, tokensOf, tok } from '../shared/config.ts'
import { floorTo } from '../shared/finance.ts'
import { rpc, NONE } from './rpc.ts'
import {
  getLive,
  getVault,
  reserveOf,
  farms,
  refreshSoon,
  refreshMarketForExecution,
  obligationByWallet,
} from './market.ts'
import { vaultClient } from './vault.ts'
import {
  obligationType,
  pendingRewards,
  ataOf,
  vaultShares,
  maxWithdrawFromObligation,
  maxOf,
  tokenAccountAmount,
} from './account.ts'
import { noteBuilt, noteRelayed, relayRefusal, confirmedHere } from './relay.ts'
import { confirmedTokenDeltas } from './token-deltas.ts'
import {
  assertRawWithdrawalWithinAllowance,
  requestedTokenBaseUnits,
  requestedWithdrawalBaseUnits,
} from './withdrawal.ts'
import { relaySignedTransaction } from './send-safety.ts'
import { obligationPair } from './positions.ts'
import { chainError } from './errors.ts'
import { txErrors } from './tx-errors.ts'
import type { Instruction } from '@solana/kit'
import type { IntentStore } from './tx-intent.ts'

const require = createRequire(import.meta.url)
const { decodeUserState } = require('@kamino-finance/farms-sdk')

const SPLIT_ABOVE = 1100 // leave wallet headroom (Phantom adds a guard instruction)
const safeSlotNumber = (value) =>
  typeof value === 'bigint'
    ? value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : null
    : Number.isSafeInteger(value) && value >= 0
      ? value
      : null
const SEPARABLE =
  /^(CreateUserAta(?!SOL)|CreateLiquidityUserAta|CreateCollateralUserAta|CreateAdditionalUserTokenAta|CreateAta|createAtasIxs|createUserLutIx|initUserMetadata|InitObligation(?!ForFarm))/
const BOOTSTRAP = /^(createUserLutIx|initUserMetadata|InitObligation(?!ForFarm))/
export const KINDS = [
  'deposit',
  'withdraw',
  'borrow',
  'repay',
  'claim',
  'liquidate',
  'vault-deposit',
  'vault-withdraw',
  'loop-open',
  'loop-close',
  'loop-setup',
]
const BUILDERS = {
  deposit: (p) => KaminoAction.buildDepositTxns(p),
  withdraw: (p) => KaminoAction.buildWithdrawTxns(p),
  borrow: (p) => KaminoAction.buildBorrowTxns(p),
  repay: (p) => KaminoAction.buildRepayTxns(p),
}

// Lookup tables only grow, so a cached copy stays valid for a while.
const lutCache = new Map()
async function fetchLuts(luts) {
  const out = {}
  const missing = (luts ?? []).filter((l) => {
    const c = lutCache.get(String(l))
    return !c || Date.now() - c.at > 600_000
  })
  if (missing.length) {
    const { value } = await rpc.getMultipleAccounts(missing, { encoding: 'jsonParsed', commitment: 'confirmed' }).send()
    value.forEach((acc, i) =>
      lutCache.set(String(missing[i]), {
        at: Date.now(),
        addresses: acc?.data?.parsed?.info?.addresses?.map(address) ?? [],
      }),
    )
  }
  for (const l of luts ?? []) {
    const a = lutCache.get(String(l)).addresses
    if (a.length) out[l] = a
  }
  return out
}

// Without a priority fee, wallets set their own compute limit, some to exactly what their simulation used, and a borrow
// that needs a little more at execution fails ("exceeded CUs meter"). Ours always has a margin and a priority fee.
const MAX_CU = 1_400_000 // Solana's per-transaction maximum: the first simulation never runs out
const cuWithMargin = (used) => Math.min(MAX_CU, Math.ceil(used * 1.3) + 20_000)

// 75th percentile of recent fees on our reserves, clamped (300k CU at 10,000 = 0.000003 SOL).
const PRIORITY_MIN = 10_000
const PRIORITY_MAX = 1_000_000
let fee = { at: 0, value: PRIORITY_MIN }
async function priorityFee() {
  if (Date.now() - fee.at < 30_000) return fee.value
  try {
    const recent = await rpc
      .getRecentPrioritizationFees(LIVE.flatMap((m) => Object.values(m.reserves).map(address)))
      .send()
    const paid = recent
      .map((f) => Number(f.prioritizationFee))
      .filter((f) => f > 0)
      .sort((a, b) => a - b)
    fee = {
      at: Date.now(),
      value: Math.min(PRIORITY_MAX, Math.max(PRIORITY_MIN, paid[Math.floor(paid.length * 0.75)] ?? 0)),
    }
  } catch (e) {
    console.warn('[tx] priority fee', e?.message)
    fee = { at: Date.now(), value: fee.value }
  }
  return fee.value
}

// klend-sdk adds its own compute-budget instruction: ours replaces it.
async function compile(owner, ixs, luts, units = MAX_CU) {
  const body = ixs.filter((ix) => String(ix.programAddress) !== COMPUTE_BUDGET_PROGRAM_ADDRESS)
  const [{ context, value: blockhash }, price] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(),
    priorityFee(),
  ])
  const budget = [
    getSetComputeUnitLimitInstruction({ units }),
    getSetComputeUnitPriceInstruction({ microLamports: price }),
  ]
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(owner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(pointFlashRepayAtBorrow([...budget, ...body]), m),
    (m) => (Object.keys(luts).length ? compressTransactionMessageUsingAddressLookupTables(m, luts) : m),
  )
  const tx = compileTransaction(msg)
  const encoded = getTransactionEncoder().encode(tx)
  return {
    size: encoded.length,
    tx: getBase64EncodedWireTransaction(tx),
    messageBytes: getTransactionDecoder().decode(encoded).messageBytes,
    minContextSlot: Number(context.slot),
    withLimit: (u) => compile(owner, ixs, luts, u),
  }
}

export async function compileAtomicTransaction({
  wallet,
  instructions,
  lookupTables = [],
}: {
  wallet?: string
  instructions?: readonly Instruction[]
  lookupTables?: readonly (string | { address?: unknown })[]
} = {}) {
  if (
    typeof wallet !== 'string' ||
    !Array.isArray(instructions) ||
    !instructions.length ||
    !Array.isArray(lookupTables)
  ) {
    throw new UserError('Invalid atomic transaction inputs.')
  }
  const addresses = lookupTables.map((table) => (typeof table === 'string' ? table : String(table?.address ?? '')))
  if (addresses.some((table) => !table)) throw new UserError('Atomic transaction has an invalid lookup-table address.')
  const compiled = await compile(address(wallet), instructions, await fetchLuts([...new Set(addresses)]))
  if (compiled.size > TRANSACTION_SIZE_LIMIT)
    throw new UserError(
      `Atomic transaction is ${compiled.size} bytes, over Solana's ${TRANSACTION_SIZE_LIMIT}-byte limit`,
      TOO_LARGE,
    )
  return compiled
}

export async function simulateAtomicTransaction({
  compiled,
  accounts = [],
  tokenAccounts = [],
}: {
  compiled?: { tx: string }
  accounts?: string[]
  tokenAccounts?: { account: string; mint: string }[]
} = {}) {
  if (!rpc || typeof compiled?.tx !== 'string' || !Array.isArray(accounts) || !Array.isArray(tokenAccounts)) {
    throw new UserError('Atomic transaction simulation inputs are unavailable.')
  }
  const tracked = [...new Set([...accounts, ...tokenAccounts.map((item) => item?.account)].filter(Boolean).map(String))]
  if (tracked.length > 100) throw new UserError('Atomic transaction tracks too many simulation accounts.')
  const addresses = tracked.map(address)
  const before = addresses.length ? await fetchEncodedAccounts(rpc, addresses, { commitment: 'confirmed' }) : []
  const { value } = await rpc
    .simulateTransaction(compiled.tx, {
      encoding: 'base64',
      sigVerify: false,
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
      ...(addresses.length ? { accounts: { addresses, encoding: 'base64' } } : {}),
    })
    .send()
  if (value.err) simulationError(value.logs ?? [], value.err)
  const accountData = new Map(
    tracked.map((key, index) => {
      const encoded = value.accounts?.[index]?.data?.[0]
      return [key, typeof encoded === 'string' ? Uint8Array.from(Buffer.from(encoded, 'base64')) : null]
    }),
  )
  const accountOwners = new Map(tracked.map((key, index) => [key, value.accounts?.[index]?.owner ?? null]))
  const tokenDeltas = tokenAccounts.map((item) => {
    const key = String(item.account)
    const index = tracked.indexOf(key)
    const prior = before[index]?.exists ? tokenAccountAmount(before[index].data) : 0n
    const after = tokenAccountAmount(accountData.get(key))
    return { account: key, mint: String(item.mint), deltaBaseUnits: String(after - prior) }
  })
  return { ok: true, accountData, accountOwners, tokenDeltas }
}

const LIQ_SLIPPAGE = 0.01 // minimum collateral payout, against the simulation

// Simulated first, so a failing transaction shows a readable error instead of a wallet warning, and is never sent.
async function simulated(compiled) {
  if (compiled.size > TRANSACTION_SIZE_LIMIT)
    throw new UserError(
      `Transaction is ${compiled.size} bytes, over Solana's ${TRANSACTION_SIZE_LIMIT}-byte limit`,
      TOO_LARGE,
    )
  const { value } = await rpc
    .simulateTransaction(compiled.tx, {
      encoding: 'base64',
      sigVerify: false,
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
    })
    .send()
  if (value.err) simulationError(value.logs ?? [], value.err)
  const used = Number(value.unitsConsumed ?? 0)
  const { withLimit, ...tuned } = used > 0 ? await compiled.withLimit(cuWithMargin(used)) : compiled
  return tuned
}
// Fees and rent are paid in SOL even for a USDC action: without SOL the simulation fails before any program runs.
// errors.ts words every recognized failure; anything else shows the program's own last log line. The cause is for the
// error log (tx-errors.ts).
function simulationError(logs, err) {
  const known = chainError(logs, err)
  const cause = { logs, err }
  if (known) throw new UserError(known, { cause })
  const hint = [...logs].reverse().find((l) => /Error Message|failed|insufficient/i.test(l))
  throw new UserError(`Simulation failed${hint ? ': ' + hint.replace(/^Program log: /, '') : ''}`, { cause })
}

async function simulatedBalances(compiled, accounts) {
  if (compiled.size > TRANSACTION_SIZE_LIMIT)
    throw new UserError(
      `Transaction is ${compiled.size} bytes, over Solana's ${TRANSACTION_SIZE_LIMIT}-byte limit`,
      TOO_LARGE,
    )
  const { value } = await rpc
    .simulateTransaction(compiled.tx, {
      encoding: 'base64',
      sigVerify: false,
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
      accounts: { addresses: accounts, encoding: 'base64' },
    })
    .send()
  if (value.err) simulationError(value.logs ?? [], value.err)
  return value.accounts.map((a) => (a ? Buffer.from(a.data[0], 'base64').readBigUInt64LE(64) : 0n))
}

// Errors safe to show the user as-is; anything else becomes a generic message.
export class UserError extends Error {}
const TOO_LARGE = { cause: { err: 'TransactionTooLarge' } } // our builder's fault, not the user's: tx-errors.ts

async function lending(kind, owner, m, t, amount, all, amountBaseUnits) {
  const { market, now } = getLive(m)
  const reserve = reserveOf(market, t)
  const ob = await obligationByWallet(market, owner, obligationType(), now)
  if (kind !== 'deposit' && !ob) throw new UserError('No Kamino position found for this wallet in this market')
  if (!all && kind === 'borrow') {
    const max = maxOf('borrow', ob, market, reserve, now)
    if (max != null && amount > max) {
      const fits = `${floorTo(max, t.decimals)} ${t.name}`
      throw new UserError(`That's above your borrow limit: you can borrow up to ${fits} right now.`)
    }
  }
  let base
  if (kind === 'withdraw') {
    const suppliedScaled = String(ob.getDepositByReserve(reserve.address)?.amount ?? '0')
    const maxWithdraw = maxWithdrawFromObligation({
      obligation: ob,
      market,
      reserve,
      instant: now,
      suppliedAmountScaled: suppliedScaled,
      mintFactor: String(reserve.getMintFactor()),
      decimals: reserve.stats.decimals,
    })
    let requested
    try {
      requested = all
        ? maxWithdraw
        : requestedWithdrawalBaseUnits({ amountBaseUnits, amount, decimals: reserve.stats.decimals })
    } catch (error) {
      throw new UserError(error.message || 'Invalid withdrawal amount.')
    }
    try {
      base = assertRawWithdrawalWithinAllowance(requested, maxWithdraw)
    } catch (error) {
      throw new UserError(error.message)
    }
  } else {
    if (all) base = U64_MAX
    else if (kind === 'deposit' && amountBaseUnits != null) {
      try {
        base = requestedTokenBaseUnits({ amountBaseUnits, decimals: reserve.stats.decimals })
      } catch (error) {
        throw new UserError(error.message || 'Invalid deposit amount.')
      }
    } else base = new Decimal(String(amount)).mul(new Decimal(10).pow(reserve.stats.decimals)).floor().toFixed()
  }
  const axn = await BUILDERS[kind]({
    kaminoMarket: market,
    amount: base,
    reserveAddress: reserve.address,
    owner: createNoopSigner(owner),
    obligation: ob ?? obligationType(),
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    currentLedgerInstant: now,
    // The per-user lookup table only serves Kamino leverage flows; skipping it keeps first-time setup to plain
    // ATA + metadata + obligation init (fewer programs for wallet simulators, less rent for the user).
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
  })
  const luts = await fetchLuts(axn.luts)
  const whole = await compile(owner, KaminoAction.actionToIxs(axn), luts)
  const bootstrap = axn.setupIxsLabels.some((l) => BOOTSTRAP.test(l))
  if (!bootstrap && whole.size <= SPLIT_ABOVE) return { ...(await simulated(whole)), final: true }

  const setup = axn.setupIxs.filter((_, i) => SEPARABLE.test(axn.setupIxsLabels[i] ?? ''))
  if (!setup.length) return { ...(await simulated(whole)), final: true }
  return { ...(await simulated(await compile(owner, [...axn.computeBudgetIxs, ...setup], luts))), final: false }
}

async function claim(owner, m) {
  const { market, now, farms: farmStates } = getLive(m)
  const ob = await obligationByWallet(market, owner, obligationType(), now)
  if (!ob) throw new UserError('No Kamino position found for this wallet in this market')
  const farmAddrs = [...farmStates.keys()]
  const accounts = await fetchEncodedAccounts(
    rpc,
    await Promise.all(farmAddrs.map((f) => obligationFarmStatePda(address(f), ob.obligationAddress))),
  )
  const pending = pendingRewards(
    farmStates,
    farmAddrs.map((f, i) => [f, accounts[i].exists ? decodeUserState(accounts[i]).data : null]),
  )
  if (!pending.length) throw new UserError('No rewards to claim yet')
  const ixs = []
  for (const p of pending) {
    const [atas, harvest] = await farms.claimForUserForFarmRewardIx(
      createNoopSigner(owner),
      address(p.farm),
      address(p.mint),
      true,
      p.index,
      [ob.obligationAddress],
    )
    ixs.push(...atas.map(([, ix]) => ix), ...harvest)
  }
  return { ...(await simulated(await compile(owner, ixs, {}))), final: true }
}

function pairOf(m, ob) {
  const { collateral, debt } = obligationPair(m, ob)
  if (!collateral || !debt) throw new UserError('This wallet has no open loan in this market')
  return { debt: tok(debt), coll: tok(collateral) }
}

// Kamino's rules (liquidation_operations.rs): up to the close factor of the debt (all of it past the insolvency-risk
// LTV), capped per transaction; a loan under the full-liquidation threshold must be repaid in full.
export async function liquidationInfo(m, borrower) {
  const { market, now } = getLive(m)
  const ob = await obligationByWallet(market, address(borrower), obligationType(), now)
  const { debt, coll } = pairOf(m, ob)
  return liquidationLimits(market, ob, reserveOf(market, debt), debt, coll)
}
function liquidationLimits(market, ob, repay, debt, coll) {
  const pos = ob?.getBorrowByReserve(repay.address)
  if (!pos || pos.amount.lte(0)) throw new UserError('This wallet has no open loan in this market')
  const stats = ob.refreshedStats
  const marketState = market.state
  const ltv = stats.loanToValue.toNumber()
  const liqLtv = stats.liquidationLtv.toNumber()
  const debtUsd = pos.marketValueRefreshed.toNumber()
  const borrowed = pos.amount.toNumber() / 10 ** debt.decimals
  const closeFactor =
    ltv * 100 > marketState.insolvencyRiskUnhealthyLtvPct ? 1 : marketState.liquidationMaxDebtCloseFactorPct / 100
  const maxUsd = Math.min(
    stats.userTotalBorrow.toNumber() * closeFactor,
    debtUsd,
    Number(marketState.maxLiquidatableDebtMarketValueAtOnce),
  )
  const fullOnly = debtUsd < Number(marketState.minFullLiquidationValueThreshold)
  return {
    liquidatable: ltv >= liqLtv && liqLtv > 0,
    hf: ltv > 0 ? liqLtv / ltv : null,
    debt: borrowed,
    debtToken: debt.name,
    collToken: coll.name,
    debtId: debt.token_id,
    collId: coll.token_id,
    maxRepay: fullOnly ? borrowed : borrowed * (debtUsd > 0 ? maxUsd / debtUsd : 0),
    fullOnly,
  }
}

// Rebuilt with a minimum collateral payout (simulated amount − 1%), so a last-second price move can't pay out less.
async function liquidate(liquidator, m, borrower, amount, preview) {
  const { market, now } = getLive(m)
  const ob = await obligationByWallet(market, address(borrower), obligationType(), now)
  const { debt, coll } = pairOf(m, ob)
  const repay = reserveOf(market, debt)
  const withdraw = reserveOf(market, coll)
  if (!ob?.getBorrowByReserve(repay.address)?.amount.gt(0))
    throw new UserError('This wallet has no open loan in this market')
  const base = new Decimal(amount).mul(new Decimal(10).pow(debt.decimals)).floor().toFixed()
  const make = async (min) => {
    const axn = await KaminoAction.buildLiquidateTxns({
      kaminoMarket: market,
      amount: base,
      minCollateralReceiveAmount: String(min),
      repayReserveAddress: repay.address,
      withdrawReserveAddress: withdraw.address,
      liquidator: createNoopSigner(liquidator),
      obligationOwner: address(borrower),
      obligation: ob,
      useV2Ixs: true,
      currentLedgerInstant: now,
      initUserMetadata: { skipInitialization: true, skipLutCreation: true },
    })
    return compile(liquidator, KaminoAction.actionToIxs(axn), await fetchLuts(axn.luts))
  }
  const atas = await Promise.all([
    ataOf(liquidator, address(debt.mint), repay.getLiquidityTokenProgram()),
    ataOf(liquidator, address(coll.mint), withdraw.getLiquidityTokenProgram()),
  ])
  const accounts = await fetchEncodedAccounts(rpc, atas, { commitment: 'confirmed' }) // same commitment as the simulation
  const before = accounts.map((a) => (a.exists ? Buffer.from(a.data).readBigUInt64LE(64) : 0n))
  const after = await simulatedBalances(await make(0), atas)
  const paid = before[0] - after[0]
  const received = after[1] - before[1]
  if (received <= 0n) throw new UserError('This liquidation would not pay out any collateral')
  const quote = {
    repaid: Number(paid) / 10 ** debt.decimals,
    received: Number(received) / 10 ** coll.decimals,
    debtToken: debt.name,
    collToken: coll.name,
  }
  if (preview) return { quote }
  const min = (received * BigInt(Math.round((1 - LIQ_SLIPPAGE) * 1e4))) / 10_000n
  return { ...(await simulated(await make(min))), final: true, quote }
}

// The wallet is noted (relay.ts): /api/tx/send only relays for wallets that asked for a transaction.
export async function buildTx(req) {
  const built = await build(req)
  noteBuilt(req.wallet)
  return built
}

const VAULT_SLIPPAGE = 0.005 // a deposit must mint at least 99.5% of the shares the current share value gives

// Reserves away from their target allocation (more than 0.1% of the vault), most over-allocated first.
async function offTarget(state, reserves, now) {
  const [holdings, target] = await Promise.all([
    vaultClient.getVaultHoldings(state, now, reserves, now),
    vaultClient.getVaultComputedReservesAllocation(state, now, reserves, now),
  ])
  // The program refuses an invest into a reserve within minInvestDelaySlots of its last one (InvestTooSoon).
  const lastInvest = new Map(state.vaultAllocationStrategy.map((x) => [String(x.reserve), Number(x.lastInvestSlot)]))
  const readyIn = (a) => Math.max(0, lastInvest.get(String(a)) + Number(state.minInvestDelaySlots) - Number(now.slot)) // slots
  return gapsOffTarget(
    [...reserves.keys()],
    target.targetReservesAllocation,
    holdings.investedInReserves,
    Number(holdings.totalAUMIncludingFees),
  ).map((x) => ({ ...x, readyIn: readyIn(x.a) }))
}
export function gapsOffTarget(addresses, target, invested, total) {
  return addresses
    .map((a) => ({ a, gap: Number(target.get(a) ?? 0) - Number(invested.get(a) ?? 0) }))
    .filter((x) => Math.abs(x.gap) > total * 0.001)
    .sort((x, y) => x.gap - y.gap)
}

async function vaultAction(kind, owner, v, amount, all) {
  const live = getVault(v.id)
  const { kv, state, reserves, perShare, now, farm } = live
  const signer = createNoopSigner(owner)
  const luts = await fetchLuts(String(state.vaultLookupTable) === NONE ? [] : [state.vaultLookupTable])
  const shareDp = Number(state.sharesMintDecimals)
  if (kind === 'vault-deposit') {
    // As the program prices it: share value including vested rewards, minus the crank funds taken from the deposit.
    const minShares = vaultClient
      .estimateSharesFromTokens(state, new Decimal(amount), now, reserves, VAULT_SLIPPAGE * 10_000)
      .toDecimalPlaces(shareDp, Decimal.ROUND_DOWN)
    const d = await vaultClient.depositIxs(
      signer,
      kv,
      new Decimal(amount),
      reserves,
      null,
      null,
      undefined,
      undefined,
      minShares,
    )
    const deposit = [...d.depositIxs, ...d.stakeInFarmIfNeededIxs]
    // Invest right away so the deposit earns at once, into the reserve furthest under its target only: every reserve
    // doesn't fit in one transaction. `invest` sizes it on-chain after the deposit (investAllReservesIxs sizes from the
    // state before, and fails), and the SDK is shown the vault after the deposit, or one on target would get no invest.
    const after = Object.assign(Object.create(Object.getPrototypeOf(state)), state, {
      tokenAvailable: state.tokenAvailable.add(
        new state.tokenAvailable.constructor(
          new Decimal(amount)
            .mul(10 ** Number(state.tokenMintDecimals))
            .floor()
            .toFixed(),
        ),
      ), // BN, as decoded
    })
    const kvAfter = KaminoVault.loadWithClientAndState(vaultClient, kv.address, after)
    const invest = []
    try {
      const under = (await offTarget(after, reserves, now)).filter((x) => x.gap > 0 && !x.readyIn).at(-1)
      if (under)
        invest.push(
          ...(await vaultClient.investSingleReserveIxs(
            signer,
            kvAfter,
            { address: under.a, state: reserves.get(under.a).state },
            reserves,
          )),
        )
    } catch (e) {
      console.warn('[vault] invest ixs', e?.message)
      invest.length = 0
    }
    if (invest.length) {
      const both = await compile(owner, [...deposit, ...invest], luts)
      if (both.size <= SPLIT_ABOVE) {
        try {
          return { ...(await simulated(both)), final: true, invested: true }
        } catch (e) {
          console.warn('[vault] deposit + invest failed to simulate, deposit only:', e?.message)
        }
      }
    }
    return { ...(await simulated(await compile(owner, deposit, luts))), final: true, invested: false }
  }
  // Shares staked in the vault farm (deposits made on Kamino's UI) count too: klend-sdk unstakes what the wallet lacks.
  const { wallet, staked } = (await vaultShares(live, [String(owner)], { commitment: 'confirmed' })).get(String(owner))
  const held = new Decimal(wallet).add(staked).toDecimalPlaces(shareDp, Decimal.ROUND_DOWN)
  if (held.lte(0)) throw new UserError('You have no shares in this vault')
  const wanted = all
    ? held
    : Decimal.min(held, new Decimal(amount).div(perShare.toString()).toDecimalPlaces(shareDp, Decimal.ROUND_UP))
  const w = await vaultClient.withdrawIxs(
    signer,
    kv,
    wanted,
    now,
    reserves,
    staked > 0 ? (farm?.state ?? null) : null,
    null,
  )
  const unstake = w.unstakeFromFarmIfNeededIxs
  const whole = await compile(owner, [...unstake, ...w.withdrawIxs, ...w.postWithdrawIxs], luts)
  // Too big with the unstake: that goes first, on its own. The next build finds the shares in the wallet.
  if (unstake.length && whole.size > TRANSACTION_SIZE_LIMIT)
    return { ...(await simulated(await compile(owner, unstake, luts))), final: false }
  return { ...(await simulated(whole)), final: true }
}

async function build({
  kind,
  wallet,
  market: marketId,
  token: tokenId,
  amount,
  amountBaseUnits,
  all,
  borrower,
  preview,
  vault: vaultId,
}) {
  if (kind === 'loop-open' || kind === 'loop-close') {
    throw new UserError(
      'Loop transaction building is unavailable until atomic route, fee, fork and wallet evidence passes.',
    )
  }
  const owner = address(wallet)
  const validAmount = (value) => {
    try {
      const decimal = new Decimal(String(value))
      return decimal.isFinite() && decimal.gt(0)
    } catch {
      return false
    }
  }
  if (kind.startsWith('vault-')) {
    const v = vaultById(vaultId)
    if (!v) throw new UserError('Unknown vault')
    if (!all && !validAmount(amount)) throw new UserError('Invalid amount')
    if (kind === 'vault-deposit' && all) throw new UserError('Invalid amount')
    return vaultAction(kind, owner, v, amount, !!all)
  }
  const m = marketById(marketId)
  if (!m?.kaminoMarket) throw new UserError('Unknown market')
  if (kind === 'claim') return claim(owner, m)
  if (kind === 'liquidate') {
    if (!validAmount(amount)) throw new UserError('Invalid amount')
    return liquidate(owner, m, borrower, amount, preview)
  }
  const t = tokensOf(m).find((x) => x.token_id === tokenId)
  if (!t) throw new UserError('Unknown token for this market')
  if (
    !all &&
    !(kind === 'withdraw' && amountBaseUnits != null) &&
    !(kind === 'deposit' && amountBaseUnits != null) &&
    !validAmount(amount)
  )
    throw new UserError('Invalid amount')
  if (kind === 'withdraw') await refreshMarketForExecution()
  return lending(kind, owner, m, t, amount, !!all, amountBaseUnits)
}

// Deeplink wallets (Phantom/Solflare on iOS) sign but don't send: relayed only when the transaction is that wallet's
// own, with screened signers and allowed programs (relay.ts).
export async function sendSigned({
  tx,
  wallet,
  approvedProgramIds = [],
  intentStore,
  intentId,
  requireIntent = false,
}: {
  tx: string
  wallet: string
  approvedProgramIds?: string[]
  intentStore?: IntentStore
  intentId?: string
  requireIntent?: boolean
}) {
  return relaySignedTransaction({
    tx,
    wallet,
    refuse: (signed, owner) =>
      relayRefusal(signed, owner, { approvedProgramIds, intentStore, intentId, requireIntent }),
    send: async (signed) => {
      try {
        return await rpc.sendTransaction(signed, { encoding: 'base64', preflightCommitment: 'confirmed' }).send()
      } catch (error) {
        console.error('[tx] send outcome unknown', error)
        throw error
      }
    },
    onSuccess: noteRelayed,
  })
}

export async function resolveTransactionStatus(
  signature,
  { getSignatureStatuses, getTransaction, onConfirmed = async () => {}, onFailed = () => {} } = {},
) {
  if (
    typeof signature !== 'string' ||
    !signature ||
    typeof getSignatureStatuses !== 'function' ||
    typeof getTransaction !== 'function' ||
    typeof onConfirmed !== 'function'
  ) {
    throw new TypeError('Transaction status reconciliation requires a signature and RPC functions.')
  }
  const recent = await getSignatureStatuses([signature])
  let s = recent?.value?.[0] ?? null
  if (!s) {
    let historical
    try {
      historical = await getSignatureStatuses([signature], { searchTransactionHistory: true })
    } catch {
      return { status: 'pending', historyUnavailable: true } // unlike a plain pending, it may have landed long ago
    }
    s = historical?.value?.[0] ?? null
  }
  if (!s) return { status: 'pending' }
  if (s.err) {
    // The logs name the failing program, so the user sees why (slippage, liquidity, ...) instead of a raw code.
    let transaction = null
    try {
      transaction = await getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'json',
        maxSupportedTransactionVersion: 1,
      })
    } catch {
      /* the raw error below still reports the failure */
    }
    const logs = transaction?.meta?.logMessages ?? []
    onFailed({ signature, err: s.err, logs, transaction })
    return {
      status: 'failed',
      error: chainError(logs, s.err) ?? JSON.stringify(s.err, (_, v) => (typeof v === 'bigint' ? String(v) : v)),
    }
  }
  if (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized') {
    Promise.resolve()
      .then(() => onConfirmed(signature))
      .catch((e) => console.error('[tx] confirmation lookup failed', e?.message))
    let tokenDeltas = null
    let transactionSlot = null
    try {
      const transaction = await getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'json',
        maxSupportedTransactionVersion: 1,
      })
      if (transaction?.meta) tokenDeltas = confirmedTokenDeltas(transaction.meta)
      transactionSlot = safeSlotNumber(transaction?.slot)
    } catch {
      /* confirmation remains visible; token-derived follow-up stays disabled until the transaction is readable */
    }
    return { status: 'confirmed', slot: safeSlotNumber(s.slot), transactionSlot, tokenDeltas }
  }
  return { status: 'pending' }
}

// A confirmed transaction refreshes everyone's market cache in the background; past the recent status cache, the RPC
// searches its history before answering unknown.
export async function txStatus(signature) {
  return resolveTransactionStatus(signature, {
    getSignatureStatuses: (signatures, config) => rpc.getSignatureStatuses(signatures, config).send(),
    getTransaction: (sig, config) => rpc.getTransaction(sig, config).send(),
    onConfirmed: async (sig) => {
      if (await confirmedHere(sig, landed)) refreshSoon()
    },
    onFailed: (failure) =>
      txErrors.landed(failure, (sig) =>
        rpc
          .getTransaction(sig, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
          .send(),
      ),
  })
}

async function landed(signature) {
  // Version 1 is Solana's newer transaction format; asking for 0 would make the lookup fail on those.
  const tx = await rpc
    .getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send()
  return (
    tx && {
      feePayer: String(tx.transaction.message.accountKeys[0]),
      blockTime: tx.blockTime == null ? null : Number(tx.blockTime),
    }
  )
}
