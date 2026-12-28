// Every transaction that failed for a reason other than the user saying no: refused while building or simulating,
// refused while relaying, landed and failed on-chain, or failed where only the page sees it (phase 'browser': anyone can
// send those, so they are claims, not facts). One SQLite file in DATA_DIR, so it survives deploys; rows are
// deleted after 90 days. It holds wallet addresses (a failure can't be reproduced without one), never IPs.
//
// Read it on the VPS (README "Transaction errors"):
//   node server/tx-errors.ts            errors to investigate, grouped
//   node server/tx-errors.ts all        every group, expected and network ones too
//   node server/tx-errors.ts <group>    the last failures of a group, with their program logs
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chainError, chainErrorOf, chainFailure, chainKind, isTransient } from './errors.ts'
import { DIR } from './storage.ts'

type Kind = 'investigate' | 'expected' | 'network'
type Phase = 'preview' | 'build' | 'send' | 'chain' | 'browser'
export type Context = {
  phase: Phase
  action?: string
  market?: string | null
  token?: string | null
  amount?: string | number | null
  wallet?: string | null
  signature?: string | null
}
type Failure = { kind: Kind; cause: string; message: string }
type Chain = { logs: readonly string[]; err: unknown }
type LandedTransaction = {
  blockTime?: number | bigint | null
  transaction?: { message?: { accountKeys?: readonly unknown[] } }
  meta?: { logMessages?: readonly string[] | null } | null
}
type PageReport = Omit<Context, 'phase' | 'signature'> & {
  walletApp?: string
  page?: string
  status?: number
  message?: string
  cause?: string
  stack?: string
}
type Group = {
  grp: string
  kind: Kind
  phase: Phase
  action: string
  cause: string
  times: number
  wallets: number
  first: number
  last: number
  release: string
}
type ErrorRow = Failure & {
  id: number
  at: number
  release: string
  phase: Phase
  action: string
  market: string | null
  token: string | null
  amount: string | null
  wallet: string | null
  signature: string | null
  grp: string
  detail: string
}

const DAY_MS = 86_400_000
const KEEP_MS = 90 * DAY_MS
const MAX_ROWS = 10_000 // with 60 lines of 200 characters at most, the file stays under ~150 MB
const MAX_BROWSER_ROWS = 2_000 // apart, so a flood of made-up reports can't push out what the server saw
const MAX_LOG_LINES = 60
const MAX_BUILDS = 10_000
const LANDING_WINDOW_MS = 10 * 60_000 // a build's blockhash expires long before
const CLOCK_SLACK_MS = 60_000 // block time vs our clock

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS errors (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    release TEXT NOT NULL,
    kind TEXT NOT NULL,      -- investigate | expected | network
    phase TEXT NOT NULL,     -- preview | build | send | chain | browser
    action TEXT NOT NULL,
    market TEXT,
    token TEXT,
    amount TEXT,
    wallet TEXT,
    signature TEXT,
    grp TEXT NOT NULL,       -- same phase, action and cause = same group
    cause TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT NOT NULL     -- JSON: program logs, or the stack of an unexpected error
  );
  CREATE INDEX IF NOT EXISTS errors_at ON errors (at);
  CREATE INDEX IF NOT EXISTS errors_grp ON errors (grp, at);
  CREATE UNIQUE INDEX IF NOT EXISTS errors_landed ON errors (signature) WHERE phase = 'chain';
`

// RPC errors can carry the provider's URL (its key included); control characters could forge terminal output.
const clean = (value: unknown, max = 300) =>
  String(value)
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, '<url>')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .slice(0, max)
const text = (value: unknown, max = 80) => (value == null || value === '' ? null : clean(value, max))

// The same failure with another amount or address belongs to the same group.
const generic = (message: string) =>
  message.replace(/\b[1-9A-HJ-NP-Za-km-z]{32,90}\b/g, '<key>').replace(/\d+(?:[.,]\d+)*/g, '#')

// Our own validation messages ("Invalid amount", "above your borrow limit"), and authorizations that ran out.
const EXPECTED_ERRORS = new Set(['UserError', 'LoopPreviewError'])
const EXPIRED = /expired|already used|Unknown transaction, please|Build a fresh|Rebuild the action/i

// What a page reports: `status` when our server refused, `cause` when the wallet's own error is under our message.
const PAGE_EXPECTED = /needs a little SOL|Connect a Solana wallet|without a Solana account|may still be pending/i
const PAGE_NETWORK =
  /Load failed|Failed to fetch|NetworkError|dynamically imported module|not confirmed within|expired before landing/i
function pageKind(status: number | undefined, message: string): Kind {
  if (status === 403 || status === 429 || PAGE_EXPECTED.test(message)) return 'expected'
  if (status! >= 500 || PAGE_NETWORK.test(message) || isTransient({ message })) return 'network'
  return 'investigate'
}
const browserOf = (userAgent: string) => {
  const name = /Firefox|FxiOS/.exec(userAgent) ? 'Firefox' : /Edg|Chrome|CriOS|Safari/.exec(userAgent)?.[0]
  const system = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(userAgent)?.[0]
  return `${name ?? 'unknown'} on ${system ?? 'unknown'}`
}

// The program logs and chain error, wherever the layers above kept them (the error, its RPC context, its cause).
function chainDetails(error: any): Chain | null {
  for (let e = error, depth = 0; e && depth < 4; e = e.cause, depth++) {
    const logs = e.context?.logs ?? e.logs
    const err = chainErrorOf(e)
    if (Array.isArray(logs) || err) return { logs: Array.isArray(logs) ? logs : [], err: err ?? null }
  }
  return null
}

function describe(error: any, chain: Chain | null): Failure {
  const message = clean(error?.message ?? error)
  if (chain) {
    const { program, code, name } = chainFailure(chain.logs, chain.err)
    const cause = [program, code, name].filter((part) => part != null).join(' ') || generic(message)
    return { kind: chainKind(chain.logs, chain.err), cause: clean(cause), message }
  }
  const type = error?.constructor?.name ?? 'Error'
  const kind =
    isTransient(error) || isTransient(error?.cause)
      ? 'network'
      : EXPECTED_ERRORS.has(type) || error?.unavailableReasons?.length || EXPIRED.test(message)
        ? 'expected'
        : 'investigate'
  return { kind, cause: `${type}: ${generic(message)}`, message }
}

export function createTxErrorLog({
  path,
  release = '',
  now = Date.now,
  retryMs = 5_000,
}: {
  path: string
  release?: string
  now?: () => number
  retryMs?: number
}) {
  let db: DatabaseSync | null = null
  const open = () => {
    if (db) return db
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    const opened = new DatabaseSync(path, { timeout: 2000 }) // the report may be reading
    opened.exec(SCHEMA)
    return (db = opened)
  }
  // Logging must never change what happens to a transaction.
  const safely = (run: () => void) => {
    try {
      return run()
    } catch (error: any) {
      console.error('[tx-errors]', error?.message)
    }
  }

  // Each wallet's last build: a relay request or a landed signature doesn't say which action it is.
  // ponytail: in memory, so a failure landing across a deploy is missed; store it with the errors if that matters.
  const builds = new Map<string, { at: number; context: Context }>()
  const retrying = new Set<string>()

  function insert({ kind, cause, message }: Failure, context: Context, detail: unknown) {
    const { phase, wallet } = context
    const about = { ...builds.get(wallet!)?.context, ...context }
    const action = text(about.action) ?? 'unknown'
    const group = createHash('sha256').update(`${phase}|${action}|${cause}`).digest('hex').slice(0, 8)
    open()
      .prepare(
        `INSERT OR IGNORE INTO errors
         (at, release, kind, phase, action, market, token, amount, wallet, signature, grp, cause, message, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now(),
        release,
        kind,
        phase,
        action,
        text(about.market),
        text(about.token),
        text(about.amount),
        text(wallet),
        text(context.signature, 100),
        group,
        cause,
        message,
        JSON.stringify(detail),
      )
    prune()
  }

  function prune() {
    open()
      .prepare(
        `DELETE FROM errors WHERE at < ?
         OR (phase <> 'browser' AND id <= (SELECT id FROM errors WHERE phase <> 'browser' ORDER BY id DESC LIMIT 1 OFFSET ?))
         OR (phase = 'browser' AND id <= (SELECT id FROM errors WHERE phase = 'browser' ORDER BY id DESC LIMIT 1 OFFSET ?))`,
      )
      .run(now() - KEEP_MS, MAX_ROWS, MAX_BROWSER_ROWS)
  }

  const trimmed = (logs: readonly string[]) => logs.slice(-MAX_LOG_LINES).map((line) => clean(line, 200))

  function record(error: any, context: Context) {
    safely(() => {
      const chain = chainDetails(error)
      const detail = chain
        ? { err: chain.err, logs: trimmed(chain.logs) }
        : {
            stack: String(error?.stack ?? '')
              .split('\n')
              .slice(1, 9)
              .map((line) => clean(line).trim()),
          }
      insert(describe(error, chain), { ...context, signature: error?.signature }, jsonSafe(detail))
    })
  }

  function insertLanded(signature: string, err: unknown, logs: readonly string[], transaction: LandedTransaction) {
    const wallet = String(transaction.transaction?.message?.accountKeys?.[0] ?? '')
    const build = builds.get(wallet)
    const landedAt = transaction.blockTime == null ? now() : Number(transaction.blockTime) * 1000
    if (!build || landedAt < build.at - CLOCK_SLACK_MS || landedAt > build.at + LANDING_WINDOW_MS) return
    const failure = describe({ message: chainError(logs, err) ?? 'Failed on-chain' }, { logs, err })
    insert(
      { ...failure, kind: chainKind(logs, err, { landed: true }) },
      { phase: 'chain', wallet, signature },
      jsonSafe({ err, logs: trimmed(logs) }),
    )
  }

  return {
    // Runs one step of a transaction and records why it failed; the error goes on to the route unchanged.
    async watch<T>(context: Context, run: () => T | Promise<T>) {
      try {
        const result = await run()
        if (context.phase === 'build') {
          builds.delete(context.wallet!)
          builds.set(context.wallet!, { at: now(), context })
          if (builds.size > MAX_BUILDS) builds.delete(builds.keys().next().value!)
        }
        return result
      } catch (error) {
        record(error, context)
        throw error
      }
    },

    // A transaction that landed and failed. Anyone can ask for any signature's status: only those whose fee payer had
    // just built one here are recorded, once each. The status can come before the details (transaction null), and the
    // page stops asking at the first "failed": then they are looked up once more a little later.
    async landed(
      {
        signature,
        err,
        logs,
        transaction,
      }: { signature: string; err: unknown; logs: readonly string[]; transaction?: LandedTransaction | null },
      lookup?: (signature: string) => Promise<LandedTransaction | null>,
    ) {
      if (transaction) return safely(() => insertLanded(signature, err, logs, transaction))
      const recent = [...builds.values()].at(-1)
      if (!lookup || !recent || now() - recent.at > LANDING_WINDOW_MS || retrying.has(signature)) return
      retrying.add(signature)
      try {
        await new Promise((resolve) => setTimeout(resolve, retryMs))
        const found = await lookup(signature)
        if (found) safely(() => insertLanded(signature, err, found.meta?.logMessages ?? [], found))
      } catch (error: any) {
        console.error('[tx-errors] lookup', clean(error?.message))
      } finally {
        retrying.delete(signature)
      }
    },

    // Sent by a page. A refusal or an on-chain failure the server has just recorded for this wallet isn't stored twice.
    reported(
      { action, market, token, amount, wallet, walletApp, page, status, message, cause, stack }: PageReport,
      userAgent = '',
    ) {
      safely(() => {
        const said = clean(message)
        const seenHere =
          (status != null || /failed on-chain/i.test(said)) &&
          open()
            .prepare("SELECT 1 FROM errors WHERE wallet = ? AND phase <> 'browser' AND at > ?")
            .get(text(wallet), now() - 2 * 60_000)
        if (seenHere) return
        const full = cause ? `${said} (${clean(cause)})` : said
        insert(
          { kind: pageKind(status, full), cause: generic(full), message: full },
          { phase: 'browser', action, market, token, amount, wallet },
          {
            page: text(page),
            walletApp: text(walletApp),
            browser: browserOf(String(userAgent)),
            stack: String(stack ?? '')
              .split('\n')
              .slice(0, 9)
              .map((line) => clean(line, 200).trim())
              .filter(Boolean),
          },
        )
      })
    },

    prune: () => safely(prune),

    groups: ({ all = false } = {}) =>
      open()
        .prepare(
          `SELECT g.grp, g.kind, g.phase, g.action, g.cause, count(*) AS times, count(DISTINCT g.wallet) AS wallets,
             min(g.at) AS first, max(g.at) AS last,
             (SELECT release FROM errors f WHERE f.grp = g.grp ORDER BY f.at LIMIT 1) AS release
           FROM errors g WHERE ? OR g.kind = 'investigate' GROUP BY g.grp ORDER BY last DESC`,
        )
        .all(all ? 1 : 0) as Group[],

    failures: (group: string, limit = 5) =>
      open()
        .prepare('SELECT * FROM errors WHERE grp = ? ORDER BY at DESC, id DESC LIMIT ?')
        .all(group, limit) as ErrorRow[],
  }
}

// Chain errors can hold bigints, which JSON refuses.
const jsonSafe = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v)))

export const txErrors = createTxErrorLog({
  path: join(DIR, 'tx-errors/errors.db'),
  release: process.env.RELEASE || '',
})

function report(argument?: string) {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ')
  if (argument && argument !== 'all') {
    const failures = txErrors.failures(argument)
    if (!failures.length) return console.log(`No group ${argument}.`)
    for (const f of failures) {
      const { logs, stack, err, page, walletApp, browser } = JSON.parse(f.detail)
      console.log(`\n${when(f.at)} UTC  ${f.kind}  ${f.phase}  ${f.action}  version ${f.release || '?'}`)
      console.log(`  ${f.cause}\n  shown or raised: ${f.message}`)
      console.log(`  market ${f.market ?? '-'}  token ${f.token ?? '-'}  amount ${f.amount ?? '-'}`)
      console.log(`  wallet ${f.wallet ?? '-'}\n  signature ${f.signature ?? '-'}`)
      if (browser) console.log(`  page ${page ?? '-'}  wallet app ${walletApp ?? '-'}  ${browser}`)
      if (err) console.log(`  chain error ${JSON.stringify(err)}`)
      for (const line of logs ?? stack ?? []) console.log(`    ${line}`)
    }
    return
  }
  const groups = txErrors.groups({ all: argument === 'all' })
  if (!groups.length) return console.log('Nothing to investigate in the last 90 days.')
  for (const g of groups) {
    console.log(`${g.grp}  ${g.times}x, ${g.wallets} wallet(s)  ${g.kind}  ${g.phase}  ${g.action}`)
    console.log(`          ${g.cause}`)
    console.log(`          first ${when(g.first)} (version ${g.release || '?'}), last ${when(g.last)} UTC`)
  }
}

if (import.meta.main) report(process.argv[2])
