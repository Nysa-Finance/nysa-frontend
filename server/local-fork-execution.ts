import { address, type GetAccountInfoApi, type Rpc } from '@solana/kit'
import { ROUTE_PROGRAM_IDS_BY_LABEL } from './program-policy.ts'

type Env = Record<string, string | undefined>
type ForkOptions = { env?: Env; rpcUrl?: string }
type BuiltRoute = { programIds?: unknown[]; routeProgramIds?: unknown[] }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const ALLOWED_DEX_PROGRAMS = new Set<string>(Object.values(ROUTE_PROGRAM_IDS_BY_LABEL).flat())

export function localForkExecutionEnabled({ env = process.env, rpcUrl = env.SOLANA_RPC }: ForkOptions = {}) {
  if (env.LOCAL_FORK_DAPP_EXECUTION !== '1' || typeof rpcUrl !== 'string' || typeof env.LOCAL_FORK_RPC !== 'string')
    return false
  try {
    const rpc = new URL(rpcUrl)
    const fork = new URL(env.LOCAL_FORK_RPC)
    return (
      rpc.protocol === 'http:' &&
      fork.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(rpc.hostname.toLowerCase()) &&
      LOOPBACK_HOSTS.has(fork.hostname.toLowerCase()) &&
      rpc.origin === fork.origin
    )
  } catch {
    return false
  }
}

export function isLocalForkWallet(wallet: unknown, { env = process.env, rpcUrl = env.SOLANA_RPC }: ForkOptions = {}) {
  if (!localForkExecutionEnabled({ env, rpcUrl }) || typeof wallet !== 'string') return false
  const count = Number(env.LOCAL_FORK_TEST_WALLETS_COUNT)
  if (!Number.isSafeInteger(count) || count < 1 || count > 10) return false
  for (let index = 0; index < count; index++) {
    if (env[`LOCAL_FORK_ACCOUNT_${index}_ADDRESS`] === wallet) return true
  }
  return false
}

export function localForkTreasuryAuthority({ env = process.env }: { env?: Env } = {}) {
  return env.LOCAL_FORK_TREASURY_AUTHORITY || null
}

export function createLocalForkRouteVerifier({
  rpc,
  enabled = localForkExecutionEnabled(),
}: { rpc?: Rpc<GetAccountInfoApi> | null; enabled?: boolean } = {}) {
  return async function verifyLocalForkRoute(built: BuiltRoute | null | undefined) {
    if (
      !enabled ||
      !rpc ||
      !built ||
      !Array.isArray(built.routeProgramIds) ||
      !built.routeProgramIds.length ||
      built.routeProgramIds.some((programId) => !ALLOWED_DEX_PROGRAMS.has(String(programId))) ||
      !Array.isArray(built.programIds) ||
      !built.programIds.length
    )
      return false
    try {
      const results = await Promise.all(
        built.programIds.map((programId) =>
          rpc.getAccountInfo(address(String(programId)), { encoding: 'base64', commitment: 'confirmed' }).send(),
        ),
      )
      return results.every((result) => result?.value?.executable === true)
    } catch {
      return false
    }
  }
}
