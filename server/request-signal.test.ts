import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { runWithRequestAbortSignal } from './request-signal.ts'

let observeStarted
let abortedResolve
const started = new Promise<AbortSignal>((resolve) => {
  observeStarted = resolve
})
const providerAborted = new Promise((resolve) => {
  abortedResolve = resolve
})
const server = http.createServer((req, res) => {
  void runWithRequestAbortSignal(req, res, async (signal) => {
    observeStarted(signal)
    await new Promise<unknown>((resolve) => {
      if (signal.aborted) return resolve(null)
      signal.addEventListener('abort', resolve, { once: true })
    })
    abortedResolve(signal.aborted)
    if (!signal.aborted) res.end('preview')
  })
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  const port = (server.address() as AddressInfo).port
  const client = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/loop-preview' })
  client.on('error', () => {})
  client.end('{"fundingAmount":"1"}')
  const signal = await started
  assert.equal(signal.aborted, false)
  client.destroy()
  let timer
  try {
    assert.equal(
      await Promise.race([
        providerAborted,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Provider did not observe client disconnect.')), 1500)
        }),
      ]),
      true,
    )
  } finally {
    clearTimeout(timer)
  }
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

console.log('request disconnect cancellation ok')
