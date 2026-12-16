import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { getCompiledTransactionMessageDecoder, getTransactionDecoder, isAddress } from '@solana/kit'

const MAX_ENTRIES = 10_000
const MAX_MESSAGE_BYTES = 1232
const clone = (value) => structuredClone(value)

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

function validateBorrowerFlowMetadata(metadata) {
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

function messageDigest(messageBytes) {
  if (!(messageBytes instanceof Uint8Array) || messageBytes.length === 0 || messageBytes.length > MAX_MESSAGE_BYTES) {
    throw new TransactionIntentError('Invalid transaction message bytes.')
  }
  return createHash('sha256').update(messageBytes).digest()
}

// A wallet may refresh only the recent blockhash of the non-economic Kamino metadata setup message.
export function loopSetupMessageMatchesIgnoringBlockhash(expectedBytes, candidateBytes, metadata) {
  // Loop open/close: only Phantom's appended read-only Lighthouse assertions, as for swaps. Appended, they leave the
  // flash loan's instruction indexes alone.
  if (metadata?.kind !== 'loop-setup') return messageMatchesWithLighthouse(expectedBytes, candidateBytes)
  if (messageMatchesWithLighthouse(expectedBytes, candidateBytes, { ignoreLifetimeToken: true })) return true
  try {
    const decode = getCompiledTransactionMessageDecoder()
    const expected = decode.decode(expectedBytes)
    const candidate = decode.decode(candidateBytes)
    const accountKeys = (message) => message.staticAccounts.map(String)
    const lookups = (message) =>
      (message.addressTableLookups ?? []).map((item) => ({
        address: String(item.lookupTableAddress),
        writable: [...(item.writableIndexes ?? item.writableIndices ?? [])],
        readonly: [...(item.readonlyIndexes ?? item.readableIndices ?? [])],
      }))
    const instructions = (message) =>
      (message.instructions ?? []).map((item) => ({
        programIndex: item.programAddressIndex,
        accounts: [...(item.accountIndices ?? [])],
        data: Buffer.from(item.data ?? []).toString('hex'),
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

function sameBytes(left, right) {
  return (
    left instanceof Uint8Array &&
    right instanceof Uint8Array &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function lookupTables(message) {
  return (message.addressTableLookups ?? []).map((lookup) => ({
    address: String(lookup.lookupTableAddress),
    writable: [...(lookup.writableIndexes ?? lookup.writableIndices ?? [])],
    readonly: [...(lookup.readonlyIndexes ?? lookup.readableIndices ?? [])],
  }))
}

// Wallets recompile lookups too (Phantom reorders a table's indexes): compare each table's writable and readonly index sets.
const sortedLookupTables = (message) =>
  lookupTables(message)
    .map((t) => ({
      ...t,
      writable: [...t.writable].sort((a, b) => a - b),
      readonly: [...t.readonly].sort((a, b) => a - b),
    }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))

function validStaticRoles(message) {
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
  const role = (index) => {
    if (index < writableSignerEnd) return 'writable-signer'
    if (index < numSignerAccounts) return 'readonly-signer'
    if (index < writableNonSignerEnd) return 'writable'
    return 'readonly'
  }
  return new Map(staticAccounts.map((account, index) => [String(account), role(index)]))
}

function loadedAccountKeys(message) {
  const lookups = lookupTables(message)
  const writable = []
  const readonly = []
  for (const lookup of lookups) {
    for (const index of lookup.writable) writable.push(`lookup:${lookup.address}:${index}`)
  }
  for (const lookup of lookups) {
    for (const index of lookup.readonly) readonly.push(`lookup:${lookup.address}:${index}`)
  }
  return [...writable, ...readonly]
}

function messageAccountKeys(message) {
  return [...message.staticAccounts.map((key) => `static:${String(key)}`), ...loadedAccountKeys(message)]
}

function instructionMatches(left, leftKeys, right, rightKeys) {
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

function isReadOnlyLighthouseAssertion(instruction, accountKeys) {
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
export function messageMatchesWithLighthouse(originalBytes, candidateBytes, { ignoreLifetimeToken = false } = {}) {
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

export function transactionMessageBytesFromBase64(transactionBase64) {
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

function validateLendingBuildMetadata(metadata) {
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
function messageSummary(bytes) {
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
} = {}) {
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
  const intents = new Map()
  function prune(at) {
    for (const [id, intent] of intents) if (at >= intent.expiresAt) intents.delete(id)
  }
  return {
    issue({ wallet, messageBytes, metadata = null, expiresAt = Infinity } = {}) {
      const at = now()
      if (!Number.isFinite(at)) throw new TransactionIntentError('Invalid transaction intent clock.')
      if (typeof wallet !== 'string' || !isAddress(wallet))
        throw new TransactionIntentError('Invalid wallet for transaction intent.')
      if (expiresAt !== Infinity && (!Number.isFinite(expiresAt) || expiresAt <= at))
        throw new TransactionIntentError('Transaction intent quote has expired.')
      const digest = messageDigest(messageBytes)
      let safeMetadata
      try {
        safeMetadata = clone(metadata)
      } catch {
        throw new TransactionIntentError('Invalid transaction intent metadata.')
      }
      if (safeMetadata != null && (typeof safeMetadata !== 'object' || Array.isArray(safeMetadata))) {
        throw new TransactionIntentError('Invalid transaction intent metadata.')
      }
      prune(at)
      while (intents.size >= maxEntries) intents.delete(intents.keys().next().value)
      const id = idFactory()
      if (typeof id !== 'string' || !id || intents.has(id))
        throw new TransactionIntentError('Could not create a unique transaction intent.')
      const record = {
        id,
        wallet,
        digest,
        messageBytes: messageMatcher ? Uint8Array.from(messageBytes) : null,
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
          normalizedMatch = messageMatcher(intent.messageBytes, messageBytes, intent.metadata) === true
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
    // Drops an unused intent (a Get nOPAL fee whose mint failed): it can no longer be consumed.
    discard(id) {
      return intents.delete(id)
    },
    // Reads an unexpired intent without consuming it; null when unknown or expired.
    peek(id) {
      const intent = intents.get(id)
      if (!intent || now() >= intent.expiresAt) return null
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

export function createLendingTransactionIntentStore(options = {}) {
  const store = createSwapIntentStore({ ...options, messageMatcher: messageMatchesWithLighthouse })
  return {
    issue(input = {}) {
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

export function createBorrowerFlowIntentStore(options = {}) {
  const store = createSwapIntentStore(options)
  return {
    issue(input = {}) {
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

// Get nOPAL (Plume's mint and Nysa's fee transfer, D6): the two intents of one group, bound to their own digests.
// nOPAL rounds (Phase 5, D3, D10) use the same store: 'nopal-round' is the Kamino round transaction, 'plume-mint' the
// mint of a round. The unwind (Phase 6) adds the two Plume redemptions: 'plume-redeem' (instant) and 'plume-async-redeem'
// (standard). Each relays under its own kind only (relay.js).
const PLUME_INTENT_KINDS = new Set(['plume-mint', 'nysa-fee', 'nopal-round', 'plume-redeem', 'plume-async-redeem'])
function validatePlumeMetadata(metadata) {
  if (
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !PLUME_INTENT_KINDS.has(metadata.kind) ||
    typeof metadata.groupId !== 'string' ||
    !metadata.groupId
  ) {
    throw new TransactionIntentError('Invalid Plume transaction intent metadata.')
  }
  if (
    typeof metadata.amountBaseUnits !== 'string' ||
    !/^\d+$/.test(metadata.amountBaseUnits) ||
    BigInt(metadata.amountBaseUnits) <= 0n
  ) {
    throw new TransactionIntentError('Invalid Plume transaction amount.')
  }
}

// ttlMs is the longest a Plume intent can live (LOOP_PREVIEW_TTL_MS, the two-prompt case); each issue passes its own
// expiresAt (45 s for one prompt, LOOP_SIGNING_WINDOW_MS, D10), which can only shorten it.
export function createPlumeIntentStore(options = {}) {
  const store = createSwapIntentStore({ ...options, messageMatcher: messageMatchesWithLighthouse })
  return {
    issue(input = {}) {
      validatePlumeMetadata(input.metadata)
      return store.issue(input)
    },
    assertAndConsume(id, wallet, messageBytes) {
      const intent = store.assertAndConsume(id, wallet, messageBytes)
      validatePlumeMetadata(intent.metadata)
      return intent
    },
    discard(id) {
      return store.discard(id)
    },
    // The intent's metadata, without consuming it (the step check runs before the relay).
    peek(id) {
      return store.peek(id)
    },
    size() {
      return store.size()
    },
  }
}
