import { dbAll, dbRun } from './db.ts'
import type { Env } from './env.ts'

/**
 * What each turn cost, for a Chief of Staff's Costs page. The sandbox sends Claude Code's own
 * figures with its answer (box/run-turn.mjs); the Worker keeps one row per turn (migrations/0008)
 * and serves them at GET /ui/api/usage (src/ui-routes.ts), behind Cloudflare Access.
 *
 * The rules:
 *
 * 1. THE SANDBOX'S NUMBERS ARE CHECKED, NOT TRUSTED. Only finite numbers of 0 or more are kept, at
 *    most MAX_MODELS models, each name a short model-like string. Anything else becomes null.
 * 2. ONE ROW PER TURN. Written only after the turn's answer is claimed, and INSERT OR IGNORE, so a
 *    retried callback never counts a turn twice.
 * 3. KEEPING IT NEVER COSTS THE ANSWER. It runs after the answer is posted; a failed write is logged
 *    and the turn goes on (that turn's cost is then lost: retries stop at the claim).
 * 4. THE FEED CARRIES NO TEXT. Ids, the channel's name, times and numbers: no prompts, no replies.
 *    It still names every channel the bot works in, private ones included.
 */

export const MAX_MODELS = 8
export const USAGE_LIMIT = 5000
/** With no ?since=, the feed starts this long ago. */
export const DEFAULT_SINCE_MS = 35 * 24 * 3600_000

export interface ModelUsage {
  input: number
  output: number
  cache_read: number
  cache_write: number
  cost_usd: number | null
}

export interface TurnUsage {
  turn_id: string
  channel: string
  channel_name: string | null
  thread_ts: string
  at: number
  ok: boolean
  cost_usd: number | null
  models: Record<string, ModelUsage> | null
}

function amount(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
}

/** Rule 1: a cost in dollars, or null. */
export function checkCost(v: unknown): number | null {
  return amount(v)
}

/**
 * Rule 1: Claude Code's `modelUsage` ({model: {inputTokens, outputTokens, cacheReadInputTokens,
 * cacheCreationInputTokens, costUSD}}) as ModelUsage per model, or null when nothing usable is in it.
 * Also takes the already-short names, so the feed's own shape round-trips.
 */
export function checkModels(v: unknown): Record<string, ModelUsage> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, ModelUsage> = {}
  for (const [name, raw] of Object.entries(v as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_MODELS) break
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{0,99}$/.test(name)) continue
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const pick = (...keys: string[]) => {
      for (const k of keys) {
        const n = amount(r[k])
        if (n !== null) return n
      }
      return null
    }
    out[name] = {
      input: pick('inputTokens', 'input') ?? 0,
      output: pick('outputTokens', 'output') ?? 0,
      cache_read: pick('cacheReadInputTokens', 'cache_read') ?? 0,
      cache_write: pick('cacheCreationInputTokens', 'cache_write') ?? 0,
      cost_usd: pick('costUSD', 'cost_usd'),
    }
  }
  return Object.keys(out).length ? out : null
}

/** Rule 2: keeps one turn's cost; a second call for the same turn changes nothing. */
export async function recordTurnUsage(env: Pick<Env, 'DB'>, u: TurnUsage) {
  await dbRun(
    env,
    'INSERT OR IGNORE INTO turn_usage (turn_id, channel, channel_name, thread_ts, ok, cost_usd, models, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    u.turn_id,
    u.channel,
    u.channel_name,
    u.thread_ts,
    u.ok ? 1 : 0,
    u.cost_usd,
    u.models ? JSON.stringify(u.models) : null,
    u.at,
  )
}

/** `?since=` as ms since the epoch, or the default window. Null when it is given but not a time. */
export function usageSince(raw: string | null, now: number): number | null {
  if (raw === null || raw === '') return now - DEFAULT_SINCE_MS
  if (!/^\d{1,15}$/.test(raw)) return null
  return Number(raw)
}

interface UsageRow {
  turn_id: string
  channel: string
  channel_name: string | null
  thread_ts: string
  ok: number
  cost_usd: number | null
  models: string | null
  created_at: number
}

/** Turns that ended at or after `since`, oldest first, at most USAGE_LIMIT; `truncated` if there are more. */
export async function usageFeed(env: Pick<Env, 'DB'>, since: number): Promise<{ turns: TurnUsage[]; truncated: boolean }> {
  const rows = await dbAll<UsageRow>(
    env,
    'SELECT turn_id, channel, channel_name, thread_ts, ok, cost_usd, models, created_at FROM turn_usage WHERE created_at >= ? ORDER BY created_at, turn_id LIMIT ?',
    since,
    USAGE_LIMIT + 1,
  )
  const turns = rows.slice(0, USAGE_LIMIT).map((r) => {
    let models: Record<string, ModelUsage> | null = null
    try {
      models = r.models ? checkModels(JSON.parse(r.models)) : null
    } catch {
      models = null
    }
    return {
      turn_id: r.turn_id,
      channel: r.channel,
      channel_name: r.channel_name,
      thread_ts: r.thread_ts,
      at: r.created_at,
      ok: r.ok === 1,
      cost_usd: checkCost(r.cost_usd),
      models,
    }
  })
  return { turns, truncated: rows.length > USAGE_LIMIT }
}
