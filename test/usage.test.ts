// Turn costs: the checks (src/usage.ts rule 1), the D1 store against SQLite built from migrations/
// (rules 2 and 4), the feed's ?since=, and that the sandbox sends Claude Code's figures.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkCost, checkModels, DEFAULT_SINCE_MS, MAX_MODELS, PRUNE_EVERY_MIN, publicChannelName, pruneDue, pruneTurnUsage, recordTurnUsage, USAGE_KEEP_MS, USAGE_LIMIT, usageFeed, usageSince } from '../src/usage.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function fakeD1() {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(root, 'migrations', file), 'utf8'))
  }
  const DB = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const stmt = sqlite.prepare(sql)
          const args = params as never[]
          return {
            run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
            all: async () => ({ results: stmt.all(...args).map((r) => ({ ...r })) }),
            first: async () => {
              const row = stmt.get(...args)
              return row ? { ...row } : null
            },
          }
        },
      }
    },
  }
  return { sqlite, env: { DB } as never as { DB: D1Database } }
}

const turn = (id: string, at: number, extra = {}) => ({
  turn_id: id, channel: 'C1', channel_name: 'proj-cos', thread_ts: '100.0', at, ok: true, cost_usd: 0.5, models: null, ...extra,
})

test('rule 1: a cost is a finite number of 0 or more, else null', () => {
  assert.equal(checkCost(0.42), 0.42)
  assert.equal(checkCost(0), 0)
  for (const bad of [-1, NaN, Infinity, '0.4', null, undefined, {}]) assert.equal(checkCost(bad), null, String(bad))
})

test('rule 1: Claude Code modelUsage becomes short per-model figures; junk is dropped', () => {
  const m = checkModels({
    'claude-opus-5-5': { inputTokens: 1200, outputTokens: 300, cacheReadInputTokens: 50000, cacheCreationInputTokens: 2000, costUSD: 0.4, contextWindow: 200000 },
    'claude-haiku-5-5': { inputTokens: -5, outputTokens: 'x', costUSD: NaN },
    'bad name; DROP': { inputTokens: 1 },
    'claude-sonnet-5-5': 'nope',
  })
  assert.deepEqual(m, {
    'claude-opus-5-5': { input: 1200, output: 300, cache_read: 50000, cache_write: 2000, cost_usd: 0.4 },
    'claude-haiku-5-5': { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: null },
  })
  assert.deepEqual(checkModels(m), m, 'the feed shape round-trips')
  for (const bad of [null, undefined, [], 'x', 3, {}]) assert.equal(checkModels(bad), null)
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`m${i}`, { inputTokens: i }]))
  assert.equal(Object.keys(checkModels(many)!).length, MAX_MODELS)
})

test('rule 2: one row per turn; a second write for the same turn changes nothing', async () => {
  const { env, sqlite } = fakeD1()
  await recordTurnUsage(env, turn('t1', 1000))
  await recordTurnUsage(env, turn('t1', 2000, { cost_usd: 9 }))
  assert.deepEqual(sqlite.prepare('SELECT turn_id, cost_usd, created_at FROM turn_usage').all().map((r) => ({ ...r })), [{ turn_id: 't1', cost_usd: 0.5, created_at: 1000 }])
})

test('the feed: turns since a time, oldest first, models parsed, ok as a boolean, no text', async () => {
  const { env } = fakeD1()
  const models = { 'claude-opus-5-5': { input: 1, output: 2, cache_read: 3, cache_write: 4, cost_usd: 0.5 } }
  await recordTurnUsage(env, turn('t2', 3000, { ok: false, cost_usd: null, models }))
  await recordTurnUsage(env, turn('t1', 2000, { channel_name: null }))
  await recordTurnUsage(env, turn('t0', 500))
  const { turns, truncated } = await usageFeed(env, 1000)
  assert.equal(truncated, false)
  assert.deepEqual(turns, [
    { turn_id: 't1', channel: 'C1', channel_name: null, thread_ts: '100.0', at: 2000, ok: true, cost_usd: 0.5, models: null },
    { turn_id: 't2', channel: 'C1', channel_name: 'proj-cos', thread_ts: '100.0', at: 3000, ok: false, cost_usd: null, models },
  ])
})

test('the feed stops at USAGE_LIMIT and says it was cut short', async () => {
  const { env, sqlite } = fakeD1()
  const insert = sqlite.prepare("INSERT INTO turn_usage (turn_id, channel, thread_ts, ok, created_at) VALUES (?, 'C1', '1.0', 1, ?)")
  for (let i = 0; i <= USAGE_LIMIT; i++) insert.run(`t${String(i).padStart(5, '0')}`, i)
  const { turns, truncated } = await usageFeed(env, 0)
  assert.equal(turns.length, USAGE_LIMIT)
  assert.equal(truncated, true)
  assert.equal(turns[0]!.turn_id, 't00000')
})

test('?since=: ms since the epoch, the default window when missing, null when not a time', () => {
  const now = 1_766_400_000_000
  assert.equal(usageSince(null, now), now - DEFAULT_SINCE_MS)
  assert.equal(usageSince('', now), now - DEFAULT_SINCE_MS)
  assert.equal(usageSince('1766000000000', now), 1766000000000)
  for (const bad of ['-1', '1e12', 'yesterday', '1.5', '9'.repeat(16)]) assert.equal(usageSince(bad, now), null, bad)
})

test('the callback keeps the cost only after the answer is claimed and posted, and never lets it fail the turn', () => {
  const body = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
  const cb = body.slice(body.indexOf('async function sandboxCallback'), body.indexOf('async function keepTurnUsage'))
  assert.ok(cb.indexOf('if (!claim.accepted)') < cb.indexOf('keepTurnUsage('), 'after the claim')
  assert.ok(cb.lastIndexOf('postInThread(') < cb.indexOf('keepTurnUsage('), 'after the answer goes out')
  const keep = body.slice(body.indexOf('async function keepTurnUsage'))
  assert.match(keep.slice(0, keep.indexOf('\n}\n')), /try \{[\s\S]*catch \(err\)/)
})

test('the sandbox sends Claude Code modelUsage with the answer and with a failure', () => {
  const src = readFileSync(join(root, 'box', 'run-turn.mjs'), 'utf8')
  assert.match(src, /ok: true, text: final\.result \?\? '', costUsd: final\.total_cost_usd, models: final\.modelUsage/)
  assert.match(src, /ok: false, error: detail\.slice\(0, 1500\), costUsd: final\?\.total_cost_usd, models: final\?\.modelUsage/)
})

test('rule 4: only a channel Slack calls public is named; private channels, DMs and unknowns are null', () => {
  assert.equal(publicChannelName({ name: 'proj-cos', is_channel: true, is_private: false }), 'proj-cos')
  assert.equal(publicChannelName({ name: 'secret-plans', is_channel: true, is_private: true }), null)
  assert.equal(publicChannelName({ name: 'secret-plans', is_channel: true }), null, 'no is_private flag is not public')
  assert.equal(publicChannelName({ name: 'old-group', is_channel: true, is_private: false, is_group: true }), null)
  assert.equal(publicChannelName({ name: 'mpdm-a--b', is_channel: true, is_private: false, is_mpim: true }), null)
  assert.equal(publicChannelName({ id: 'D1', is_im: true, is_private: false }), null)
  assert.equal(publicChannelName({ is_channel: true, is_private: false }), null, 'no name')
  assert.equal(publicChannelName({ name: '', is_channel: true, is_private: false }), null)
  assert.equal(publicChannelName(null), null)
  assert.equal(publicChannelName(undefined), null)
})

test('rule 4: the callback names a channel only through publicChannelName, never the plain name lookup', () => {
  const body = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
  const keep = body.slice(body.indexOf('async function keepTurnUsage'))
  const fn = keep.slice(0, keep.indexOf('\n}\n'))
  assert.match(fn, /channel_name: publicChannelName\(info\)/)
  assert.doesNotMatch(fn, /channelName\(env/)
})

test('rule 5: the prune deletes rows older than USAGE_KEEP_MS and keeps the rest', async () => {
  const { env } = fakeD1()
  const now = 1_766_400_000_000
  await recordTurnUsage(env, turn('old', now - USAGE_KEEP_MS - 1))
  await recordTurnUsage(env, turn('edge', now - USAGE_KEEP_MS))
  await recordTurnUsage(env, turn('new', now - 1000))
  await pruneTurnUsage(env, now)
  assert.deepEqual((await usageFeed(env, 0)).turns.map((t) => t.turn_id), ['edge', 'new'])
  await pruneTurnUsage(env, now)
  assert.equal((await usageFeed(env, 0)).turns.length, 2, 'running it again changes nothing')
})

test('rule 5: rows outlive the feed default window, and the prune runs once an hour from the Cron Trigger', () => {
  assert.ok(USAGE_KEEP_MS > DEFAULT_SINCE_MS)
  assert.equal(PRUNE_EVERY_MIN, 60)
  const hour = 1_766_400_000_000 - (1_766_400_000_000 % 3_600_000)
  assert.equal(pruneDue(hour), true)
  assert.equal(pruneDue(hour + 60_000), false)
  assert.equal(pruneDue(hour + 59 * 60_000), false)
  const body = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
  const sched = body.slice(body.indexOf('async scheduled('), body.indexOf('satisfies ExportedHandler'))
  assert.match(sched, /if \(pruneDue\(controller\.scheduledTime\)\) optional\.push\(\['usage-prune', pruneTurnUsage\(env, controller\.scheduledTime\)\]\)/)
  assert.match(sched, /Promise\.allSettled/)
})
