import type { ThreadSummary } from './db.ts'
import { endsWithQuestion, followUrl } from './status.ts'

/**
 * The board: one line per recent thread saying what it waits on, for a Chief of Staff (a
 * coordinator agent, often a local Claude Code session) to read in ONE call instead of reading
 * every Slack thread. Served at GET /ui/api/board (src/ui-routes.ts), behind Cloudflare Access.
 *
 * The rules:
 *
 * 1. ONE STATE PER THREAD, the most urgent that applies, in this order:
 *    - `working`: a turn runs now.
 *    - `queued`: messages wait for a turn (the alarm starts it).
 *    - `waiting_on_you`: the last turn ended on a question, failed or was stopped. A person has to
 *      answer before anything moves.
 *    - `pr_open`: the thread follows a PR that is not merged or closed. Review or merge it.
 *    - `done`: nothing left open.
 * 2. THE BOARD ONLY READS. It never starts, stops or answers a turn. To answer a thread, post in it
 *    (with an @mention of the bot, unless the channel is watched): that is the one way in.
 * 3. NO SECRETS AND NO PROMPTS. A line carries the thread's opening words and the start of its last
 *    reply, both cut short. The full story is the transcript, at `follow_url`.
 */

export const BOARD_STATES = ['working', 'queued', 'waiting_on_you', 'pr_open', 'done'] as const
export type BoardState = (typeof BOARD_STATES)[number]

/** How the last turn ended. `question` is an answer that ends with a question to the person. */
export type LastOutcome = 'answered' | 'question' | 'failed' | 'stopped'

export interface LastTurn {
  at: number
  outcome: LastOutcome
  /** The start of the reply (or the error), cut to MAX_SNIPPET. */
  reply: string
}

/** What the thread's Durable Object tells the board (ThreadState.boardView). */
export interface ThreadBoardView {
  running: { startedAt: number; stopping: boolean } | null
  queued: number
  title: string | null
  last: LastTurn | null
}

export interface OpenPr {
  channel: string
  thread_ts: string
  url: string
  title: string | null
}

export interface BoardItem {
  channel: string
  thread_ts: string
  state: BoardState
  /** The thread's opening words, without @mentions. */
  title: string | null
  last_outcome: LastOutcome | null
  last_reply: string | null
  /** When the newest backup of the session landed (ms). */
  last_at: number
  turns: number
  running_since: number | null
  queued: number
  prs: { url: string; title: string | null }[]
  /** Opens the thread in Slack. */
  slack_url: string
  /** The session's transcript on the web UI, or null when the UI host is not set. */
  follow_url: string | null
}

export const MAX_SNIPPET = 280

/** Text cut to `max` characters on one line, with Slack's mention and link markup made plain. */
export function snippet(text: string, max = MAX_SNIPPET): string {
  const plain = text
    .replace(/<@[UW][A-Z0-9]+>/g, '')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain
}

/** How a finished turn ended, from the sandbox's report. */
export function lastTurn(report: { ok: boolean; stopped?: boolean; text?: string; error?: string }, now: number): LastTurn {
  if (report.ok) {
    const text = report.text?.trim() ?? ''
    return { at: now, outcome: endsWithQuestion(text) ? 'question' : 'answered', reply: snippet(text) }
  }
  if (report.stopped) return { at: now, outcome: 'stopped', reply: '' }
  return { at: now, outcome: 'failed', reply: snippet(report.error ?? 'unknown error') }
}

/** Rule 1. */
export function boardState(view: ThreadBoardView | null, openPrs: number): BoardState {
  if (view?.running) return 'working'
  if (view && view.queued > 0) return 'queued'
  if (view?.last && view.last.outcome !== 'answered') return 'waiting_on_you'
  if (openPrs > 0) return 'pr_open'
  return 'done'
}

/** A Slack link to the thread's top message. Slack sends the reader to their own workspace. */
export function slackThreadUrl(channel: string, threadTs: string) {
  return `https://slack.com/archives/${channel}/p${threadTs.replace('.', '')}`
}

/**
 * The board's lines, most urgent first (rule 1), newest first within a state. `views[i]` belongs
 * to `threads[i]`; null when the thread could not be read (it still shows, from its backups).
 */
export function buildBoard(threads: ThreadSummary[], views: (ThreadBoardView | null)[], prs: OpenPr[], uiOrigin: string | null): BoardItem[] {
  const items = threads.map((t, i): BoardItem => {
    const view = views[i] ?? null
    const mine = prs.filter((p) => p.channel === t.channel && p.thread_ts === t.thread_ts).map(({ url, title }) => ({ url, title }))
    return {
      channel: t.channel,
      thread_ts: t.thread_ts,
      state: boardState(view, mine.length),
      title: view?.title ?? null,
      last_outcome: view?.last?.outcome ?? null,
      last_reply: view?.last?.reply ?? null,
      last_at: Math.max(t.last_at, view?.last?.at ?? 0),
      turns: t.turns,
      running_since: view?.running?.startedAt ?? null,
      queued: view?.queued ?? 0,
      prs: mine,
      slack_url: slackThreadUrl(t.channel, t.thread_ts),
      follow_url: followUrl(uiOrigin, t.channel, t.thread_ts),
    }
  })
  const rank = (s: BoardState) => BOARD_STATES.indexOf(s)
  return items.sort((a, b) => rank(a.state) - rank(b.state) || b.last_at - a.last_at)
}

/** `?limit=` for the board: 1 to 100, 50 when missing or not a number. */
export function boardLimit(raw: string | null): number {
  const n = Number(raw)
  if (!raw || !Number.isInteger(n)) return 50
  return Math.min(100, Math.max(1, n))
}
