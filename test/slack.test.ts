import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { buildPrompt, sessionIdFor } from '../src/prompt.ts'
import { splitMessage, threadHistory, verifySlackSignature } from '../src/slack.ts'

const SECRET = 'slack-signing-secret'
const sign = (ts: string, body: string) => 'v0=' + createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')

test('accepts a correctly signed Slack request', async () => {
  const body = '{"type":"event_callback"}'
  assert.equal(await verifySlackSignature(SECRET, body, '1000', sign('1000', body), 1000), true)
})

test('refuses a bad signature, a missing one, and a replay older than 5 minutes', async () => {
  const body = '{}'
  assert.equal(await verifySlackSignature(SECRET, body, '1000', sign('1000', '{"x":1}'), 1000), false)
  assert.equal(await verifySlackSignature(SECRET, body, '1000', null, 1000), false)
  assert.equal(await verifySlackSignature(SECRET, body, '1000', sign('1000', body), 1000 + 301), false)
})

test('the session id is a stable UUID per thread', async () => {
  const a = await sessionIdFor('C1', '100.0')
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(await sessionIdFor('C1', '100.0'), a)
  assert.notEqual(await sessionIdFor('C1', '100.1'), a)
})

test('long replies split under the limit, on line breaks', () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
  const parts = splitMessage(text, 1000)
  assert.ok(parts.length > 1)
  assert.ok(parts.every((p) => p.length <= 1000))
  assert.equal(parts.join('\n'), text)
  assert.deepEqual(splitMessage('   '), [])
})

test('the first turn includes the earlier thread messages', () => {
  const prompt = buildPrompt({
    messages: [{ ts: '2', user: 'U1', text: 'what do you think?' }],
    history: [{ ts: '1', user: 'U2', text: 'we should ship friday' }],
    githubEnabled: false,
  })
  assert.match(prompt, /<@U2>: we should ship friday[\s\S]*<@U1>: what do you think\?/)
  assert.match(prompt, /GitHub access is off/)
})

// Slack answers oldest first, 200 to a page, with the root at the top of every page.
function fakeThread(length: number) {
  const thread = Array.from({ length }, (_, i) => ({ ts: `${100 + i}.0`, user: 'U1', text: `message ${i + 1}` }))
  return async (_url: unknown, init: { body: URLSearchParams }) => {
    const from = Number(init.body.get('cursor') ?? 1)
    const next = from + Number(init.body.get('limit')) - 1
    const more = next < length
    const json = { ok: true, messages: [thread[0], ...thread.slice(from, next)], has_more: more, response_metadata: { next_cursor: more ? String(next) : '' } }
    return new Response(JSON.stringify(json), { headers: { 'Content-Type': 'application/json' } })
  }
}

test('threadHistory reads past the first page and keeps the first message and the newest', async (t) => {
  t.mock.method(globalThis, 'fetch', fakeThread(500))
  const { messages, leftOut } = await threadHistory({ SLACK_BOT_TOKEN: 'x' } as never, 'C1', '100.0', '599.0')
  assert.equal(messages.length, 30)
  assert.equal(messages[0].text, 'message 1')
  assert.equal(messages.at(-1)?.text, 'message 499')
  assert.equal(leftOut, 469)
})

test('threadHistory gives a short thread whole', async (t) => {
  t.mock.method(globalThis, 'fetch', fakeThread(10))
  const { messages, leftOut } = await threadHistory({ SLACK_BOT_TOKEN: 'x' } as never, 'C1', '100.0', '109.0')
  assert.equal(messages.length, 9)
  assert.equal(leftOut, 0)
})

test('the prompt says what is already open for the thread', () => {
  const prompt = buildPrompt({
    messages: [{ ts: '2', user: 'U1', text: 'hi' }],
    history: [],
    githubEnabled: true,
    open: { prs: [{ url: 'https://github.com/o/r/pull/3', title: 'Fix\nlogin' }], activeRoutines: 2 },
  })
  assert.match(prompt, /This thread follows https:\/\/github.com\/o\/r\/pull\/3 \(Fix login\)/)
  assert.match(prompt, /2 active routine\(s\)/)
  assert.doesNotMatch(buildPrompt({ messages: [], history: [], githubEnabled: false, open: { prs: [], activeRoutines: 0 } }), /follows|routine/)
})

test('the prompt says where history was left out', () => {
  const history = [
    { ts: '1.0', user: 'U1', text: 'first' },
    { ts: '9.0', user: 'U1', text: 'newest' },
  ]
  const prompt = buildPrompt({ messages: [], history, historyLeftOut: 7, githubEnabled: false })
  assert.match(prompt, /first\n\[7 message\(s\) left out here\]\n<@U1>: newest/)
})

test("setThreadStatus puts one status on the thread's top message and takes the others off", async (t) => {
  const { setThreadStatus, THREAD_STATUS_EMOJIS } = await import('../src/reactions.ts')
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body: URLSearchParams | string }) => {
    const body = typeof init.body === 'string' ? new URLSearchParams(Object.entries(JSON.parse(init.body))) : init.body
    calls.push(`${String(url).split('/').at(-1)} ${body.get('timestamp')} ${body.get('name')}`)
    return new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } })
  })
  const env = { SLACK_BOT_TOKEN: 'x' } as never
  await setThreadStatus(env, 'C1', '1.0', '2.0', 'question')
  assert.ok(calls.includes('reactions.add 1.0 question'))
  for (const e of THREAD_STATUS_EMOJIS.filter((e) => e !== 'question')) assert.ok(calls.includes(`reactions.remove 1.0 ${e}`))
  assert.equal(calls.length, THREAD_STATUS_EMOJIS.length)
  // The old statuses come off before the new one goes on, so an overlapping writer cannot leave two.
  assert.equal(calls.at(-1), 'reactions.add 1.0 question')

  calls.length = 0
  await setThreadStatus(env, 'C1', '1.0', '1.0', 'eyes')
  assert.equal(calls.length, 0, 'the top message is the turn message: its own reaction already says it')
})

test('the thread is ✅ only when nothing is left open, like a followed PR', async () => {
  const { threadStatusEmoji } = await import('../src/reactions.ts')
  assert.equal(threadStatusEmoji('white_check_mark', false), 'white_check_mark')
  assert.equal(threadStatusEmoji('white_check_mark', true), 'large_yellow_circle')
  // Already not done: left as they are.
  for (const e of ['question', 'x', 'octagonal_sign']) assert.equal(threadStatusEmoji(e, true), e)
})

test('a rate-limited reaction is tried again, so a 👀 is not left next to a ✅', async (t) => {
  const { react, REACTION_RETRY_MS } = await import('../src/slack.ts')
  REACTION_RETRY_MS.value = 0
  let n = 0
  t.mock.method(globalThis, 'fetch', async () => {
    n++
    return new Response(n === 1 ? '{"ok":false,"error":"ratelimited"}' : '{"ok":true}', { headers: { 'Content-Type': 'application/json' } })
  })
  await react({ SLACK_BOT_TOKEN: 'x' } as never, 'C1', '1.0', null, 'eyes')
  assert.equal(n, 2)
})

test("the top message's right status comes from the thread: running, or how its last turn ended", async () => {
  const { desiredThreadStatus } = await import('../src/reactions.ts')
  const last = (outcome: string) => ({ at: 1, outcome, reply: '' }) as never
  const view = (o: object) => ({ running: null, queued: 0, title: null, last: null, ...o }) as never
  assert.equal(desiredThreadStatus(null, false), null)
  assert.equal(desiredThreadStatus(view({}), false), null)
  assert.equal(desiredThreadStatus(view({ running: { startedAt: 1, stopping: false }, last: last('answered') }), false), 'eyes')
  assert.equal(desiredThreadStatus(view({ last: last('answered') }), false), 'white_check_mark')
  assert.equal(desiredThreadStatus(view({ last: last('answered') }), true), 'large_yellow_circle')
  assert.equal(desiredThreadStatus(view({ last: last('question') }), true), 'question')
  assert.equal(desiredThreadStatus(view({ last: last('failed') }), false), 'x')
  assert.equal(desiredThreadStatus(view({ last: last('stopped') }), false), 'octagonal_sign')
})

test('statusFix leaves exactly the right status and never touches other reactions', async () => {
  const { statusFix } = await import('../src/reactions.ts')
  assert.deepEqual(statusFix(['eyes', 'white_check_mark'], 'white_check_mark'), { remove: ['eyes'], add: null })
  assert.deepEqual(statusFix(['large_yellow_circle', 'white_check_mark', 'tada'], 'white_check_mark'), { remove: ['large_yellow_circle'], add: null })
  assert.deepEqual(statusFix(['eyes'], 'x'), { remove: ['eyes'], add: 'x' })
  assert.deepEqual(statusFix(['tada'], 'white_check_mark'), { remove: [], add: 'white_check_mark' })
  assert.deepEqual(statusFix(['eyes', 'white_check_mark'], null), { remove: [], add: null }, 'unknown: leave it alone')
})

test("ownReactions reads only the bot's own reactions on a message", async (t) => {
  const { ownReactions } = await import('../src/slack.ts')
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const m = String(url).split('/').at(-1)
    const body =
      m === 'auth.test'
        ? { ok: true, user_id: 'UBOT' }
        : { ok: true, message: { reactions: [{ name: 'eyes', users: ['UBOT'] }, { name: 'white_check_mark', users: ['UBOT', 'U1'] }, { name: 'tada', users: ['U1'] }] } }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  })
  assert.deepEqual(await ownReactions({ SLACK_BOT_TOKEN: 'x' } as never, 'C1', '1.0'), ['eyes', 'white_check_mark'])
})
