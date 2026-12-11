// The board (src/board.ts): one state per thread, most urgent first, and a thread's title and last turn.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardLimit, boardState, buildBoard, lastTurn, slackThreadUrl, snippet, type ThreadBoardView } from '../src/board.ts'
import { accept, boardView, emptyThread, finish } from '../src/thread.ts'

const view = (v: Partial<ThreadBoardView> = {}): ThreadBoardView => ({ running: null, queued: 0, title: null, last: null, ...v })
const last = (outcome: 'answered' | 'question' | 'failed' | 'stopped', at = 1) => ({ at, outcome, reply: '' })

test('a running turn is working, whatever else is true', () => {
  assert.equal(boardState(view({ running: { startedAt: 1, stopping: false }, queued: 2, last: last('question') }), 3), 'working')
})

test('waiting messages are queued', () => {
  assert.equal(boardState(view({ queued: 1, last: last('failed') }), 1), 'queued')
})

test('a question, a failure or a stop waits on you, ahead of an open PR', () => {
  for (const o of ['question', 'failed', 'stopped'] as const) assert.equal(boardState(view({ last: last(o) }), 1), 'waiting_on_you')
})

test('an answered thread with an open PR is pr_open, without one it is done', () => {
  assert.equal(boardState(view({ last: last('answered') }), 1), 'pr_open')
  assert.equal(boardState(view({ last: last('answered') }), 0), 'done')
  assert.equal(boardState(null, 0), 'done')
})

test('lastTurn reads the sandbox report', () => {
  assert.equal(lastTurn({ ok: true, text: 'Done. Want me to merge it?' }, 5).outcome, 'question')
  assert.equal(lastTurn({ ok: true, text: 'Merged.' }, 5).outcome, 'answered')
  assert.deepEqual(lastTurn({ ok: false, stopped: true }, 5), { at: 5, outcome: 'stopped', reply: '' })
  assert.deepEqual(lastTurn({ ok: false, error: 'boom' }, 5), { at: 5, outcome: 'failed', reply: 'boom' })
})

test('snippet drops mentions, flattens links and lines, and cuts long text', () => {
  assert.equal(snippet('<@U0CQ29G9GCC>  fix the\n<https://x.io/a|login page>'), 'fix the login page')
  const cut = snippet('a'.repeat(500), 10)
  assert.equal(cut.length, 10)
  assert.ok(cut.endsWith('…'))
})

test('the board sorts by urgency, then newest first, and links each thread', () => {
  const threads = [
    { channel: 'C1', thread_ts: '1.1', last_at: 30, turns: 1 },
    { channel: 'C1', thread_ts: '2.2', last_at: 20, turns: 2 },
    { channel: 'C2', thread_ts: '3.3', last_at: 10, turns: 1 },
    { channel: 'C2', thread_ts: '4.4', last_at: 40, turns: 1 },
  ]
  const views = [view({ last: last('answered') }), view({ last: last('question') }), null, view({ last: last('answered') })]
  const prs = [{ channel: 'C2', thread_ts: '4.4', url: 'https://github.com/o/r/pull/7', title: 'Fix' }]
  const items = buildBoard(threads, views, prs, 'https://agent.example')
  assert.deepEqual(items.map((i) => [i.thread_ts, i.state]), [['2.2', 'waiting_on_you'], ['4.4', 'pr_open'], ['1.1', 'done'], ['3.3', 'done']])
  assert.deepEqual(items[1].prs, [{ url: 'https://github.com/o/r/pull/7', title: 'Fix' }])
  assert.equal(items[0].slack_url, 'https://slack.com/archives/C1/p22')
  assert.equal(items[0].follow_url, 'https://agent.example/ui/follow?channel=C1&thread=2.2')
  assert.equal(buildBoard(threads, views, prs, null)[0].follow_url, null)
})

test('slackThreadUrl drops the dot from the ts', () => {
  assert.equal(slackThreadUrl('C0CPYUC4W6N', '1765000000.123456'), 'https://slack.com/archives/C0CPYUC4W6N/p1765000000123456')
})

test('boardLimit keeps 1 to 100 and defaults to 50', () => {
  assert.equal(boardLimit(null), 50)
  assert.equal(boardLimit('abc'), 50)
  assert.equal(boardLimit('0'), 1)
  assert.equal(boardLimit('500'), 100)
  assert.equal(boardLimit('20'), 20)
})

test('the thread keeps its opening words and how its last turn ended', () => {
  const data = emptyThread('C1', '100.0', 'https://agent.example')
  assert.equal(boardView(data), null)
  const r = accept(data, { ts: '100.0', user: 'U1', text: '<@UBOT> review the login PR' }, { mention: true, now: 1, newTurnId: () => 't1' })
  assert.equal(r.action, 'start')
  accept(data, { ts: '100.1', user: 'U1', text: 'something later' }, { mention: true, now: 2, newTurnId: () => 't2' })
  assert.equal(boardView(data)?.title, 'review the login PR')
  assert.ok(boardView(data)?.running)
  finish(data, 't1', { now: 3, newTurnId: () => 't2', answered: true, last: { at: 3, outcome: 'question', reply: 'Merge it?' } })
  assert.deepEqual(boardView(data)?.last, { at: 3, outcome: 'question', reply: 'Merge it?' })
  // The waiting message started the next turn; a finish without `last` keeps the one before.
  assert.equal(data.running?.turnId, 't2')
  finish(data, 't2', { now: 5, newTurnId: () => 't3' })
  assert.equal(boardView(data)?.last?.reply, 'Merge it?')
  assert.equal(boardView(data)?.running, null)
})
