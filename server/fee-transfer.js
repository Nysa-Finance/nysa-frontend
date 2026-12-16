// Nysa's fee on Plume mints (PLUME_FEE_BPS, FR-13): a USDC transfer from the wallet to SWAP_FEE_ACCOUNT_USDC, in a
// transaction of its own. It is never added to Plume's pre-signed transaction (its pre-signatures would break).
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  fetchEncodedAccount,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { TOKENS } from '../shared/config.js'
import { calculateSwapFeeBaseUnits } from '../shared/swap-fees.js'
import { ataOf } from './account.js'
import { inspectFeeTokenAccount } from './swap.js'
import { rpc } from './rpc.js'

export const PLUME_FEE_DEFAULT_BPS = 10
const PLUME_FEE_MAX_BPS = 100
export const USDC = TOKENS['svm-usdc']

// A setting that fails closed: the route answers plume-fee-config (D13) and nothing is quoted or built.
export class PlumeFeeConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PlumeFeeConfigError'
    this.reason = 'plume-fee-config'
  }
}

// Unset or empty means the default (10). Otherwise an integer from 0 to 100, like NYSA_FEE_BPS but read directly here.
export function plumeFeeBps(env = process.env) {
  const raw = env.PLUME_FEE_BPS
  if (raw == null || String(raw).trim() === '') return PLUME_FEE_DEFAULT_BPS
  const text = String(raw).trim()
  const bps = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(bps) || bps < 0 || bps > PLUME_FEE_MAX_BPS)
    throw new PlumeFeeConfigError(`PLUME_FEE_BPS must be an integer from 0 to ${PLUME_FEE_MAX_BPS}.`)
  return bps
}

// The fee's base-unit amount (rounded down, as every Nysa fee: calculateSwapFeeBaseUnits).
export const plumeFeeAmount = (grossBaseUnits, bps) => calculateSwapFeeBaseUnits(String(grossBaseUnits), bps)

// Reads SWAP_FEE_ACCOUNT_USDC directly, so the fee still goes to the treasury when NYSA_FEE_BPS is 0 (where
// configuredFeeAccountForMint returns no account). It must be an initialized USDC token account owned by
// SWAP_FEE_TREASURY_AUTHORITY on the classic token program. fetchAccount is injectable for tests.
export async function plumeFeeAccount(env = process.env, { fetchAccount = defaultFetchAccount } = {}) {
  const account = String(env.SWAP_FEE_ACCOUNT_USDC ?? '').trim()
  const authority = String(env.SWAP_FEE_TREASURY_AUTHORITY ?? '').trim()
  if (!account || !authority) throw new PlumeFeeConfigError('The USDC fee account is not configured for Plume fees.')
  let decoded
  try {
    decoded = inspectFeeTokenAccount(await fetchAccount(account))
  } catch {
    decoded = null
  }
  if (
    !decoded ||
    decoded.mint !== USDC.mint ||
    decoded.authority !== authority ||
    decoded.tokenProgram !== TOKEN_PROGRAM_ADDRESS
  ) {
    throw new PlumeFeeConfigError('The USDC fee account is not an initialized USDC account of the treasury.')
  }
  return { account, mint: USDC.mint, authority }
}

async function defaultFetchAccount(account) {
  if (!rpc) throw new Error('Solana RPC is not configured.')
  return fetchEncodedAccount(rpc, address(account), { commitment: 'confirmed' })
}

// The SPL transfer: the wallet's USDC account to the fee account, the wallet as authority.
export async function feeTransferInstruction(owner, amountBaseUnits, feeAccount) {
  const source = await ataOf(String(owner), USDC.mint, TOKEN_PROGRAM_ADDRESS)
  return getTransferCheckedInstruction({
    source: address(source),
    mint: address(USDC.mint),
    destination: address(feeAccount),
    authority: address(owner),
    amount: BigInt(amountBaseUnits),
    decimals: USDC.decimals,
  })
}

// Unsigned, version 0, fee payer = the wallet. `latest` is { blockhash, lastValidBlockHeight } from the RPC.
export async function buildFeeTransaction({ owner, amountBaseUnits, feeAccount, latest }) {
  const ix = await feeTransferInstruction(owner, amountBaseUnits, feeAccount)
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(owner), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstructions([ix], m),
  )
  const compiled = compileTransaction(message)
  return {
    tx: getBase64EncodedWireTransaction(compiled),
    blockhash: String(latest.blockhash),
  }
}
