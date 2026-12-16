#!/usr/bin/env node
// Phase 1 probe for the nOPAL loop: quotes and builds Plume's Nest Solana transactions, decodes them and checks them
// (server/plume.js). It never signs and never sends. Round transactions are compiled and simulated with
// sigVerify: false (server/tx.js). Run with the project's env:
//   node --env-file-if-exists=.env scripts/plume-nest-probe.js --mint 10
// Commands (one per run):
//   --mint <usdc>                          fast mint quote, then build for a throwaway receiver, then check
//   --redeem <nopal> --owner <address>     instant redeem: quote (with buffer), then build, then check
//   --async-redeem <nopal> --owner <addr>  standard redeem: quote, then request build, then check
//   --status <mint|redeem|update> <sig>    status of a signature Nysa relayed (read-only)
//   --round-size [--owner <address>]       one nOPAL/USDC round as a Kamino transaction: bytes with and without
//                                          obligation init, compiled and simulated
//   --facts                                live instant buffer, NAV, yield, TVL, USDC reserve utilization
import { createNoopSigner, address, generateKeyPairSigner } from '@solana/kit'
import { getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import BN from 'bn.js'
import {
  KaminoAction,
  KaminoMarket,
  LendingMarket,
  MultiplyObligation,
  PROGRAM_ID,
  DEFAULT_RECENT_SLOT_DURATION_MS,
  getCurrentLedgerInstant,
  getSingleReserve,
} from '@kamino-finance/klend-sdk'
import {
  buildAsyncRedeemRequest,
  buildMint,
  buildRedeem,
  checkPlumeTransaction,
  decodeNestTransaction,
  nestBaseUrl,
  quoteAsyncRedeem,
  quoteMint,
  quoteRedeem,
  statusBySignature,
} from '../server/plume.js'
import { ataOf } from '../server/account.js'
import { simulateAtomicTransaction } from '../server/tx.js'
import { checkRedeemRecipient, verifyPlumeTransaction } from '../server/plume.js'
import { USDC } from '../server/fee-transfer.js'
import { NOPAL_LOOP } from '../server/nopal-loop.js'
import { TOKENS } from '../shared/config.js'
import { compileAtomicTransaction } from '../server/tx.js'
import { rpc } from '../server/rpc.js'

const SLUG = 'nest-opal-vault'
const NOPAL_MINT = 'GArhnnDj3GYhmQeApKVXaRv4TQFwhPcs3SNF6FXsTeXq'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const PLUME_MARKET = 'HMNm3ZrAvG4zKVv5zpMDA6DKduc612156RUsdAAZf4TC'
const NOPAL_RESERVE = 'nusghtnbEsKDW9xKfj2sUwHRrkkot9k8khtsVncQHsH'
const USDC_RESERVE = '9dAj2Aq3e8K1GKP1a61smvSkMQs8haehzeLjHyvf1D3T'
const KAMINO_MARKET_LUT = 'En4CnNmktWAzmsFVVAdD8ojavj3Z7tcm3Uk9QxPBoFuH'
const PLUME_FEE_BPS = 10n // the Nysa fee on Plume mints and redeems (spec FR-13)
const PROGRAM_NAMES = {
  ComputeBudget111111111111111111111111111111: 'ComputeBudget',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'AssociatedToken',
  CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe: 'CircleCCTPV2',
  ChEfPd3RzLeYiRwp1K9evimmaFSd6DV1S4Mv5q5Aj1th: 'nOPAL-OFT',
}
const TX_SIZE_LIMIT = 1232
// Same obligation bootstrap as server/tx.js BOOTSTRAP: these setup instructions are the first-time account creation
const OBLIGATION_INIT = /^(createUserLutIx|initUserMetadata|InitObligation(?!ForFarm))/
// One-time setup that a later round does not repeat: the obligation and its farm, and the borrower's USDC account
const ONE_TIME_SETUP = /^(createUserLutIx|initUserMetadata|InitObligation|CreateUserAta)/
// JSON for logs: RPC results carry bigints
const plain = (value) => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v))

const out = (line = '') => console.log(line)

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (['round-size', 'facts'].includes(key)) args[key] = true
      else if (key === 'status') args.status = [argv[++i], argv[++i]]
      else args[key] = argv[++i]
    } else args._.push(a)
  }
  return args
}

const programName = (p) => PROGRAM_NAMES[p] ?? p ?? '(in lookup table)'
const usdcOf = (base) => (Number(base) / 1e6).toFixed(6)
const nopalOf = (base) => (Number(base) / 1e6).toFixed(6)

function describeTransaction(txBase64, wallet) {
  const decoded = decodeNestTransaction(txBase64)
  const bytes = Buffer.from(txBase64, 'base64').length
  out(`  transaction bytes: ${bytes} (limit ${TX_SIZE_LIMIT})`)
  out(`  version: ${decoded.version}`)
  const payer = wallet ? (decoded.feePayer === wallet ? ' (the wallet)' : ' (NOT the wallet)') : ''
  out(`  fee payer slot: ${decoded.feePayer}${payer}`)
  decoded.signers.forEach((s, i) => {
    out(`  signer ${i}: ${s.address} ${i === 0 ? '(fee payer)' : ''} pre-signed: ${s.signature ? 'yes' : 'no'}`)
  })
  const names = decoded.programs.map(programName)
  out(`  programs (top-level): ${names.join(', ')}`)
  const tables = decoded.lookupTables.map((t) => `${t.address} (writable ${t.writable}, readonly ${t.readonly})`)
  out(`  lookup tables: ${tables.length ? tables.join('; ') : 'none'}`)
  return decoded
}

// kind: 'mint' | 'redeem' | 'async-redeem' (server/plume.js PLUME_PROGRAMS)
// The server's own verification (verifyPlumeTransaction): simulated on chain, the wallet's nOPAL falls by the amount and its USDC
// does not move. Read-only: the transaction is simulated, never sent.
async function simulateReport(kind, txBase64, owner, amountBase) {
  const nopalMint = TOKENS[NOPAL_LOOP.collateral].mint
  const tokenAccounts = [
    { account: String(await ataOf(owner, USDC.mint, TOKEN_PROGRAM_ADDRESS)), mint: USDC.mint },
    { account: String(await ataOf(owner, nopalMint, TOKEN_PROGRAM_ADDRESS)), mint: nopalMint },
  ]
  const expected = [
    { mint: nopalMint, deltaBaseUnits: (-BigInt(amountBase)).toString() },
    { mint: USDC.mint, deltaBaseUnits: '0' },
  ]
  try {
    await verifyPlumeTransaction(kind, txBase64, {
      wallet: owner,
      tokenAccounts,
      expected,
      simulate: simulateAtomicTransaction,
    })
    out(
      `  simulate (${kind}): PASS (nOPAL falls by ${amountBase} base units, USDC unchanged, simulation only, nothing sent)`,
    )
  } catch (error) {
    out(`  simulate (${kind}): REFUSED ${error.reason ?? ''}: ${error.message}`)
  }
  try {
    checkRedeemRecipient(txBase64, String(tokenAccounts[0].account))
    out(`  recipient (${kind}): PASS (the wallet's USDC account sits once, at byte 189 of the composer call)`)
  } catch (error) {
    out(`  recipient (${kind}): REFUSED ${error.reason ?? ''}: ${error.message}`)
  }
}

async function checkAndReport(kind, txBase64, wallet) {
  try {
    await checkPlumeTransaction(kind, txBase64, { wallet })
    out(`  check (${kind}): PASS (fee payer is the wallet, programs approved for ${kind}, pre-signatures verify)`)
  } catch (error) {
    out(`  check (${kind}): REFUSED ${error.reason ?? ''}: ${error.message}`)
  }
}

async function mintProbe(usdcAmount) {
  const base = String(Math.round(Number(usdcAmount) * 1e6))
  const quote = await quoteMint({ slug: SLUG, rawAmountUsdc: base, finality: 'fast' })
  out(`mint quote (fast, ${usdcAmount} USDC):`)
  out(
    `  net deposit ${quote.netDepositAmount} base, CCTP fee ${quote.cctpFeeAmount} base, vault fee ${quote.vaultDepositFeeAmount}`,
  )
  out(
    `  nOPAL out ${quote.shareAmount} base (${nopalOf(quote.shareAmount)} nOPAL), rate ${quote.rate} / 10^${quote.rateDecimals}`,
  )
  const receiver = (await generateKeyPairSigner()).address
  const built = await buildMint({ slug: SLUG, rawAmountUsdc: base, receiver, finality: 'fast', skipSimulation: true })
  out(`mint build (receiver ${receiver}, skipSimulation):`)
  describeTransaction(built.txBase64, receiver)
  const blockhash = built.transactionLifetime?.blockhash ?? 'n/a'
  out(`  blockhash ${blockhash}, composer ${built.composerAddress}, compliance ${built.complianceVersion}`)
  await checkAndReport('mint', built.txBase64, receiver)
}

async function redeemProbe(nopalAmount, owner, standard) {
  const base = String(Math.round(Number(nopalAmount) * 1e6))
  if (standard) {
    const quote = await quoteAsyncRedeem({ slug: SLUG, rawAmountNestToken: base })
    out(
      `standard redeem quote (${nopalAmount} nOPAL): redemption ${quote.redemptionAmount}, fee ${quote.feeAmount}, CCTP ${quote.cctpFeeAmount}, net ${quote.netRedemptionAmount}, ${quote.fulfillmentTimeHours} h`,
    )
  } else {
    const quote = await quoteRedeem({ slug: SLUG, rawAmountNestToken: base })
    if (!quote.instant)
      out(
        `instant redeem quote (${nopalAmount} nOPAL): REFUSED, instant buffer ${quote.availableBaseUnits} base (${usdcOf(quote.availableBaseUnits)} USDC)`,
      )
    else
      out(
        `instant redeem quote (${nopalAmount} nOPAL): redemption ${quote.redemptionAmount}, fee ${quote.feeAmount} (${quote.ratePpm} ppm), CCTP ${quote.cctpFeeAmount}, net ${quote.netRedemptionAmount}`,
      )
  }
  if (!owner) {
    out('build: skipped (pass --owner <holder of nOPAL>)')
    return
  }
  try {
    const built = standard
      ? await buildAsyncRedeemRequest({ slug: SLUG, rawAmountNestToken: base, owner })
      : await buildRedeem({ slug: SLUG, rawAmountNestToken: base, owner })
    out(`${standard ? 'async-redeem request' : 'redeem'} build for owner ${owner}:`)
    describeTransaction(built.txBase64, owner)
    await checkAndReport(standard ? 'async-redeem' : 'redeem', built.txBase64, owner)
    await simulateReport(standard ? 'async-redeem' : 'redeem', built.txBase64, owner, base)
  } catch (error) {
    out(`build: UNVERIFIED for owner ${owner}: ${error.reason ?? error.name}: ${error.message}`)
  }
}

async function statusProbe(kind, signature) {
  const status = await statusBySignature(kind, signature)
  out(
    `${kind} status: ${status.status} (overallStatus ${status.overallStatus ?? 'n/a'}, progress ${status.progress ?? 'n/a'}${status.notFound ? ', not indexed yet' : ''})`,
  )
}

// Market as server/market.js loadMarket builds it, from the two reserves of the Plume Vaults Market.
async function loadPlumeMarket() {
  const marketAddress = address(PLUME_MARKET)
  const [state, nopal, usdc] = await Promise.all([
    LendingMarket.fetch(rpc, marketAddress),
    getSingleReserve(address(NOPAL_RESERVE), rpc, DEFAULT_RECENT_SLOT_DURATION_MS),
    getSingleReserve(address(USDC_RESERVE), rpc, DEFAULT_RECENT_SLOT_DURATION_MS),
  ])
  if (!state) throw new Error('Plume Vaults Market not found')
  const reserves = new Map([nopal, usdc].map((r) => [r.address, r]))
  const market = await KaminoMarket.loadWithReserves(
    rpc,
    state,
    reserves,
    marketAddress,
    DEFAULT_RECENT_SLOT_DURATION_MS,
  )
  return {
    market,
    nopal: market.getReserveByAddress(address(NOPAL_RESERVE)),
    usdc: market.getReserveByAddress(address(USDC_RESERVE)),
  }
}

async function roundSizeProbe(owner) {
  const { market, nopal, usdc } = await loadPlumeMarket()
  const ledger = await getCurrentLedgerInstant(rpc)
  const depositBase = new BN(1_000_000_000) // 1000 nOPAL, the size of a round, not a real deposit
  const borrowBase = new BN(10_000_000) // 10 USDC
  const ownerSigner = createNoopSigner(address(owner))
  const axn = await KaminoAction.buildDepositAndBorrowTxns({
    kaminoMarket: market,
    depositAmount: depositBase,
    depositReserveAddress: nopal.address,
    borrowAmount: borrowBase,
    borrowReserveAddress: usdc.address,
    owner: ownerSigner,
    obligation: new MultiplyObligation(address(NOPAL_MINT), address(USDC_MINT), address(PROGRAM_ID)),
    useV2Ixs: true,
    scopeRefreshConfig: undefined,
    currentLedgerInstant: ledger,
    initUserMetadata: { skipInitialization: false, skipLutCreation: true },
  })
  const labels = KaminoAction.actionToIxLabels(axn)
  const kaminoIxs = KaminoAction.actionToIxs(axn)
  const sourceAta = await ataOf(address(owner), address(USDC_MINT), usdc.getLiquidityTokenProgram())
  if (!process.env.SWAP_FEE_ACCOUNT_USDC) throw new Error('SWAP_FEE_ACCOUNT_USDC is not set')
  const fee = (BigInt(borrowBase.toString()) * PLUME_FEE_BPS) / 10_000n
  const feeIx = getTransferCheckedInstruction({
    source: sourceAta,
    mint: address(USDC_MINT),
    destination: address(process.env.SWAP_FEE_ACCOUNT_USDC),
    authority: ownerSigner,
    amount: fee,
    decimals: 6,
  })
  const withInit = [...kaminoIxs, feeIx]
  const withoutInit = [...kaminoIxs.filter((_, i) => !OBLIGATION_INIT.test(labels[i] ?? '')), feeIx]
  const withoutSetup = [...kaminoIxs.filter((_, i) => !ONE_TIME_SETUP.test(labels[i] ?? '')), feeIx]
  const luts = [...new Set([...axn.luts.map(String), KAMINO_MARKET_LUT])]
  out(`round (deposit 1000 nOPAL, borrow 10 USDC, Nysa fee ${fee} base units), owner ${owner}:`)
  out(`  kamino instructions: ${labels.join(', ')}`)
  // Round 1 is the only round that has these setup instructions in its own transaction. "Minus init" is round 1 without
  // the obligation init only: the USDC account creation and the debt-farm init are still in it, so it is not a later round.
  // "Minus setup" drops every one-time instruction. A later round also needs the debt-farm refresh before and after the
  // borrow (RefreshObligationFarmsForReserve), which this builder does not emit: the figure is a lower bound, UNVERIFIED.
  const variants = [
    ['round 1, with obligation init and one-time setup', withInit],
    ['round 1 minus obligation init (not a later round)', withoutInit],
    ['round 1 minus all one-time setup (lower bound for a later round, farm refreshes not added)', withoutSetup],
  ]
  for (const [name, ixs] of variants) {
    const compiled = await compileAtomicTransaction({ wallet: owner, instructions: ixs, lookupTables: luts })
    out(`  ${name}: ${compiled.size} bytes (${compiled.size <= TX_SIZE_LIMIT ? 'fits' : 'over the limit'})`)
  }
  const whole = await compileAtomicTransaction({ wallet: owner, instructions: withInit, lookupTables: luts })
  // Raw simulation (sigVerify: false) so the failing instruction shows; the owner's SOL, nOPAL and USDC are its own.
  const { value } = await rpc
    .simulateTransaction(whole.tx, {
      encoding: 'base64',
      sigVerify: false,
      commitment: 'confirmed',
      replaceRecentBlockhash: true,
    })
    .send()
  const logs = value.logs ?? []
  const hint = logs.filter((l) => /Instruction:|failed|insufficient|error/i.test(l)).slice(-6)
  out(
    value.err
      ? `  simulation (round 1, with init): failed: ${plain(value.err)} ${hint.join(' | ')}`
      : `  simulation (round 1, with init): passed, ${value.unitsConsumed} CU`,
  )
  out(
    `  with obligation init fits in one transaction: ${whole.size <= TX_SIZE_LIMIT ? 'yes' : 'no, a separate setup prompt is needed'}`,
  )
}

async function factsProbe() {
  const { market, nopal, usdc } = await loadPlumeMarket()
  const base = nestBaseUrl()
  const get = async (path) => {
    const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`)
    return (await res.json()).data
  }
  const [apy, tvl, nav] = await Promise.all([
    get(`/vaults/${SLUG}/apy`),
    get(`/vaults/${SLUG}/tvl`),
    quoteAsyncRedeem({ slug: SLUG, rawAmountNestToken: '1000000000' }),
  ])
  const buffer = await quoteRedeem({ slug: SLUG, rawAmountNestToken: '1000000000000' })
  const borrowed = usdc.getBorrowedAmount()
  const total = usdc.getTotalSupply()
  const utilization = borrowed.div(total)
  const headroom = total.mul(0.95).minus(borrowed)
  out('facts (live):')
  out(`  instant buffer (USDC): ${buffer.instant ? 'quoted for 1,000,000 nOPAL' : usdcOf(buffer.availableBaseUnits)}`)
  out(
    `  NAV (USDC per nOPAL): ${(Number(nav.redemptionAmount) / Number(nav.shareAmount)).toFixed(6)} (standard redeem, fee-free)`,
  )
  out(
    `  yield: navApy sec30d ${apy.navApy?.sec30d}, compositionApy sec30d ${apy.compositionApy?.sec30d}, apy sec30d ${apy.apy?.sec30d}`,
  )
  out(`  TVL (USD): ${tvl.tvl}`)
  const units = (value) => value.div(1e6).toFixed(2)
  out(
    `  USDC reserve: supplied ${units(total)} USDC, borrowed ${units(borrowed)} USDC, utilization ${utilization.mul(100).toFixed(2)}%, headroom to 95% ${units(headroom)} USDC`,
  )
  out(
    `  USDC reserve borrow limit ${units(usdc.stats.reserveBorrowLimit)} USDC, nOPAL reserve deposit limit ${units(nopal.stats.reserveDepositLimit)} nOPAL`,
  )
  out(
    `  nOPAL reserve supplied ${units(nopal.getTotalSupply())} nOPAL, loanToValue ${nopal.stats.loanToValue}, liquidationThreshold ${nopal.stats.liquidationThreshold}`,
  )
  out(`  Kamino market ${market.getAddress()}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.mint != null) await mintProbe(args.mint)
  if (args.redeem != null) await redeemProbe(args.redeem, args.owner, false)
  if (args['async-redeem'] != null) await redeemProbe(args['async-redeem'], args.owner, true)
  if (args.status) await statusProbe(args.status[0], args.status[1])
  if (args['round-size']) {
    const owner = args.owner ?? (await generateKeyPairSigner()).address
    await roundSizeProbe(owner)
  }
  if (args.facts) await factsProbe()
  if (![args.mint, args.redeem, args['async-redeem'], args.status, args['round-size'], args.facts].some((v) => v))
    out(
      'usage: node --env-file-if-exists=.env scripts/plume-nest-probe.js --mint|--redeem|--async-redeem|--status|--round-size|--facts (see the header)',
    )
}

main().catch((error) => {
  console.error(`probe failed: ${error.reason ?? error.name}: ${error.message}`)
  process.exitCode = 1
})
