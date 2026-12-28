import type { ReadonlyUint8Array } from '@solana/kit'
import { transactionMessageBytesFromBase64 } from './tx-intent.ts'

type IntentStore = {
  issue: (intent: { wallet: string; messageBytes: ReadonlyUint8Array; metadata: Record<string, unknown> }) => {
    id: string
    expiresAt: number
  }
  assertAndConsume: (...args: any[]) => any
}
type BuildRequest = {
  wallet: string
  kind: string
  market?: string | null
  token?: string | null
  swapFlow?: string | null
  swapFlowStage?: string | null
  flowAmountBaseUnits?: string | null
}
type SignedRequest = { tx: string; wallet: string; intentId: string }

export function createLendingTransactionIntentService<
  Request extends BuildRequest,
  Built extends { tx?: string },
  Sent,
>({
  intentStore,
  build,
  relay,
  onBuild = () => {},
}: {
  intentStore: IntentStore
  build: (request: Request) => Promise<Built>
  relay: (request: SignedRequest & { intentStore: IntentStore; requireIntent: true }) => Promise<Sent>
  onBuild?: (wallet: string) => void
}) {
  if (
    !intentStore ||
    typeof intentStore.issue !== 'function' ||
    typeof intentStore.assertAndConsume !== 'function' ||
    typeof build !== 'function' ||
    typeof relay !== 'function' ||
    typeof onBuild !== 'function'
  ) {
    throw new TypeError('Lending transaction intent service requires a store, build, relay, and build callback.')
  }
  return {
    async build(request: Request): Promise<Built & { intentId?: string; intentExpiresAt?: number }> {
      const built = await build(request)
      if (typeof built?.tx !== 'string') return built
      const intent = intentStore.issue({
        wallet: request.wallet,
        messageBytes: transactionMessageBytesFromBase64(built.tx),
        metadata: {
          kind: 'lending-build',
          action: request.kind,
          marketId: request.market ?? null,
          tokenId: request.token ?? null,
          flow: request.swapFlow ?? null,
          stage: request.swapFlowStage ?? null,
          flowAmountBaseUnits: request.flowAmountBaseUnits ?? null,
        },
      })
      onBuild(request.wallet)
      return { ...built, intentId: intent.id, intentExpiresAt: intent.expiresAt }
    },
    async send({ tx, wallet, intentId }: SignedRequest) {
      if (typeof tx !== 'string' || typeof wallet !== 'string' || typeof intentId !== 'string' || !intentId) {
        throw new Error('An exact transaction intent is required to relay this transaction.')
      }
      return await relay({ tx, wallet, intentId, intentStore, requireIntent: true })
    },
  }
}
