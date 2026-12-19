// The web UI's status repair (src/status-repair.ts): exactly one, right status on each top message.
import assert from 'node:assert/strict'
import { test } from 'node:test'

type View = { running: { startedAt: number; stopping: boolean } | null; queued: number; title: null; last: { at: number; outcome: string; reply: string } | null }
const view = (o: Partial<View>): View => ({ running: null, queued: 0, title: null, last: null, ...o })
const last = (outcome: string) => ({ at: 1, outcome, reply: '' })

/** A fake Worker env: thread views by ts, open follows by ts, and the threads list for a page. */
function fakeEnv(views: Record<string, View | null>, opts: { follows?: string[]; threads?: string[] } = {}) {
  const stmt = (sql: string, params: unknown[]) => ({
    first: async () => (sql.includes('pr_follows') && opts.follows?.includes(String(params[1])) ? { n: 1 } : null),
    all: async () => {
      if (sql.includes('FROM wakes')) return { results: [] }
      const limit = Number(params.at(-1))
      return { results: (opts.threads ?? []).slice(0, limit).map((ts) => ({ channel: 'C1', thread_ts: ts, last_at: 1, turns: 1 })) }
    },
  })
  return {
    SLACK_BOT_TOKEN: 'x',
    DB: { prepare: (sql: string) => ({ bind: (...params: unknown[]) => stmt(sql, params) }) },
    THREADS: { idFromName: (n: string) => n, get: (n: string) => ({ boardView: async () => views[n.split(':')[1]] ?? null }) },
  } as never
}

/** A fake Slack: each message's reactions (the bot is UBOT), and what was asked of it. */
function fakeSlack(t: { mock: { method: Function } }, reactions: Record<string, string[]>, refuse: string[] = []) {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body: URLSearchParams | string }) => {
    const m = String(url).split('/').at(-1)!
    const b = typeof init.body === 'string' ? JSON.parse(init.body) : Object.fromEntries(init.body)
    const reply = (o: object) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } })
    if (m === 'auth.test') return reply({ ok: true, user_id: 'UBOT' })
    if (m === 'reactions.get')
      return reply({ ok: true, message: { reactions: (reactions[b.timestamp] ?? []).map((name) => ({ name, users: name === 'tada' ? ['U1'] : ['UBOT'] })) } })
    calls.push(`${m} ${b.timestamp} ${b.name}`)
    if (refuse.includes(`${m} ${b.name}`)) return reply({ ok: false, error: 'missing_scope' })
    return reply({ ok: true })
  })
  return calls
}

test('👀 next to ✅ on a finished thread: 👀 comes off, ✅ stays, other reactions are not touched', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['eyes', 'white_check_mark', 'tada'] })
  const line = await repairThread(fakeEnv({ '1.0': view({ last: last('answered') }) }), 'C1', '1.0')
  assert.deepEqual(calls, ['reactions.remove 1.0 eyes'])
  assert.deepEqual(line.removed, ['eyes'])
  assert.equal(line.added, null)
  assert.equal(line.error, undefined)
})

test('🟡 next to ✅ with the PR still open: ✅ comes off, 🟡 stays', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['large_yellow_circle', 'white_check_mark'] })
  await repairThread(fakeEnv({ '1.0': view({ last: last('answered') }) }, { follows: ['1.0'] }), 'C1', '1.0')
  assert.deepEqual(calls, ['reactions.remove 1.0 white_check_mark'])
})

test('a lost or failed turn keeps its ❌ and loses a stale 👀', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['eyes'] })
  const line = await repairThread(fakeEnv({ '1.0': view({ last: last('failed') }) }), 'C1', '1.0')
  assert.deepEqual(calls, ['reactions.remove 1.0 eyes', 'reactions.add 1.0 x'])
  assert.equal(line.added, 'x')
})

test('a running thread keeps 👀 and loses the ✅ beside it', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['eyes', 'white_check_mark'] })
  await repairThread(fakeEnv({ '1.0': view({ running: { startedAt: 1, stopping: false }, last: last('answered') }) }), 'C1', '1.0')
  assert.deepEqual(calls, ['reactions.remove 1.0 white_check_mark'])
})

test('a thread whose status is unknown, or already right, is left alone', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['eyes', 'white_check_mark'], '2.0': ['question'] })
  await repairThread(fakeEnv({ '1.0': null }), 'C1', '1.0')
  await repairThread(fakeEnv({ '2.0': view({ last: last('question') }) }), 'C1', '2.0')
  assert.deepEqual(calls, [])
})

test('a change Slack refuses is an error, never counted as fixed', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  fakeSlack(t, { '1.0': ['eyes', 'white_check_mark'] }, ['reactions.remove eyes'])
  const line = await repairThread(fakeEnv({ '1.0': view({ last: last('answered') }) }), 'C1', '1.0')
  assert.deepEqual(line.removed, [])
  assert.match(line.error ?? '', /Slack refused: remove eyes/)
})

test('repairPage walks the newest threads a page at a time and says where to go on', async (t) => {
  const { repairPage, REPAIR_PAGE, REPAIR_PAUSE_MS } = await import('../src/status-repair.ts')
  REPAIR_PAUSE_MS.value = 0
  const threads = Array.from({ length: REPAIR_PAGE + 3 }, (_, i) => `${i + 1}.0`)
  const views = Object.fromEntries(threads.map((ts) => [ts, view({ last: last('answered') })]))
  const calls = fakeSlack(t, { '1.0': ['eyes', 'white_check_mark'], [`${REPAIR_PAGE + 2}.0`]: ['eyes', 'white_check_mark'] })
  const env = fakeEnv(views, { threads })
  const first = await repairPage(env, 0)
  assert.equal(first.lines.length, REPAIR_PAGE)
  assert.equal(first.next, REPAIR_PAGE)
  const second = await repairPage(env, REPAIR_PAGE)
  assert.equal(second.lines.length, 3)
  assert.equal(second.next, null)
  assert.deepEqual(calls.filter((c) => c.startsWith('reactions.remove')), ['reactions.remove 1.0 eyes', `reactions.remove ${REPAIR_PAGE + 2}.0 eyes`])
})

test('a failed database read skips the thread with an error, rather than guess ✅ over 🟡', async (t) => {
  const { repairThread } = await import('../src/status-repair.ts')
  const calls = fakeSlack(t, { '1.0': ['large_yellow_circle'] })
  const env = fakeEnv({ '1.0': view({ last: last('answered') }) }) as unknown as { DB: unknown }
  env.DB = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1 down') }, all: async () => { throw new Error('D1 down') } }) }) }
  const line = await repairThread(env as never, 'C1', '1.0')
  assert.deepEqual(calls, [])
  assert.match(line.error ?? '', /D1 down/)
})
