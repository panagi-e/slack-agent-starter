/**
 * Repairs the status reaction on threads' top messages: exactly one, and the right one. Run from
 * the web UI (POST /ui/api/repair-status), a page of threads at a time, newest first. Built for the
 * threads left wearing two statuses (👀 with ✅, 🟡 with ✅); safe to run again at any time.
 *
 * It touches only the bot's own status emojis, and only on threads whose right status it knows
 * (desiredThreadStatus). A change Slack refused is reported as an error, never counted as fixed.
 */
import { recentThreads } from './db.ts'
import type { Env } from './env.ts'
import { threadHasActiveFollow } from './pr-follow-store.ts'
import { desiredThreadStatus, statusFix } from './reactions.ts'
import { ownReactions, reactOk } from './slack.ts'
import { threadStub } from './thread-stub.ts'
import { pendingWakes } from './wake-store.ts'

export const REPAIR_PAGE = 20
/** Pause between threads: Slack allows reactions.get about 50 times a minute. */
export const REPAIR_PAUSE_MS = { value: 1200 }

export interface RepairLine {
  channel: string
  thread_ts: string
  had: string[]
  removed: string[]
  added: string | null
  error?: string
}

export async function repairThread(env: Env, channel: string, threadTs: string): Promise<RepairLine> {
  const line: RepairLine = { channel, thread_ts: threadTs, had: [], removed: [], added: null }
  try {
    const thread = { channel, threadTs }
    const [view, own] = await Promise.all([threadStub(env, channel, threadTs).boardView(), ownReactions(env, channel, threadTs)])
    // Not caught: a failed read would pick ✅ over a correct 🟡. The thread is skipped with an error instead.
    const openWork = (await threadHasActiveFollow(env, thread)) || (await pendingWakes(env, thread)).length > 0
    const fix = statusFix(own, desiredThreadStatus(view, openWork))
    line.had = own
    const refused: string[] = []
    for (const e of fix.remove) {
      if (await reactOk(env, channel, threadTs, 'reactions.remove', e)) line.removed.push(e)
      else refused.push(`remove ${e}`)
    }
    if (fix.add) {
      if (await reactOk(env, channel, threadTs, 'reactions.add', fix.add)) line.added = fix.add
      else refused.push(`add ${fix.add}`)
    }
    if (refused.length) line.error = `Slack refused: ${refused.join(', ')}`
  } catch (err) {
    line.error = (err as Error).message
  }
  return line
}

/** One page of the newest threads, one at a time with a pause, to stay under Slack's rate limits. */
export async function repairPage(env: Env, offset: number): Promise<{ lines: RepairLine[]; next: number | null }> {
  const all = await recentThreads(env, offset + REPAIR_PAGE + 1)
  const page = all.slice(offset, offset + REPAIR_PAGE)
  const lines: RepairLine[] = []
  for (const [i, t] of page.entries()) {
    if (i) await new Promise((r) => setTimeout(r, REPAIR_PAUSE_MS.value))
    lines.push(await repairThread(env, t.channel, t.thread_ts))
  }
  return { lines, next: all.length > offset + REPAIR_PAGE ? offset + REPAIR_PAGE : null }
}
