/**
 * Is this error the sandbox provider saying "no free sandbox right now"? E2B throws a
 * RateLimitError (HTTP 429) when the account runs as many sandboxes as its plan allows, with a
 * message like "you have reached the maximum number of concurrent E2B sandboxes (10)". A 429 is
 * worth waiting out either way, so any RateLimitError counts (src/thread.ts rule 11).
 */
export function isCapacityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const { name, message, statusCode, status } = err as { name?: unknown; message?: unknown; statusCode?: unknown; status?: unknown }
  if (name === 'RateLimitError' || statusCode === 429 || status === 429) return true
  return typeof message === 'string' && /maximum number of concurrent|rate limit exceeded/i.test(message)
}

/** The note a thread gets once when it starts waiting for a free sandbox. */
export function busyNote(retryMs: number, maxWaitMs: number): string {
  const every = Math.round(retryMs / 60_000)
  const upTo = Math.round(maxWaitMs / 60_000)
  return (
    `:hourglass_flowing_sand: Busy, queued: every sandbox is in use right now. ` +
    `I'll try again every ${every === 1 ? 'minute' : `${every} minutes`} for up to ${upTo} minutes and start as soon as one frees up. ` +
    'Anything you add meanwhile joins this turn.'
  )
}
