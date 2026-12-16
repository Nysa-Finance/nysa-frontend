import assert from 'node:assert/strict'
import { test } from 'node:test'
import { address, getCompiledTransactionMessageDecoder, getTransactionDecoder, none } from '@solana/kit'
import {
  AccountState,
  getTokenEncoder,
  getTransferCheckedInstructionDataDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'
import {
  buildFeeTransaction,
  plumeFeeAccount,
  plumeFeeAmount,
  plumeFeeBps,
  PlumeFeeConfigError,
  USDC,
} from './fee-transfer.js'
import { ataOf } from './account.js'

const FEE_ACCOUNT = 'GQr5hXuRgHAmguh6EqcpeJXrMyqCQch4P6XkSvawwNk2'
const TREASURY = 'So11111111111111111111111111111111111111112'
const OWNER = '11111111111111111111111111111112'
const LATEST = { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100n }

// A token account as the RPC returns it: a classic SPL token account, initialized, with the given mint and owner.
function tokenAccount({
  mint = USDC.mint,
  owner = TREASURY,
  exists = true,
  programAddress = TOKEN_PROGRAM_ADDRESS,
} = {}) {
  const data = getTokenEncoder().encode({
    mint: address(mint),
    owner: address(owner),
    amount: 0n,
    delegate: none(),
    state: AccountState.Initialized,
    isNative: none(),
    delegatedAmount: 0n,
    closeAuthority: none(),
  })
  return {
    exists,
    address: address(FEE_ACCOUNT),
    programAddress,
    data: new Uint8Array(data),
    executable: false,
    lamports: 2039280n,
    space: BigInt(data.length),
  }
}

const ENV = { SWAP_FEE_ACCOUNT_USDC: FEE_ACCOUNT, SWAP_FEE_TREASURY_AUTHORITY: TREASURY }

test('PLUME_FEE_BPS: unset means 10, 0 to 100 are integers, anything else is plume-fee-config', () => {
  assert.equal(plumeFeeBps({}), 10)
  assert.equal(plumeFeeBps({ PLUME_FEE_BPS: '' }), 10)
  assert.equal(plumeFeeBps({ PLUME_FEE_BPS: '0' }), 0)
  assert.equal(plumeFeeBps({ PLUME_FEE_BPS: '100' }), 100)
  for (const bad of ['101', '1.5', '-1', '1e1', 'ten']) {
    assert.throws(
      () => plumeFeeBps({ PLUME_FEE_BPS: bad }),
      (error) => error instanceof PlumeFeeConfigError && error.reason === 'plume-fee-config',
      bad,
    )
  }
})

test('10 bps of 1,000 USDC is 1 USDC (1,000,000 base units), so the mint uses 999 USDC', () => {
  const gross = 1_000_000_000n
  const fee = plumeFeeAmount(gross, 10)
  assert.equal(fee, 1_000_000n)
  assert.equal(gross - fee, 999_000_000n)
  assert.equal(plumeFeeAmount(10_000_000n, 10), 10_000n, '10 USDC: 0.01 USDC fee')
})

test('the fee account is read directly: it works with NYSA_FEE_BPS unset, and a wrong owner, mint or missing account is plume-fee-config', async () => {
  const good = await plumeFeeAccount(ENV, { fetchAccount: async () => tokenAccount() })
  assert.deepEqual(good, { account: FEE_ACCOUNT, mint: USDC.mint, authority: TREASURY })

  const cases = [
    { name: 'wrong owner', account: tokenAccount({ owner: OWNER }) },
    { name: 'wrong mint', account: tokenAccount({ mint: TREASURY }) },
    { name: 'missing account', account: tokenAccount({ exists: false }) },
    {
      name: 'a token-2022 program',
      account: tokenAccount({ programAddress: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }),
    },
  ]
  for (const { name, account } of cases) {
    await assert.rejects(
      plumeFeeAccount(ENV, { fetchAccount: async () => account }),
      (error) => error instanceof PlumeFeeConfigError && error.reason === 'plume-fee-config',
      name,
    )
  }
  await assert.rejects(
    plumeFeeAccount({ SWAP_FEE_ACCOUNT_USDC: FEE_ACCOUNT }, { fetchAccount: async () => tokenAccount() }),
    (error) => error.reason === 'plume-fee-config',
    'treasury authority unset',
  )
})

test('the fee transaction moves exactly the fee from the wallet USDC account to the fee account, the wallet paying', async () => {
  const built = await buildFeeTransaction({
    owner: OWNER,
    amountBaseUnits: '1000000',
    feeAccount: FEE_ACCOUNT,
    latest: LATEST,
  })
  const decoded = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(built.tx, 'base64')))
  const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes)
  const keys = message.staticAccounts.map(String)
  assert.equal(keys[0], OWNER, 'fee payer is the wallet')
  assert.equal(message.instructions.length, 1)
  const [ix] = message.instructions
  assert.equal(keys[ix.programAddressIndex], TOKEN_PROGRAM_ADDRESS)
  assert.equal(getTransferCheckedInstructionDataDecoder().decode(ix.data).amount, 1_000_000n)
  const source = await ataOf(OWNER, USDC.mint, TOKEN_PROGRAM_ADDRESS)
  assert.equal(keys[ix.accountIndices[0]], String(source), 'source is the wallet USDC account')
  assert.equal(keys[ix.accountIndices[2]], FEE_ACCOUNT, 'destination is the fee account')
  assert.equal(keys[ix.accountIndices[3]], OWNER, 'the wallet is the authority')
  assert.equal(built.blockhash, LATEST.blockhash)
  assert.equal(decoded.signatures[OWNER], null, 'unsigned')
})
