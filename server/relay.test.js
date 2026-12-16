import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import {
  address,
  AccountRole,
  generateKeyPairSigner,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  compileTransaction,
  partiallySignTransaction,
  getBase64EncodedWireTransaction,
  getAddressEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
} from '@solana/kit'
import { PROGRAM_ID as KLEND } from '@kamino-finance/klend-sdk'
import { createLendingTransactionIntentStore, createSwapIntentStore } from './tx-intent.js'

const require = createRequire(import.meta.url)
const { FARMS_PROGRAM_ADDRESS } = require('@kamino-finance/farms-sdk')

// Well-known program ids, written out: @solana-program/* are not direct dependencies of this repo.
const TOKEN_PROGRAM_ADDRESS = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const ASSOCIATED_TOKEN_PROGRAM_ADDRESS = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const SYSTEM_PROGRAM_ADDRESS = '11111111111111111111111111111111'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'nysa-relay-'))
const [user, sanctioned, other] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
])
const entry = (addr) => `<id><idType>Digital Currency Address - SOL</idType><idNumber>${addr}</idNumber></id>`
const sdn = [entry(sanctioned.address), ...Array.from({ length: 150 }, (_, i) => entry(`Filler${i}`))].join('\n')
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => `<sdnList>${sdn}</sdnList>` })
const { refreshSanctions } = await import('./screening.js')
await refreshSanctions()
const { RELAY_PROGRAMS, noteBuilt, noteRelayed, relayRefusal, confirmedHere } = await import('./relay.js')

// The allow-list matches the SDKs' program ids (Compute Budget and Lighthouse were checked on mainnet: executable).
for (const id of [
  KLEND,
  FARMS_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
])
  assert.ok(RELAY_PROGRAMS.has(String(id)), String(id))
assert.equal(RELAY_PROGRAMS.size, 8)
assert.ok(RELAY_PROGRAMS.has('KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd')) // Earn vaults

const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95',
  MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
const ix = (program, signers = []) => ({
  programAddress: address(program),
  data: new Uint8Array([1]),
  accounts: signers.map((s) => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })),
})
async function signed(payer, ixs, signWith = [payer]) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer.address, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0n },
        m,
      ),
    (m) => appendTransactionMessageInstructions(ixs, m),
  )
  return getBase64EncodedWireTransaction(
    await partiallySignTransaction(
      signWith.map((s) => s.keyPair),
      compileTransaction(msg),
    ),
  )
}
const lending = [
  ix('ComputeBudget111111111111111111111111111111'),
  ix('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
  ix(String(KLEND)),
]

// Only for a wallet that just had a transaction built here.
const ok = await signed(user, lending)
assert.equal(await relayRefusal(ok, user.address), 'Unknown transaction, please try again')
noteBuilt(user.address)
assert.equal(await relayRefusal(ok, user.address), null)
// A guard instruction added by the wallet is fine.
assert.equal(await relayRefusal(await signed(user, [...lending, ix(LIGHTHOUSE)]), user.address), null)

// Optional borrower steps and ordinary transactions require exact-message authorization at the relay endpoint.
const borrowerIntentStore = createLendingTransactionIntentStore()
const borrowerTx = await signed(user, lending)
const borrowerMessageBytes = getTransactionDecoder().decode(
  Uint8Array.from(Buffer.from(borrowerTx, 'base64')),
).messageBytes
const borrowerIntent = borrowerIntentStore.issue({
  wallet: user.address,
  messageBytes: borrowerMessageBytes,
  metadata: {
    kind: 'lending-build',
    flow: 'acquire-supply',
    stage: 'supply',
    action: 'deposit',
    marketId: 'sol-usdy-usdc',
    tokenId: 'svm-usdy',
    flowAmountBaseUnits: '25000000',
  },
})
noteBuilt(user.address)
assert.match(
  await relayRefusal(borrowerTx, user.address, { intentStore: borrowerIntentStore, requireIntent: true }),
  /exact transaction intent is required/i,
  'the relay endpoint cannot use a legacy transaction without its exact intent',
)
assert.match(
  await relayRefusal(borrowerTx, user.address, {
    intentStore: borrowerIntentStore,
    intentId: 'other-intent',
    requireIntent: true,
  }),
  /unknown or already used/i,
  'an unrelated intent cannot authorize the flow build',
)
const changedBorrowerTx = await signed(user, [
  ...lending.slice(0, -1),
  { ...ix(String(KLEND)), data: Uint8Array.of(9) },
])
assert.match(
  await relayRefusal(changedBorrowerTx, user.address, {
    intentStore: borrowerIntentStore,
    intentId: borrowerIntent.id,
    requireIntent: true,
  }),
  /changed after authorization/i,
  'a validly signed but changed flow message is rejected',
)
assert.equal(
  await relayRefusal(borrowerTx, user.address, {
    intentStore: borrowerIntentStore,
    intentId: borrowerIntent.id,
    requireIntent: true,
  }),
  null,
  'the exact borrower message relays with its matching intent',
)
assert.match(
  await relayRefusal(borrowerTx, user.address, {
    intentStore: borrowerIntentStore,
    intentId: borrowerIntent.id,
    requireIntent: true,
  }),
  /unknown or already used/i,
  'a consumed borrower-flow intent cannot be replayed',
)
const ordinaryAfterBorrower = await signed(user, [...lending, ix(SYSTEM_PROGRAM_ADDRESS)])
const ordinaryAfterBorrowerBytes = getTransactionDecoder().decode(
  Uint8Array.from(Buffer.from(ordinaryAfterBorrower, 'base64')),
).messageBytes
const ordinaryAfterBorrowerIntent = borrowerIntentStore.issue({
  wallet: user.address,
  messageBytes: ordinaryAfterBorrowerBytes,
  metadata: { kind: 'lending-build', action: 'deposit' },
})
noteBuilt(user.address)
assert.equal(
  await relayRefusal(ordinaryAfterBorrower, user.address, {
    intentStore: borrowerIntentStore,
    intentId: ordinaryAfterBorrowerIntent.id,
    requireIntent: true,
  }),
  null,
  'ordinary lending remains relayable with its exact build intent after a borrower flow',
)
assert.equal(
  await relayRefusal(ordinaryAfterBorrower, user.address),
  null,
  'internal legacy relay helpers remain compatible when no exact-intent gate is requested',
)

// F-4: any other program is refused (the relay used to carry anything the fee payer signed).
assert.match(await relayRefusal(await signed(user, [...lending, ix(MEMO)]), user.address), /program Nysa doesn't use/)
assert.equal(
  await relayRefusal(await signed(user, [...lending, ix(MEMO)]), user.address, { approvedProgramIds: [MEMO] }),
  null,
  'swap relay may extend the fixed program set only with programs bound to an approved exact-message intent',
)
assert.match(await relayRefusal(await signed(user, [ix(MEMO)]), user.address), /program Nysa doesn't use/)
// F-4: every signer is screened, not only the fee payer.
const cosigned = await signed(user, [ix(String(SYSTEM_PROGRAM_ADDRESS), [sanctioned])], [user, sanctioned])
assert.match(await relayRefusal(cosigned, user.address), /sanctions list/)
assert.equal(
  await relayRefusal(await signed(user, [ix(String(SYSTEM_PROGRAM_ADDRESS), [other])], [user, other]), user.address),
  null,
)

// The wallet must be the fee payer and its signature valid.
assert.equal(
  await relayRefusal(await signed(other, [ix(String(KLEND), [user])], [other, user]), user.address),
  'The transaction is not signed by this wallet',
)
assert.equal(
  await relayRefusal(await signed(user, lending, []), user.address),
  'The transaction is not signed by this wallet',
)
const tampered = Buffer.from(ok, 'base64')
tampered[1] ^= 1 // first byte of the signature
assert.equal(
  await relayRefusal(tampered.toString('base64'), user.address),
  'The transaction is not signed by this wallet',
)
assert.equal(await relayRefusal('AAAA', user.address), 'Invalid transaction')

// F-1: a confirmation refreshes the market only for our transactions, once each. Anything else costs one lookup.
const now = Math.floor(Date.now() / 1000)
let lookups = 0
const landed = (tx) => async () => (lookups++, tx)
noteRelayed('RelayedSig')
assert.equal(await confirmedHere('RelayedSig', landed(null)), true)
assert.equal(await confirmedHere('RelayedSig', landed(null)), false) // polled again
assert.equal(lookups, 0)
assert.equal(await confirmedHere('BuiltSig', landed({ feePayer: user.address, blockTime: now })), true)
assert.equal(await confirmedHere('BuiltSig', landed({ feePayer: user.address, blockTime: now })), false)
assert.equal(await confirmedHere('StrangerSig', landed({ feePayer: other.address, blockTime: now })), false)
assert.equal(await confirmedHere('OldSig', landed({ feePayer: user.address, blockTime: now - 3600 })), false) // landed before the build
assert.equal(lookups, 3)
// Not visible on the RPC node yet, or the lookup failed: a later poll tries again.
assert.equal(await confirmedHere('LateSig', landed(null)), false)
await assert.rejects(
  confirmedHere('LateSig', async () => {
    throw new Error('rpc down')
  }),
)
assert.equal(await confirmedHere('LateSig', landed({ feePayer: user.address, blockTime: null })), true)

// A build is relayable (and its transactions count) for 10 minutes.
mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 })
assert.equal(await relayRefusal(ok, user.address), 'Unknown transaction, please try again')
const before = lookups
assert.equal(await confirmedHere('LaterSig', landed({ feePayer: user.address, blockTime: null })), false)
assert.equal(lookups, before) // no build in the window: not even looked up
mock.timers.reset()

console.log('relay ok')

// Plume (Get nOPAL and round transactions, D5): a Plume kind admits only PLUME_PROGRAMS for that kind, re-checks the
// pre-signatures, and needs an intent of that kind. The redeem fixture has no Plume pre-signer, so a wallet-signed copy of
// it (fee payer replaced by a key of ours, which the message then carries) is a valid plume-redeem transaction.
const { PLUME_PROGRAMS } = await import('./plume.js')
const { readFileSync } = await import('node:fs')
const redeemFixture = JSON.parse(
  readFileSync(new URL('../tests/fixtures/plume-nest-redeem-build.json', import.meta.url), 'utf8'),
)
const plumeWallet = await generateKeyPairSigner()
const redeemBytes = getTransactionDecoder().decode(
  Uint8Array.from(Buffer.from(redeemFixture.body.data.txBase64, 'base64')),
).messageBytes
const fromKey = getAddressEncoder().encode(address(redeemFixture.request.body.owner))
const at = Array.from({ length: redeemBytes.length - 31 }, (_, i) => i).find((i) =>
  fromKey.every((byte, j) => redeemBytes[i + j] === byte),
)
assert.notEqual(at, undefined, 'the redeem fixture carries its fee-payer key once')
const plumeMessage = Uint8Array.from(redeemBytes)
plumeMessage.set(getAddressEncoder().encode(plumeWallet.address), at)
const plumeRedeemTx = Buffer.from(
  getTransactionEncoder().encode({
    messageBytes: plumeMessage,
    signatures: { [plumeWallet.address]: await signBytes(plumeWallet.keyPair.privateKey, plumeMessage) },
  }),
).toString('base64')
assert.equal(PLUME_PROGRAMS.redeem.has('ComputeBudget111111111111111111111111111111'), true)
const plumeIntents = createSwapIntentStore({ ttlMs: 60_000 })
assert.match(
  await relayRefusal(plumeRedeemTx, plumeWallet.address, { intentKind: 'plume-redeem' }),
  /Unknown transaction/,
  'a Plume transaction needs a recent build here',
)
noteBuilt(plumeWallet.address)
assert.match(
  await relayRefusal(plumeRedeemTx, plumeWallet.address, {
    intentKind: 'plume-redeem',
    intentStore: plumeIntents,
    requireIntent: true,
  }),
  /exact transaction intent is required/,
  'no intent, no Plume relay',
)
const plumeIntent = plumeIntents.issue({
  wallet: plumeWallet.address,
  messageBytes: plumeMessage,
  metadata: { kind: 'plume-redeem' },
})
assert.equal(
  await relayRefusal(plumeRedeemTx, plumeWallet.address, {
    intentKind: 'plume-redeem',
    intentStore: plumeIntents,
    intentId: plumeIntent.id,
    requireIntent: true,
  }),
  null,
  'the matching wallet-signed Plume redeem relays',
)
assert.match(
  await relayRefusal(plumeRedeemTx, plumeWallet.address, {
    intentKind: 'plume-redeem',
    intentStore: plumeIntents,
    intentId: plumeIntent.id,
    requireIntent: true,
  }),
  /unknown or already used/i,
  'an intent is used once',
)

// A Solana transaction with a Kamino program is not a Plume mint: Plume kinds never take RELAY_PROGRAMS.
const kaminoBuilt = await signed(plumeWallet, [
  ix('ComputeBudget111111111111111111111111111111'),
  ix('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
  ix(String(KLEND)),
])
noteBuilt(plumeWallet.address)
assert.match(
  await relayRefusal(kaminoBuilt, plumeWallet.address, {
    intentKind: 'plume-mint',
    intentStore: plumeIntents,
    requireIntent: true,
  }),
  /not approved for it/,
  'Kamino is not a Plume mint program, though it is a relay program',
)
assert.match(
  await relayRefusal(plumeRedeemTx, plumeWallet.address, { intentKind: 'plume-unknown' }),
  /Transaction intent is invalid/,
  'an unknown Plume kind is refused',
)
assert.equal(RELAY_PROGRAMS.has(String(KLEND)), true)
assert.equal(RELAY_PROGRAMS.size, 8, 'RELAY_PROGRAMS is unchanged by the Plume kinds')

// Get nOPAL (D5, D6): a plume-mint is Plume's transaction, signed by the wallet and pre-signed by Plume's key. A changed
// message is refused, and so is a fee intent offered for a mint. The Nysa fee is an SPL transfer: it relays on the generic
// list, and only with its own intent.
const mintWallet = await generateKeyPairSigner()
const preSigner = await generateKeyPairSigner()
const CCTP_PROGRAM = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe'
const dataIx = (program, data, signers = []) => ({
  programAddress: address(program),
  data: new Uint8Array(data),
  accounts: signers.map((s) => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s })),
})
const mintIxs = (tail) => [
  dataIx('ComputeBudget111111111111111111111111111111', [2, 1]),
  dataIx(ASSOCIATED_TOKEN_PROGRAM_ADDRESS, [1], [preSigner]),
  dataIx(CCTP_PROGRAM, tail),
]
const mintTx = await signed(mintWallet, mintIxs([9]), [mintWallet, preSigner])
const mintMessage = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(mintTx, 'base64'))).messageBytes
const changedMintTx = await signed(mintWallet, mintIxs([8]), [mintWallet, preSigner])
const mintIntents = createSwapIntentStore({ ttlMs: 60_000 })
noteBuilt(mintWallet.address)

const issued = mintIntents.issue({
  wallet: mintWallet.address,
  messageBytes: mintMessage,
  metadata: { kind: 'plume-mint', groupId: 'group-1', amountBaseUnits: '999000000' },
})
assert.match(
  await relayRefusal(changedMintTx, mintWallet.address, {
    intentKind: 'plume-mint',
    intentStore: mintIntents,
    intentId: issued.id,
    requireIntent: true,
  }),
  /changed after authorization/,
  'a changed Plume mint message is refused against its intent',
)
const feeIntent = mintIntents.issue({
  wallet: mintWallet.address,
  messageBytes: mintMessage,
  metadata: { kind: 'nysa-fee', groupId: 'group-1', amountBaseUnits: '1000000' },
})
assert.match(
  await relayRefusal(mintTx, mintWallet.address, {
    intentKind: 'plume-mint',
    intentStore: mintIntents,
    intentId: feeIntent.id,
    requireIntent: true,
  }),
  /Transaction intent is invalid/,
  'a fee intent does not authorize a mint',
)
const matching = mintIntents.issue({
  wallet: mintWallet.address,
  messageBytes: mintMessage,
  metadata: { kind: 'plume-mint', groupId: 'group-1', amountBaseUnits: '999000000' },
})
assert.equal(
  await relayRefusal(mintTx, mintWallet.address, {
    intentKind: 'plume-mint',
    intentStore: mintIntents,
    intentId: matching.id,
    requireIntent: true,
  }),
  null,
  'the wallet-signed Plume mint with its matching intent relays',
)

const feeTx = await signed(mintWallet, [dataIx(TOKEN_PROGRAM_ADDRESS, [3, 0, 0, 0, 0, 0, 0, 0, 0])])
const feeMessage = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(feeTx, 'base64'))).messageBytes
const nysaFee = mintIntents.issue({
  wallet: mintWallet.address,
  messageBytes: feeMessage,
  metadata: { kind: 'nysa-fee', groupId: 'group-1', amountBaseUnits: '1000000' },
})
assert.equal(
  await relayRefusal(feeTx, mintWallet.address, {
    intentKind: 'nysa-fee',
    intentStore: mintIntents,
    intentId: nysaFee.id,
    requireIntent: true,
  }),
  null,
  'the wallet-signed Nysa fee relays on its own intent',
)
assert.equal(RELAY_PROGRAMS.size, 8, 'the Plume mint added nothing to RELAY_PROGRAMS')
console.log('relay plume-mint ok')
