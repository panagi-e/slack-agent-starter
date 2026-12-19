/**
 * Repairs the status reaction on threads' top messages: exactly one, and the right one. Run from
 * the web UI (POST /ui/api/repair-status), a page of threads at a time, newest first. Built for the
 * threads left wearing two statuses (👀 with ✅, 🟡 with ✅) before setThreadStatus took the old
 * status off before putting the new one on; safe to run again at any time.
 */
import { recentThreads } from './db.ts'
import type { Env } from './env.ts'
import { threadHasActiveFollow } from './pr-follow-store.ts'
import { desiredThreadStatus, statusFix } from './reactions.ts'
import { ownReactions, react } from './slack.ts'
import { threadStub } from './thread-stub.ts'
import { pendingWakes } from './wake-store.ts'

export const REPAIR_PAGE = 20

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
    const openWork =
      (await threadHasActiveFollow(env, thread).catch(() => false)) || (await pendingWakes(env, thread).then((w) => w.length > 0).catch(() => false))
    const fix = statusFix(own, desiredThreadStatus(view, openWork))
    line.had = own
    for (const e of fix.remove) await react(env, channel, threadTs, null, e)
    if (fix.add) await react(env, channel, threadTs, fix.add)
    line.removed = fix.remove
    line.added = fix.add
  } catch (err) {
    line.error = (err as Error).message
  }
  return line
}

/** One page of the newest threads, one at a time to stay under Slack's reaction rate limits. */
export async function repairPage(env: Env, offset: number): Promise<{ lines: RepairLine[]; next: number | null }> {
  const all = await recentThreads(env, offset + REPAIR_PAGE + 1)
  const page = all.slice(offset, offset + REPAIR_PAGE)
  const lines: RepairLine[] = []
  for (const t of page) lines.push(await repairThread(env, t.channel, t.thread_ts))
  return { lines, next: all.length > offset + REPAIR_PAGE ? offset + REPAIR_PAGE : null }
}
