// @ts-nocheck
// Failures only the page sees (the wallet, the connection, a crash) go to the server's error log, so nobody has to report
// them. Never the user saying no. The server drops what it already recorded itself (server/tx-errors.ts).
const REFUSED_BY_USER = /reject|denied|declin|cancel/i
// An answer from our server (it has a status) is never the user's, whatever its words.
export const refusedByUser = (error) =>
  [4001, 5000, 'ACTION_REJECTED'].includes(error?.code) ||
  (error?.status == null && REFUSED_BY_USER.test(String(error?.message ?? error)))
const REPEAT_MS = 60_000
const sent = new Map()

export function reportError(action, error, { wallet, walletApp } = {}) {
  try {
    const message = String(error?.message ?? error)
    const cause = error?.cause?.message ?? error?.cause
    if (refusedByUser(error)) return
    const key = `${action} ${message}`
    if (Date.now() - sent.get(key) < REPEAT_MS) return
    sent.set(key, Date.now())
    const { kind, market, vault, token, amount, all } = error?.params ?? {}
    fetch('/api/page-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      keepalive: true, // delivered even if the page is being closed
      body: JSON.stringify({
        action: kind ?? action,
        market: market ?? vault,
        token,
        amount: all ? 'max' : amount,
        wallet,
        walletApp,
        page: location.pathname,
        status: error?.status,
        message: message.slice(0, 300),
        cause: cause && String(cause).slice(0, 300),
        stack: String(error?.stack ?? '')
          .replaceAll(location.origin, '') // the log strips URLs, and this one names our file and line
          .slice(0, 1500),
      }),
    }).catch(() => {})
  } catch {
    /* reporting must never add an error of its own */
  }
}

// Only our own code: extensions inject scripts that fail on every site.
const ours = (error) => `${error?.message}\n${error?.stack}`.includes(`${location.origin}/assets/`)

export function reportCrashes(app, about) {
  const crashed = (error) => ours(error) && reportError('page', error, about())
  app.config.errorHandler = (error) => {
    console.error(error)
    crashed(error)
  }
  addEventListener('error', (e) => crashed(e.error))
  addEventListener('unhandledrejection', (e) => crashed(e.reason))
}
