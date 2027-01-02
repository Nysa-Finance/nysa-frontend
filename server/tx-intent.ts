import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isAddress,
  type ReadonlyUint8Array,
} from '@solana/kit'

const MAX_ENTRIES = 10_000
const MAX_MESSAGE_BYTES = 1232
const clone = <T>(value: T): T => structuredClone(value)

// What an intent remembers about the transaction it authorizes: each kind has its own fields, checked below.
type Metadata = Record<string, any> | null
type IntentInput = { wallet?: string; messageBytes?: ReadonlyUint8Array; metadata?: Metadata; expiresAt?: number }
export type Intent = { id: string; wallet: string; expiresAt: number; metadata: Metadata }
export type IntentStore = {
  issue(input?: IntentInput): Intent
  assertAndConsume(id: string, wallet: string, messageBytes: ReadonlyUint8Array): Intent
  size(): number
}
// `metadata` is the intent's: loop setups are matched more loosely than loops.
type MessageMatcher = (original: ReadonlyUint8Array, candidate: ReadonlyUint8Array, metadata: any) => boolean
type StoreOptions = {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
  idFactory?: () => string
  messageMatcher?: MessageMatcher | null
}

// A decoded transaction message. Some kit versions name the lookup indexes differently.
type Lookup = {
  lookupTableAddress: string
  writableIndexes?: readonly number[]
  writableIndices?: readonly number[]
  readonlyIndexes?: readonly number[]
  readableIndices?: readonly number[]
}
type Instruction = { programAddressIndex: number; accountIndices?: readonly number[]; data?: unknown }
type Message = {
  header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number }
  staticAccounts: readonly string[]
  addressTableLookups?: readonly Lookup[]
}

export class TransactionIntentError extends Error {}

const LENDING_BUILD_ACTIONS = new Set([
  'deposit',
  'withdraw',
  'borrow',
  'repay',
  'claim',
  'liquidate',
  'vault-deposit',
  'vault-withdraw',
])
const LIGHTHOUSE_PROGRAM_ID = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'
// Borsh variants from Lighthouse programs/lighthouse/src/instruction.rs. 0 and 1 are MemoryWrite/MemoryClose;
// only assertion variants with explicit account lists are admitted. Variant 15 (AssertSysvarClock) is accountless,
// so it is deliberately outside the wallet guard allowance.
const LIGHTHOUSE_ASSERTION_ACCOUNT_COUNTS = new Map([
  [2, 1],
  [3, 1],
  [4, 2],
  [5, 1],
  [6, 1],
  [7, 1],
  [8, 1],
  [9, 1],
  [10, 1],
  [11, 1],
  [12, 1],
  [13, 1],
  [14, 1],
  [16, 3],
  [17, 1],
])

const BORROWER_FLOW_ACTIONS = new Map([
  ['acquire-supply:supply', 'deposit'],
  ['withdraw-sell:withdraw', 'withdraw'],
])

function validateBorrowerFlowMetadata(metadata: Metadata | undefined) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || metadata.kind !== 'borrower-flow') {
    throw new TransactionIntentError('Invalid borrower flow transaction intent metadata.')
  }
  const expectedAction = BORROWER_FLOW_ACTIONS.get(`${metadata.flow}:${metadata.stage}`)
  if (!expectedAction || metadata.action !== expectedAction) {
    throw new TransactionIntentError('Borrower flow stage does not match its Kamino action.')
  }
  if (
    typeof metadata.marketId !== 'string' ||
    !metadata.marketId.trim() ||
    typeof metadata.tokenId !== 'string' ||
    !metadata.tokenId.trim()
  ) {
    throw new TransactionIntentError('Borrower flow intent requires a market and token.')
  }
  if (
    metadata.amountBaseUnits != null &&
    (typeof metadata.amountBaseUnits !== 'string' ||
      !/^\d+$/.test(metadata.amountBaseUnits) ||
      BigInt(metadata.amountBaseUnits) <= 0n)
  ) {
    throw new TransactionIntentError('Invalid borrower flow amount.')
  }
}

function messageDigest(messageBytes: unknown) {
  if (!(messageBytes instanceof Uint8Array) || messageBytes.length === 0 || messageBytes.length > MAX_MESSAGE_BYTES) {
    throw new TransactionIntentError('Invalid transaction message bytes.')
  }
  return createHash('sha256').update(messageBytes).digest()
}

// A wallet may refresh only the recent blockhash of the non-economic Kamino metadata setup message.
export function loopSetupMessageMatchesIgnoringBlockhash(
  expectedBytes: ReadonlyUint8Array,
  candidateBytes: ReadonlyUint8Array,
  metadata: Metadata,
) {
  // Loop open/close: only Phantom's appended read-only Lighthouse assertions, as for swaps. Appended, they leave the
  // flash loan's instruction indexes alone.
  if (metadata?.kind !== 'loop-setup') return messageMatchesWithLighthouse(expectedBytes, candidateBytes)
  if (messageMatchesWithLighthouse(expectedBytes, candidateBytes, { ignoreLifetimeToken: true })) return true
  try {
    const decode = getCompiledTransactionMessageDecoder()
    const expected = decode.decode(expectedBytes)
    const candidate = decode.decode(candidateBytes)
    const accountKeys = (message: Message) => message.staticAccounts.map(String)
    const lookups = (message: Message) =>
      (message.addressTableLookups ?? []).map((item) => ({
        address: String(item.lookupTableAddress),
        writable: [...(item.writableIndexes ?? item.writableIndices ?? [])],
        readonly: [...(item.readonlyIndexes ?? item.readableIndices ?? [])],
      }))
    const instructions = (message: { instructions?: readonly Instruction[] }) =>
      (message.instructions ?? []).map((item) => ({
        programIndex: item.programAddressIndex,
        accounts: [...(item.accountIndices ?? [])],
        data: Buffer.from((item.data as Uint8Array) ?? []).toString('hex'),
      }))
    return (
      expected.version === candidate.version &&
      JSON.stringify(expected.header) === JSON.stringify(candidate.header) &&
      JSON.stringify(accountKeys(expected)) === JSON.stringify(accountKeys(candidate)) &&
      JSON.stringify(lookups(expected)) === JSON.stringify(lookups(candidate)) &&
      JSON.stringify(instructions(expected)) === JSON.stringify(instructions(candidate))
    )
  } catch {
    return false
  }
}

function sameBytes(left: unknown, right: unknown) {
  return (
    left instanceof Uint8Array &&
    right instanceof Uint8Array &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function lookupTables(message: Message) {
  return (message.addressTableLookups ?? []).map((lookup) => ({
    address: String(lookup.lookupTableAddress),
    writable: [...(lookup.writableIndexes ?? lookup.writableIndices ?? [])],
    readonly: [...(lookup.readonlyIndexes ?? lookup.readableIndices ?? [])],
  }))
}

// Wallets recompile lookups too (Phantom reorders a table's indexes): compare each table's writable and readonly index sets.
const sortedLookupTables = (message: Message) =>
  lookupTables(message)
    .map((t) => ({
      ...t,
      writable: [...t.writable].sort((a, b) => a - b),
      readonly: [...t.readonly].sort((a, b) => a - b),
    }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))

function validStaticRoles(message: Message) {
  const { staticAccounts, header } = message
  const { numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts } = header
  if (
    ![numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts].every(Number.isSafeInteger) ||
    numSignerAccounts < 0 ||
    numReadonlySignerAccounts < 0 ||
    numReadonlyNonSignerAccounts < 0 ||
    numReadonlySignerAccounts > numSignerAccounts ||
    numSignerAccounts > staticAccounts.length ||
    numReadonlyNonSignerAccounts > staticAccounts.length - numSignerAccounts
  )
    return null
  const writableSignerEnd = numSignerAccounts - numReadonlySignerAccounts
  const writableNonSignerEnd = staticAccounts.length - numReadonlyNonSignerAccounts
  // A message lists its accounts in this order: writable signers, readonly signers, writable, readonly.
  const role = (index: number) => {
    if (index < writableSignerEnd) return 'writable-signer'
    if (index < numSignerAccounts) return 'readonly-signer'
    if (index < writableNonSignerEnd) return 'writable'
    return 'readonly'
  }
  return new Map(staticAccounts.map((account, index) => [String(account), role(index)]))
}

function loadedAccountKeys(message: Message) {
  const lookups = lookupTables(message)
  const writable: string[] = []
  const readonly: string[] = []
  for (const lookup of lookups) {
    for (const index of lookup.writable) writable.push(`lookup:${lookup.address}:${index}`)
  }
  for (const lookup of lookups) {
    for (const index of lookup.readonly) readonly.push(`lookup:${lookup.address}:${index}`)
  }
  return [...writable, ...readonly]
}

function messageAccountKeys(message: Message) {
  return [...message.staticAccounts.map((key) => `static:${String(key)}`), ...loadedAccountKeys(message)]
}

function instructionMatches(left: Instruction, leftKeys: string[], right: Instruction, rightKeys: string[]) {
  const leftProgram = leftKeys[left.programAddressIndex]
  const rightProgram = rightKeys[right.programAddressIndex]
  const leftAccounts = left.accountIndices ?? []
  const rightAccounts = right.accountIndices ?? []
  return (
    !!leftProgram &&
    leftProgram === rightProgram &&
    leftAccounts.length === rightAccounts.length &&
    leftAccounts.every(
      (index, position) => !!leftKeys[index] && leftKeys[index] === rightKeys[rightAccounts[position]],
    ) &&
    sameBytes(left.data, right.data)
  )
}

function isReadOnlyLighthouseAssertion(instruction: Instruction, accountKeys: string[]) {
  const data = instruction.data
  // data[0] is the variant; the log level that follows only changes what the assertion logs (Phantom uses 4).
  if (!(data instanceof Uint8Array) || data.length < 3) return false
  const expectedAccounts = LIGHTHOUSE_ASSERTION_ACCOUNT_COUNTS.get(data[0])
  const accountIndices = instruction.accountIndices ?? []
  return (
    expectedAccounts != null &&
    accountIndices.length === expectedAccounts &&
    accountIndices.every((index) => Number.isSafeInteger(index) && !!accountKeys[index])
  )
}

// Phantom appends Lighthouse guard instructions when signing: only appended read-only assertions are allowed.
export function messageMatchesWithLighthouse(
  originalBytes: ReadonlyUint8Array,
  candidateBytes: ReadonlyUint8Array,
  { ignoreLifetimeToken = false }: { ignoreLifetimeToken?: boolean } = {},
) {
  let original, candidate
  try {
    const decode = getCompiledTransactionMessageDecoder().decode
    original = decode(originalBytes)
    candidate = decode(candidateBytes)
  } catch {
    return false
  }
  if (
    original.version !== candidate.version ||
    (!ignoreLifetimeToken && original.lifetimeToken !== candidate.lifetimeToken) ||
    original.staticAccounts[0] !== candidate.staticAccounts[0] ||
    JSON.stringify(sortedLookupTables(original)) !== JSON.stringify(sortedLookupTables(candidate))
  )
    return false
  const originalHeader = original.header
  const candidateHeader = candidate.header
  if (
    candidateHeader.numSignerAccounts !== originalHeader.numSignerAccounts ||
    candidateHeader.numReadonlySignerAccounts !== originalHeader.numReadonlySignerAccounts
  )
    return false

  const originalStatic = original.staticAccounts.map(String)
  const candidateStatic = candidate.staticAccounts.map(String)
  if (
    new Set(originalStatic).size !== originalStatic.length ||
    new Set(candidateStatic).size !== candidateStatic.length
  )
    return false
  const originalStaticSet = new Set(originalStatic)
  const addedStatic = candidateStatic.filter((account) => !originalStaticSet.has(account))
  if (addedStatic.length > 1 || addedStatic.some((account) => account !== LIGHTHOUSE_PROGRAM_ID)) return false
  // Wallets recompile the message, which can reorder static keys (Phantom does); instructions are compared by address
  // and every account must keep its role below, so only the set of keys must match.
  if (candidateStatic.length !== originalStatic.length + addedStatic.length) return false
  if (candidateHeader.numReadonlyNonSignerAccounts !== originalHeader.numReadonlyNonSignerAccounts + addedStatic.length)
    return false

  const originalRoles = validStaticRoles(original)
  const candidateRoles = validStaticRoles(candidate)
  if (!originalRoles || !candidateRoles) return false
  for (const [account, role] of originalRoles) if (candidateRoles.get(account) !== role) return false
  for (const account of addedStatic) if (candidateRoles.get(account) !== 'readonly') return false

  if (candidate.instructions.length < original.instructions.length) return false
  const originalKeys = messageAccountKeys(original)
  const candidateKeys = messageAccountKeys(candidate)
  for (let index = 0; index < original.instructions.length; index++) {
    if (!instructionMatches(original.instructions[index], originalKeys, candidate.instructions[index], candidateKeys))
      return false
  }
  const appendedInstructions = candidate.instructions.slice(original.instructions.length)
  if (
    !appendedInstructions.length ||
    appendedInstructions.some(
      (instruction) =>
        candidate.staticAccounts[instruction.programAddressIndex] !== LIGHTHOUSE_PROGRAM_ID ||
        !isReadOnlyLighthouseAssertion(instruction, candidateKeys),
    )
  )
    return false
  return true
}

export function transactionMessageBytesFromBase64(transactionBase64: unknown) {
  if (typeof transactionBase64 !== 'string' || !transactionBase64 || transactionBase64.length > 100_000) {
    throw new TransactionIntentError('Invalid built transaction.')
  }
  try {
    const transaction = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(transactionBase64, 'base64')))
    messageDigest(transaction.messageBytes)
    return transaction.messageBytes
  } catch (error) {
    if (error instanceof TransactionIntentError) throw error
    throw new TransactionIntentError('Invalid built transaction.')
  }
}

function validateLendingBuildMetadata(metadata: Metadata | undefined) {
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    metadata.kind !== 'lending-build' ||
    !LENDING_BUILD_ACTIONS.has(metadata.action)
  ) {
    throw new TransactionIntentError('Invalid lending build intent metadata.')
  }
  if (metadata.flow == null && metadata.stage == null) return
  const expectedAction = BORROWER_FLOW_ACTIONS.get(`${metadata.flow}:${metadata.stage}`)
  if (
    !expectedAction ||
    metadata.action !== expectedAction ||
    metadata.marketId !== 'sol-usdy-usdc' ||
    metadata.tokenId !== 'svm-usdy'
  ) {
    throw new TransactionIntentError('Borrower flow stage does not match its Kamino action or configured market token.')
  }
  if (
    metadata.flowAmountBaseUnits != null &&
    (typeof metadata.flowAmountBaseUnits !== 'string' ||
      !/^\d+$/.test(metadata.flowAmountBaseUnits) ||
      BigInt(metadata.flowAmountBaseUnits) <= 0n)
  ) {
    throw new TransactionIntentError('Invalid borrower flow amount.')
  }
}

// For the log: only public message structure (accounts, programs, data).
function messageSummary(bytes: ReadonlyUint8Array) {
  try {
    const message = getCompiledTransactionMessageDecoder().decode(bytes)
    const keys = message.staticAccounts.map(String)
    return {
      blockhash: String(message.lifetimeToken),
      header: message.header,
      staticAccounts: keys,
      lookups: lookupTables(message).map((t) => `${t.address} w[${t.writable}] r[${t.readonly}]`),
      instructions: message.instructions.map(
        (ix) =>
          `${keys[ix.programAddressIndex] ?? `#${ix.programAddressIndex}`} accts[${(ix.accountIndices ?? []).join(',')}] data ${Buffer.from(ix.data ?? []).toString('hex')}`,
      ),
    }
  } catch {
    return 'undecodable'
  }
}

export function createSwapIntentStore({
  ttlMs = 15_000,
  maxEntries = MAX_ENTRIES,
  now = Date.now,
  idFactory = randomUUID,
  messageMatcher = null,
}: StoreOptions = {}): IntentStore {
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0 ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries <= 0 ||
    typeof now !== 'function' ||
    typeof idFactory !== 'function' ||
    (messageMatcher != null && typeof messageMatcher !== 'function')
  )
    throw new TypeError('Invalid transaction intent store settings.')
  const intents = new Map<string, Intent & { digest: Buffer; messageBytes: ReadonlyUint8Array | null }>()
  function prune(at: number) {
    for (const [id, intent] of intents) if (at >= intent.expiresAt) intents.delete(id)
  }
  return {
    issue({ wallet, messageBytes, metadata = null, expiresAt = Infinity }: IntentInput = {}) {
      const at = now()
      if (!Number.isFinite(at)) throw new TransactionIntentError('Invalid transaction intent clock.')
      if (typeof wallet !== 'string' || !isAddress(wallet))
        throw new TransactionIntentError('Invalid wallet for transaction intent.')
      if (expiresAt !== Infinity && (!Number.isFinite(expiresAt) || expiresAt <= at))
        throw new TransactionIntentError('Transaction intent quote has expired.')
      const digest = messageDigest(messageBytes)
      let safeMetadata: Metadata
      try {
        safeMetadata = clone(metadata)
      } catch {
        throw new TransactionIntentError('Invalid transaction intent metadata.')
      }
      if (safeMetadata != null && (typeof safeMetadata !== 'object' || Array.isArray(safeMetadata))) {
        throw new TransactionIntentError('Invalid transaction intent metadata.')
      }
      prune(at)
      while (intents.size >= maxEntries) intents.delete(intents.keys().next().value!)
      const id = idFactory()
      if (typeof id !== 'string' || !id || intents.has(id))
        throw new TransactionIntentError('Could not create a unique transaction intent.')
      const record = {
        id,
        wallet,
        digest,
        messageBytes: messageMatcher ? Uint8Array.from(messageBytes!) : null,
        expiresAt: Math.min(at + ttlMs, expiresAt),
        metadata: safeMetadata,
      }
      intents.set(id, record)
      return { id, wallet, expiresAt: record.expiresAt, metadata: clone(safeMetadata) }
    },
    assertAndConsume(id, wallet, messageBytes) {
      const at = now()
      if (!Number.isFinite(at)) throw new TransactionIntentError('Invalid transaction intent clock.')
      const intent = intents.get(id)
      if (!intent) throw new TransactionIntentError('Unknown or already used transaction intent.')
      if (at >= intent.expiresAt) {
        intents.delete(id)
        prune(at)
        throw new TransactionIntentError('Transaction intent expired.')
      }
      prune(at)
      if (wallet !== intent.wallet) throw new TransactionIntentError('Transaction intent wallet does not match.')
      const digest = messageDigest(messageBytes)
      const exactMatch = digest.length === intent.digest.length && timingSafeEqual(digest, intent.digest)
      let normalizedMatch = false
      if (!exactMatch && messageMatcher) {
        try {
          normalizedMatch = messageMatcher(intent.messageBytes!, messageBytes, intent.metadata) === true
        } catch {
          normalizedMatch = false
        }
      }
      if (!exactMatch && !normalizedMatch) {
        if (intent.messageBytes)
          console.warn(
            '[intent] signed message differs',
            JSON.stringify({ built: messageSummary(intent.messageBytes), signed: messageSummary(messageBytes) }),
          )
        throw new TransactionIntentError('Signed transaction changed after authorization.')
      }
      intents.delete(id)
      return { id: intent.id, wallet: intent.wallet, expiresAt: intent.expiresAt, metadata: clone(intent.metadata) }
    },
    size() {
      const at = now()
      if (!Number.isFinite(at)) throw new TransactionIntentError('Invalid transaction intent clock.')
      prune(at)
      return intents.size
    },
  }
}

export function createLendingTransactionIntentStore(options: StoreOptions = {}): IntentStore {
  const store = createSwapIntentStore({ ...options, messageMatcher: messageMatchesWithLighthouse })
  return {
    issue(input: IntentInput = {}) {
      validateLendingBuildMetadata(input.metadata)
      return store.issue(input)
    },
    assertAndConsume(id, wallet, messageBytes) {
      const intent = store.assertAndConsume(id, wallet, messageBytes)
      validateLendingBuildMetadata(intent.metadata)
      return intent
    },
    size() {
      return store.size()
    },
  }
}

export function createBorrowerFlowIntentStore(options: StoreOptions = {}): IntentStore {
  const store = createSwapIntentStore(options)
  return {
    issue(input: IntentInput = {}) {
      validateBorrowerFlowMetadata(input.metadata)
      return store.issue(input)
    },
    assertAndConsume(id, wallet, messageBytes) {
      const intent = store.assertAndConsume(id, wallet, messageBytes)
      validateBorrowerFlowMetadata(intent.metadata)
      return intent
    },
    size() {
      return store.size()
    },
  }
}
