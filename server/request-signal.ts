import type { EventEmitter } from 'node:events'

export async function runWithRequestAbortSignal<T>(
  req: EventEmitter,
  res: EventEmitter & { writableEnded: boolean },
  operation: (signal: AbortSignal) => T | Promise<T>,
) {
  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new DOMException('Client disconnected.', 'AbortError'))
  }
  const onResponseClose = () => {
    if (!res.writableEnded) abort()
  }
  req.once('aborted', abort)
  res.once('close', onResponseClose)
  try {
    return await operation(controller.signal)
  } finally {
    req.off('aborted', abort)
    res.off('close', onResponseClose)
  }
}
