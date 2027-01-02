// Request helpers shared by every API route: JSON responses, per-IP rate limits, body parsing and sanctions checks.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { UserError } from './tx.ts'
import { isSanctioned, screeningReady } from './screening.ts'

// Method, path and handler: main.ts serves the first route that matches.
export type Route = [
  method: string,
  path: RegExp,
  handler: (req: IncomingMessage, res: ServerResponse, params: string[]) => unknown,
]

export function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  { type = 'application/json', maxAge = 0 } = {},
) {
  res.statusCode = status
  res.setHeader('content-type', type)
  res.setHeader('cache-control', maxAge ? `public, max-age=${maxAge}` : 'no-store')
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

// Only Cloudflare reaches us (tunnel), so CF-Connecting-IP is the real client.
export const clientIp = (req: IncomingMessage) => req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress
const hits = new Map<string, { start: number; n: number }>()
export function limited(req: IncomingMessage, name: string, perMinute: number) {
  const key = `${name}:${clientIp(req)}`
  const now = Date.now()
  let e = hits.get(key)
  if (!e || now - e.start > 60_000) hits.set(key, (e = { start: now, n: 0 }))
  return ++e.n > perMinute
}
setInterval(() => {
  for (const [k, e] of hits) if (Date.now() - e.start > 60_000) hits.delete(k)
}, 60_000).unref()

export async function jsonBody(req: IncomingMessage) {
  if (!String(req.headers['content-type']).startsWith('application/json'))
    throw new UserError('Expected application/json')
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 4096) throw new UserError('Request too large')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new UserError('Invalid JSON')
  }
}

// Until the sanctions list is loaded, viewing works but no transaction is built or relayed (fail closed).
const BLOCKED = {
  error: 'This wallet address is on a sanctions list, so it cannot use the Nysa interface.',
  blocked: true,
}
// A sanctioned borrower's loan isn't liquidated through the interface either (the liquidator itself is fine).
export const BLOCKED_LOAN = {
  error: 'This loan belongs to a wallet on a sanctions list, so the Nysa interface cannot liquidate it.',
}
export function blocked(res: ServerResponse, wallet: string, { failClosed }: { failClosed?: boolean }) {
  if (isSanctioned(wallet)) return (send(res, 403, BLOCKED), true)
  if (failClosed && !screeningReady())
    return (send(res, 503, { error: 'Sanctions screening is starting up, please try again shortly.' }), true)
  return false
}
