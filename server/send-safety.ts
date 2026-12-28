import {
  address,
  type Address,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
} from '@solana/kit'
import { chainError } from './errors.ts'

const base58 = getBase58Decoder()

export class DefiniteSendRefusal extends Error {
  status = 400
  definite = true
}

export class SendOutcomeUnknownError extends Error {
  signature: string
  status = 502
  ambiguous = true
  constructor(signature: string, cause: unknown) {
    super('The RPC send response was lost; transaction outcome is unknown.', { cause })
    this.signature = signature
  }
}

function signedTransactionSignature(tx: string, wallet: string) {
  let decoded
  try {
    decoded = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(tx, 'base64')))
  } catch {
    throw new DefiniteSendRefusal('Invalid signed transaction.')
  }
  let owner: string
  try {
    owner = String(address(wallet))
  } catch {
    throw new DefiniteSendRefusal('Invalid transaction wallet.')
  }
  const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes)
  const signature = decoded.signatures?.[owner as Address]
  if (
    String(message.staticAccounts?.[0]) !== owner ||
    !(signature instanceof Uint8Array) ||
    signature.length !== 64 ||
    signature.every((byte) => byte === 0)
  ) {
    throw new DefiniteSendRefusal('The transaction is not signed by this wallet.')
  }
  return base58.decode(signature)
}

// Only failures before invoking the RPC are definite refusals; any send exception preserves the derived signature.
export async function relaySignedTransaction({
  tx,
  wallet,
  refuse,
  send,
  onSuccess = () => {},
}: {
  tx: string
  wallet: string
  refuse: (tx: string, wallet: string) => string | null | Promise<string | null>
  send: (tx: string) => Promise<string>
  onSuccess?: (signature: string) => void
}) {
  if (
    typeof tx !== 'string' ||
    typeof wallet !== 'string' ||
    typeof refuse !== 'function' ||
    typeof send !== 'function'
  ) {
    throw new DefiniteSendRefusal('Invalid signed transaction request.')
  }
  const refusal = await refuse(tx, wallet)
  if (refusal) throw new DefiniteSendRefusal(refusal)
  const signature = signedTransactionSignature(tx, wallet)
  let returned
  try {
    returned = await send(tx)
  } catch (error) {
    // The RPC simulates before forwarding; a failed simulation means the transaction was never sent.
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) {
      const hint =
        chainError(error.context?.logs, (error.context as { err?: unknown })?.err) ??
        (error.context?.logs ?? []).find((line) => /error|failed/i.test(line))?.replace(/^Program log: /, '')
      throw new DefiniteSendRefusal(
        `The network refused the transaction in simulation, so nothing was sent${hint ? `: ${hint}` : '.'}`,
        { cause: error },
      )
    }
    throw new SendOutcomeUnknownError(signature, error)
  }
  if (returned !== signature)
    throw new SendOutcomeUnknownError(signature, new Error('RPC returned a different signature.'))
  onSuccess(signature)
  return { signature }
}
