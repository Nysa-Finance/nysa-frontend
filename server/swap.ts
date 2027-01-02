import { AccountRole, address, fetchEncodedAccount, getBase58Decoder, type Address } from '@solana/kit'
import { MARKETS, TOKENS, swapTokens, type Token } from '../shared/config.ts'
import { calculateSwapFeeBaseUnits } from '../shared/swap-fees.ts'
import { APPROVED_PROGRAMS, evaluateProgramPolicy, ROUTE_PROGRAM_IDS_BY_LABEL } from './program-policy.ts'
import { AccountState, getTokenDecoder } from '@solana-program/token'
import { TOKEN_PROGRAMS } from './account.ts'
import { rpc } from './rpc.ts'

export type ProviderInstruction = {
  programAddress: Address
  accounts: { address: Address; role: AccountRole }[]
  data: Uint8Array
}
// One leg of Jupiter's route, as it answers.
export type RouteLeg = {
  swapInfo: {
    label: string
    inputMint: string
    outputMint: string
    inAmount: string
    outAmount: string
    ammKey?: string
    programId?: string | null
  }
  bps: number
  percent?: number
}
export type SwapFee = {
  bps: number
  mint: string | null
  basisMint: string | null
  basisAmountBaseUnits: string
  amountBaseUnits: string
  providerReported: boolean
  routeDeltaVerified: boolean
}
export type SwapBuild = Awaited<ReturnType<typeof buildSwap>>

// Nysa's swap fee in basis points (NYSA_FEE_BPS). Empty or 0 = no fee: no fee account is passed to Jupiter and no
// fee checks run. Capped at 100 (1%).
export function feeBpsFromEnv(value: string | null | undefined) {
  if (value == null || String(value).trim() === '') return 0
  const bps = Number(value)
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 100)
    throw new Error('NYSA_FEE_BPS must be an integer from 0 to 100.')
  return bps
}
export const FEE_BPS = feeBpsFromEnv(process.env.NYSA_FEE_BPS)
const MAX_SLIPPAGE_BPS = 50
const MAX_ROUTE_LEGS = 32
const KEYLESS_PROVIDER_INTERVAL_MS = 2_100
const KEYLESS_PROVIDER_MAX_PENDING = 4
const KEYLESS_PROVIDER_MAX_WAIT_MS = 10_000

// Jupiter's documented 0.5-RPS keyless limit, across every request from this process.
export function createKeylessRateLimiter({
  intervalMs = KEYLESS_PROVIDER_INTERVAL_MS,
  maxPending = KEYLESS_PROVIDER_MAX_PENDING,
  maxWaitMs = KEYLESS_PROVIDER_MAX_WAIT_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: {
  intervalMs?: number
  maxPending?: number
  maxWaitMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>
} = {}) {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs <= 0 ||
    !Number.isSafeInteger(maxPending) ||
    maxPending <= 0 ||
    !Number.isSafeInteger(maxWaitMs) ||
    maxWaitMs < 0 ||
    typeof now !== 'function' ||
    typeof sleep !== 'function'
  ) {
    throw new TypeError('Invalid keyless provider rate limiter settings.')
  }
  let nextAllowedAt = 0
  let pending = 0
  return async function waitForKeylessProvider(signal?: AbortSignal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    const current = now()
    if (!Number.isFinite(current)) throw new TypeError('Invalid keyless provider clock.')
    const scheduledAt = Math.max(current, nextAllowedAt)
    const waitMs = scheduledAt - current
    if (pending >= maxPending || waitMs > maxWaitMs) {
      const error = new SwapError('Swap provider is busy; try again shortly.')
      error.code = 'KEYLESS_PROVIDER_BUSY'
      throw error
    }
    nextAllowedAt = scheduledAt + intervalMs
    if (waitMs === 0) return
    pending++
    let onAbort: (() => void) | undefined
    try {
      if (!signal) await sleep(waitMs)
      else {
        const aborted = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          signal.addEventListener('abort', onAbort!, { once: true })
        })
        await Promise.race([sleep(waitMs, signal), aborted])
      }
    } finally {
      if (onAbort) signal!.removeEventListener('abort', onAbort)
      pending--
    }
  }
}
const waitForKeylessProvider = createKeylessRateLimiter()

export class SwapError extends Error {
  declare code?: string
  declare status?: number // the HTTP status to answer with, when it isn't 502
}

export function inspectFeeTokenAccount(
  account: { exists?: boolean; data?: Uint8Array; programAddress?: unknown } | null | undefined,
) {
  if (
    !account?.exists ||
    !account.data ||
    account.data.length < 165 ||
    !TOKEN_PROGRAMS.has(String(account.programAddress))
  )
    return null
  try {
    const { mint, owner, state } = getTokenDecoder().decode(account.data)
    if (state !== AccountState.Initialized) return null
    return { mint, authority: owner, tokenProgram: String(account.programAddress), initialized: true }
  } catch {
    return null
  }
}

async function readFeeTokenAccount(feeAccount: string) {
  if (!rpc) return null
  try {
    return inspectFeeTokenAccount(await fetchEncodedAccount(rpc, address(feeAccount), { commitment: 'confirmed' }))
  } catch {
    return null
  }
}

export const feeAccountEnv = (token: Pick<Token, 'name'>) =>
  `SWAP_FEE_ACCOUNT_${token.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

// With no fee there is nothing to configure: every pair token resolves, with no account.
export function configuredFeeAccountForMint(mint: string): { account: string | null; mint: string } | null {
  const token = Object.values(TOKENS).find((candidate) => candidate.mint === mint)
  if (token && !FEE_BPS) return { account: null, mint }
  const account = token ? process.env[feeAccountEnv(token)] : null
  return account ? { account, mint } : null
}

export const swapFeeAccountsConfigured = () =>
  !FEE_BPS ||
  (swapTokens.every((t) => configuredFeeAccountForMint(t.mint)) && !!process.env.SWAP_FEE_TREASURY_AUTHORITY)

const safeAddress = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !value) throw new SwapError(`Invalid ${label}.`)
  try {
    return address(value)
  } catch {
    throw new SwapError(`Invalid ${label}.`)
  }
}

function positiveIntegerString(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || BigInt(value) <= 0n) throw new SwapError(`Invalid ${label}.`)
  return value
}

function sumRouteAmount(routePlan: RouteLeg[], field: 'inAmount' | 'outAmount', mint: string) {
  const amount = routePlan.reduce((total, leg) => {
    if (leg?.swapInfo?.[field === 'inAmount' ? 'inputMint' : 'outputMint'] !== mint) return total
    const value = leg.swapInfo[field]
    if (typeof value !== 'string' || !/^\d+$/.test(value))
      throw new SwapError('Swap provider returned an invalid route amount.')
    return total + BigInt(value)
  }, 0n)
  if (amount <= 0n) throw new SwapError('Swap provider returned an incomplete route.')
  return amount
}

function instructionFromApi(ix: any): ProviderInstruction {
  if (
    !ix ||
    typeof ix !== 'object' ||
    !Array.isArray(ix.accounts) ||
    typeof ix.data !== 'string' ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ix.data)
  ) {
    throw new SwapError('Swap provider returned an invalid instruction.')
  }
  const programAddress = safeAddress(ix.programId, 'provider program address')
  const accounts = ix.accounts.map((account: any) => {
    if (typeof account?.isSigner !== 'boolean' || typeof account?.isWritable !== 'boolean')
      throw new SwapError('Swap provider returned invalid instruction accounts.')
    const role = account.isSigner
      ? account.isWritable
        ? AccountRole.WRITABLE_SIGNER
        : AccountRole.READONLY_SIGNER
      : account.isWritable
        ? AccountRole.WRITABLE
        : AccountRole.READONLY
    return { address: safeAddress(account.pubkey, 'instruction account'), role }
  })
  return { programAddress, accounts, data: Uint8Array.from(Buffer.from(ix.data, 'base64')) }
}

function providerInstructions(body: any) {
  const groups = [
    'computeBudgetInstructions',
    'setupInstructions',
    'otherInstructions',
    'addressesByLookupTableAddress',
  ]
  for (const key of groups.slice(0, 3))
    if (!Array.isArray(body[key] ?? [])) throw new SwapError('Swap provider returned an invalid instruction list.')
  if (
    !body.swapInstruction ||
    (body.cleanupInstruction != null && typeof body.cleanupInstruction !== 'object') ||
    (body.tipInstruction != null && typeof body.tipInstruction !== 'object')
  ) {
    throw new SwapError('Swap provider returned an incomplete route.')
  }
  const computeBudgetInstructions: ProviderInstruction[] = (body.computeBudgetInstructions ?? []).map(
    instructionFromApi,
  )
  const setupInstructions: ProviderInstruction[] = (body.setupInstructions ?? []).map(instructionFromApi)
  const swapInstruction = instructionFromApi(body.swapInstruction)
  const cleanupInstruction = body.cleanupInstruction == null ? null : instructionFromApi(body.cleanupInstruction)
  const otherInstructions: ProviderInstruction[] = (body.otherInstructions ?? []).map(instructionFromApi)
  const tipInstruction = body.tipInstruction == null ? null : instructionFromApi(body.tipInstruction)
  const raw = [
    ...computeBudgetInstructions,
    ...setupInstructions,
    swapInstruction,
    ...(cleanupInstruction ? [cleanupInstruction] : []),
    ...otherInstructions,
    ...(tipInstruction ? [tipInstruction] : []),
  ]
  if (raw.length > 80) throw new SwapError('Swap provider returned too many instructions.')
  const instructions = raw
  const tables = body.addressesByLookupTableAddress ?? {}
  if (typeof tables !== 'object' || Array.isArray(tables))
    throw new SwapError('Swap provider returned invalid address lookup tables.')
  const addressesByLookupTableAddress = Object.fromEntries(
    Object.entries(tables).map(([table, keys]) => {
      if (!Array.isArray(keys)) throw new SwapError('Swap provider returned invalid address lookup tables.')
      return [safeAddress(table, 'lookup table address'), keys.map((key) => safeAddress(key, 'lookup address'))]
    }),
  )
  return {
    instructions,
    computeBudgetInstructions,
    setupInstructions,
    swapInstruction,
    cleanupInstruction,
    otherInstructions,
    tipInstruction,
    addressesByLookupTableAddress,
  }
}

function routePrograms(routePlan: RouteLeg[], mapping: Record<string, readonly string[]>) {
  if (!Array.isArray(routePlan) || routePlan.length === 0 || routePlan.length > MAX_ROUTE_LEGS)
    throw new SwapError('Swap provider returned an invalid route.')
  const labels = new Set<string>()
  const ids = new Set<string>()
  const byLabel: Record<string, Set<string>> = {}
  for (const leg of routePlan) {
    const info = leg?.swapInfo
    if (typeof info?.label !== 'string' || !info.label.trim())
      throw new SwapError('Swap provider returned an unidentified DEX route.')
    labels.add(info.label)
    byLabel[info.label] ??= new Set()
    if (info.programId != null) {
      const id = safeAddress(info.programId, 'DEX program address')
      ids.add(id)
      byLabel[info.label].add(id)
    }
    const mapped = mapping?.[info.label]
    if (mapped != null) {
      if (!Array.isArray(mapped)) throw new SwapError('Invalid DEX program mapping.')
      for (const programId of mapped) {
        const id = safeAddress(programId, 'DEX program address')
        ids.add(id)
        byLabel[info.label].add(id)
      }
    }
  }
  return {
    labels: [...labels],
    ids: [...ids],
    byLabel: Object.fromEntries(Object.entries(byLabel).map(([label, values]) => [label, [...values]])),
  }
}

function verifiedBlockhash(body: any) {
  const value = body.blockhashWithMetadata
  if (value == null) return null
  if (
    !Array.isArray(value.blockhash) ||
    value.blockhash.length !== 32 ||
    value.blockhash.some(
      (byte: unknown) => !Number.isInteger(byte) || (byte as number) < 0 || (byte as number) > 255,
    ) ||
    !Number.isSafeInteger(value.lastValidBlockHeight) ||
    value.lastValidBlockHeight <= 0
  )
    throw new SwapError('Swap provider returned invalid blockhash metadata.')
  return {
    blockhash: getBase58Decoder().decode(Uint8Array.from(value.blockhash as number[])),
    lastValidBlockHeight: value.lastValidBlockHeight as number,
  }
}

function validateFee(
  body: any,
  {
    inputMint,
    outputMint,
    inputAmount,
    feeAccountMint,
    routePlan,
  }: {
    inputMint: string
    outputMint: string
    inputAmount: string
    feeAccountMint?: string | null
    routePlan: RouteLeg[]
  },
): { fee: SwapFee; providerReported: boolean } {
  if (!FEE_BPS) {
    // No fee: the route must spend the whole input and its output must be the reported output.
    const routeOutput = sumRouteAmount(routePlan, 'outAmount', outputMint)
    if (
      sumRouteAmount(routePlan, 'inAmount', inputMint) !== BigInt(inputAmount) ||
      routeOutput !== BigInt(positiveIntegerString(body.outAmount, 'provider output amount')) ||
      (body.platformFee != null && String(body.platformFee.amount ?? '0') !== '0')
    ) {
      throw new SwapError('Swap provider route takes a fee Nysa did not request.')
    }
    return {
      fee: {
        bps: 0,
        mint: null,
        basisMint: null,
        basisAmountBaseUnits: String(routeOutput),
        amountBaseUnits: '0',
        providerReported: false,
        routeDeltaVerified: true,
      },
      providerReported: false,
    }
  }
  const basisAmount =
    feeAccountMint === inputMint ? BigInt(inputAmount) : sumRouteAmount(routePlan, 'outAmount', outputMint)
  const expectedAmount = calculateSwapFeeBaseUnits(basisAmount, FEE_BPS)
  if (expectedAmount <= 0n) throw new SwapError('Swap amount is too small to collect the Nysa fee in base units.')

  const routeInput = sumRouteAmount(routePlan, 'inAmount', inputMint)
  const routeOutput = sumRouteAmount(routePlan, 'outAmount', outputMint)
  const input = BigInt(inputAmount)
  const reportedOutput = positiveIntegerString(body.outAmount, 'provider output amount')
  const routeDelta = feeAccountMint === inputMint ? input - routeInput : routeOutput - BigInt(reportedOutput)
  if (routeDelta !== expectedAmount)
    throw new SwapError('Swap provider route amounts do not match the expected Nysa fee.')
  if (feeAccountMint === inputMint && routeOutput !== BigInt(reportedOutput))
    throw new SwapError('Swap provider net output does not match the route output.')
  const fee = body.platformFee
  const providerMetadata = fee != null
  if (providerMetadata) {
    if (
      typeof fee !== 'object' ||
      fee.feeBps !== FEE_BPS ||
      fee.feeMint !== feeAccountMint ||
      positiveIntegerString(fee.amount, 'provider fee amount') !== String(expectedAmount)
    ) {
      throw new SwapError('Swap provider fee does not match Nysa’s fee policy or configured fee-account mint.')
    }
  }
  return {
    fee: {
      bps: FEE_BPS,
      mint: feeAccountMint!,
      basisMint: feeAccountMint!,
      basisAmountBaseUnits: String(basisAmount),
      amountBaseUnits: String(expectedAmount),
      providerReported: providerMetadata,
      routeDeltaVerified: true,
    },
    providerReported: providerMetadata,
  }
}

// V2's `platformFeeBps` and fee account are provider-native, so no separate Nysa SPL transfer is inserted. The
// result is executable only after fee-account ownership, simulated fee deltas and the approved program list pass.
type FeeAccount = { mint: string; authority: string; tokenProgram: string; initialized: boolean }
type BuildSwapInput = {
  inputMint: string
  outputMint: string
  inputAmountBaseUnits: string
  wallet: string
  feeAccount?: string | null // with a fee only
  feeAccountMint?: string | null
  slippageBps?: number
  providerApiKey?: string
  keylessRateLimiter?: (signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  apiBaseUrl?: string
  fetcher?: typeof fetch
  approvedPrograms?: Set<string>
  routeProgramIdsByLabel?: Record<string, readonly string[]>
  feeAccountAuthority?: string
  feeAccountVerifier?: ((feeAccount: string) => Promise<FeeAccount | null>) | null
  feeBalanceDeltaVerified?: boolean
  now?: () => number
}
export async function buildSwap(
  {
    inputMint,
    outputMint,
    inputAmountBaseUnits,
    wallet,
    feeAccount,
    feeAccountMint,
    slippageBps = MAX_SLIPPAGE_BPS,
    providerApiKey = process.env.JUPITER_API_KEY,
    keylessRateLimiter = waitForKeylessProvider,
    signal,
    apiBaseUrl = 'https://api.jup.ag',
    fetcher = fetch,
    approvedPrograms = APPROVED_PROGRAMS,
    routeProgramIdsByLabel = ROUTE_PROGRAM_IDS_BY_LABEL,
    feeAccountAuthority = process.env.SWAP_FEE_TREASURY_AUTHORITY,
    feeAccountVerifier = readFeeTokenAccount,
    feeBalanceDeltaVerified = false,
    now = Date.now,
  }: BuildSwapInput = {} as BuildSwapInput,
) {
  safeAddress(inputMint, 'input mint')
  safeAddress(outputMint, 'output mint')
  safeAddress(wallet, 'wallet address')
  if (FEE_BPS) safeAddress(feeAccount, 'fee account')
  if (inputMint === outputMint) throw new SwapError('Swap input and output mints must be different.')
  const supportedPair = MARKETS.some((market) =>
    market.pairs?.some(
      (pair) =>
        new Set([TOKENS[pair.collateral]?.mint, TOKENS[pair.liability]?.mint]).has(inputMint) &&
        new Set([TOKENS[pair.collateral]?.mint, TOKENS[pair.liability]?.mint]).has(outputMint),
    ),
  )
  if (!supportedPair) throw new SwapError('Unsupported swap mint pair.')
  if (FEE_BPS && feeAccountMint !== inputMint && feeAccountMint !== outputMint)
    throw new SwapError('Fee account mint must match the input or output mint.')
  const inputAmount = positiveIntegerString(inputAmountBaseUnits, 'input amount')
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS)
    throw new SwapError('Slippage exceeds Nysa’s 50-bps limit.')
  if (typeof fetcher !== 'function') throw new SwapError('Swap provider is not configured.')

  const endpoint = new URL('/swap/v2/build', apiBaseUrl)
  endpoint.search = new URLSearchParams({
    inputMint,
    outputMint,
    amount: inputAmount,
    taker: wallet,
    ...(FEE_BPS ? { platformFeeBps: String(FEE_BPS), feeAccount } : {}),
    slippageBps: String(slippageBps),
    transactionVersion: '0',
    // Only the reviewed DEXes: otherwise Jupiter may pick one (e.g. JupLend AMM for sUSDai) that the validator then refuses.
    dexes: Object.keys(routeProgramIdsByLabel).join(','),
  } as Record<string, string>).toString()
  const headers: Record<string, string> = providerApiKey ? { 'x-api-key': providerApiKey } : {}
  const timeoutSignal = AbortSignal.timeout(10_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let response: Response
  try {
    if (!providerApiKey) await keylessRateLimiter(requestSignal)
    response = await fetcher(endpoint, { headers, signal: requestSignal })
  } catch (error: any) {
    if (error?.code === 'KEYLESS_PROVIDER_BUSY') throw new SwapError('Swap provider is busy; try again shortly.')
    if (requestSignal.aborted) throw new SwapError('Swap provider request was cancelled or timed out.')
    throw new SwapError('Swap provider is temporarily unavailable.')
  }
  // Past what the reviewed DEXes hold (about 640K USDC into USDY), Jupiter answers 400: the amount, not an outage.
  if (response?.status === 400 && /liquidity|route/i.test((await response.json().catch(() => null))?.error))
    throw Object.assign(new SwapError('Not enough liquidity for this amount. Try a smaller one.'), { status: 400 })
  if (!response?.ok) throw new SwapError('Swap provider is temporarily unavailable.')
  let body: any // checked field by field below
  try {
    body = await response.json()
  } catch {
    throw new SwapError('Swap provider returned an invalid response.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new SwapError('Swap provider returned an invalid response.')
  if (body.inputMint !== inputMint || body.outputMint !== outputMint || body.inAmount !== inputAmount)
    throw new SwapError('Swap provider returned a mismatched mint or input amount.')
  if (body.swapMode && body.swapMode !== 'ExactIn')
    throw new SwapError('Swap provider returned an unsupported swap mode.')
  if (body.slippageBps != null && body.slippageBps !== slippageBps)
    throw new SwapError('Swap provider returned mismatched slippage settings.')

  const outAmount = positiveIntegerString(body.outAmount, 'provider output amount')
  const providerMinimumOutput = BigInt(positiveIntegerString(body.otherAmountThreshold, 'minimum output amount'))
  const slippageOutputNumerator = BigInt(outAmount) * BigInt(10_000 - slippageBps)
  const minimumOutput = slippageOutputNumerator / 10_000n
  const roundedMinimumOutput = (slippageOutputNumerator + 9_999n) / 10_000n
  if (
    providerMinimumOutput > BigInt(outAmount) ||
    (providerMinimumOutput !== minimumOutput && providerMinimumOutput !== roundedMinimumOutput)
  ) {
    throw new SwapError('Swap provider returned a minimum output inconsistent with encoded Jupiter slippage.')
  }
  const routePlan: RouteLeg[] = body.routePlan
  const fee = validateFee(body, { inputMint, outputMint, inputAmount, feeAccountMint, routePlan })
  const route = routePrograms(routePlan, routeProgramIdsByLabel)
  let feeAccountInfo: FeeAccount | null = null
  if (FEE_BPS && typeof feeAccountVerifier === 'function') {
    try {
      feeAccountInfo = await feeAccountVerifier(feeAccount!)
    } catch {
      feeAccountInfo = null
    }
  }
  if (
    feeAccountInfo &&
    (!TOKEN_PROGRAMS.has(String(feeAccountInfo.tokenProgram)) ||
      feeAccountInfo.initialized !== true ||
      feeAccountInfo.mint !== feeAccountMint ||
      (feeAccountAuthority && feeAccountInfo.authority !== feeAccountAuthority))
  ) {
    throw new SwapError('Configured fee account does not match its token mint or treasury authority.')
  }
  const feeAccountMintVerified =
    !FEE_BPS ||
    (!!feeAccountInfo &&
      feeAccountInfo.mint === feeAccountMint &&
      !!feeAccountAuthority &&
      feeAccountInfo.authority === feeAccountAuthority &&
      feeAccountInfo.initialized === true &&
      TOKEN_PROGRAMS.has(String(feeAccountInfo.tokenProgram)))
  const provider = providerInstructions(body)
  const { instructions, addressesByLookupTableAddress } = provider
  const programIds = [...new Set([...instructions.map((ix) => String(ix.programAddress)), ...route.ids])]
  const programPolicy = evaluateProgramPolicy(programIds, route.labels, route.byLabel, approvedPrograms)
  const impact = Number(body.priceImpactPct)
  if (!Number.isFinite(impact) || impact < 0 || impact > 1)
    throw new SwapError('Swap provider returned an invalid price impact.')
  const builtAt = now()
  if (!Number.isFinite(builtAt)) throw new SwapError('Invalid quote timestamp.')
  const blockhashWithMetadata = verifiedBlockhash(body)
  const feeVerified = fee.fee.routeDeltaVerified && feeAccountMintVerified && feeBalanceDeltaVerified
  const executable = feeVerified && programPolicy.approved
  return {
    provider: 'jupiter-v2-build',
    providerVersion: 'swap-v2-build',
    quoteAt: builtAt,
    inputMint,
    outputMint,
    inputAmountBaseUnits: inputAmount,
    outputAmountBaseUnits: outAmount,
    minimumOutputBaseUnits: String(minimumOutput),
    slippageBps,
    priceImpactPct: impact * 100,
    fee: fee.fee,
    feeAccount: FEE_BPS ? feeAccount : null,
    feeAccountMint: FEE_BPS ? feeAccountMint : null,
    feeVerified,
    feeAccountMintVerified,
    feeBalanceDeltaVerified,
    feeVerificationReason: feeVerificationReason(feeAccountMintVerified, feeBalanceDeltaVerified, fee.providerReported),
    routePlan,
    routeProgramIds: route.ids,
    routeLabels: route.labels,
    routeProgramIdsByLabel: route.byLabel,
    programIds,
    programPolicy,
    swapInstructionProgramId: String(provider.swapInstruction.programAddress),
    computeBudgetInstructions: provider.computeBudgetInstructions,
    setupInstructions: provider.setupInstructions,
    swapInstruction: provider.swapInstruction,
    cleanupInstruction: provider.cleanupInstruction,
    otherInstructions: provider.otherInstructions,
    tipInstruction: provider.tipInstruction,
    executable,
    instructions,
    addressesByLookupTableAddress,
    blockhashWithMetadata,
  }
}

function feeVerificationReason(mintVerified: boolean, balanceDeltaVerified: boolean, providerReported: boolean) {
  if (!mintVerified) return 'Configured fee-account mint has not been verified from the token account.'
  if (!balanceDeltaVerified) return 'Atomic fee-account balance delta has not been verified by transaction simulation.'
  if (providerReported) return null
  return 'Jupiter V2 Build omits normalized fee metadata; the amount is derived from its route input/output delta and checked against the simulated fee-account balance.'
}
