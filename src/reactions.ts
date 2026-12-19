/**
 * The status reactions: what each emoji means, and the thread's overall status on its top message.
 * Kept apart from src/turn.ts so tests can load it.
 */
import type { Env } from './env.ts'
import type { ThreadBoardView } from './board.ts'
import { react } from './slack.ts'

export const WORKING_EMOJI = 'eyes'
export const DONE_EMOJI = 'white_check_mark'
/** The reply ends with a question for the person: over to them (src/status.ts endsWithQuestion). */
export const QUESTION_EMOJI = 'question'
/**
 * The turn answered, but the thread is not finished: it still has work open, such as a PR this
 * thread follows that is not merged or closed yet. Worn by the top message instead of ✅.
 */
export const OPEN_EMOJI = 'large_yellow_circle'
export const FAILED_EMOJI = 'x'
export const QUEUED_EMOJI = 'hourglass_flowing_sand'
export const STOPPED_EMOJI = 'octagonal_sign'
/** A follow-up handed to the running turn (src/thread.ts rule 7), in place of the hourglass. */
export const MIDTURN_EMOJI = 'incoming_envelope'
/** The thread's overall state, worn by its top message: one of these at a time. */
export const THREAD_STATUS_EMOJIS = [WORKING_EMOJI, QUEUED_EMOJI, DONE_EMOJI, OPEN_EMOJI, QUESTION_EMOJI, FAILED_EMOJI, STOPPED_EMOJI]

/**
 * The thread's overall status after a turn, from the turn's own: ✅ only when nothing is left to
 * do in the thread. With work still open (a followed PR not merged or closed), it is 🟡 instead.
 * ❓, ❌ and 🛑 stay as they are: each already says the thread is not done.
 */
export function threadStatusEmoji(turnEmoji: string, hasOpenWork: boolean) {
  return turnEmoji === DONE_EMOJI && hasOpenWork ? OPEN_EMOJI : turnEmoji
}

/**
 * Puts the thread's overall status on its top message, so the channel view shows where each
 * thread stands without opening it. It takes off whichever status it wore before. When the top
 * message IS the turn's message, its own reaction already says it, so this does nothing.
 *
 * The others come off first and the new one goes on after. That narrows, but does not close, the
 * gap two overlapping writers could leave both in (👀 next to ✅): their calls can still interleave.
 * The real protection is that a finished turn leaves the top alone once the next one started
 * (topStatusIsOurs), and the web UI's repair (src/status-repair.ts) for anything that slips by.
 */
export async function setThreadStatus(env: Env, channel: string, threadTs: string, messageTs: string, emoji: string) {
  if (threadTs === messageTs) return
  await Promise.all(THREAD_STATUS_EMOJIS.filter((e) => e !== emoji).map((e) => react(env, channel, threadTs, null, e)))
  await react(env, channel, threadTs, emoji)
}

/**
 * The status a thread's top message should wear, from what its Durable Object knows: 👀 while a
 * turn runs, ⏳ while messages wait with none running, else how the last turn ended (🟡 instead of ✅ with work still open). Null when the
 * thread has never finished a turn: nothing to say.
 */
export function desiredThreadStatus(view: ThreadBoardView | null, openWork: boolean): string | null {
  if (!view) return null
  if (view.running) return WORKING_EMOJI
  // Messages in line with no turn running: the thread waits for a free sandbox (src/thread.ts rule 11).
  if (view.queued > 0) return QUEUED_EMOJI
  if (!view.last) return null
  const turn = { answered: DONE_EMOJI, question: QUESTION_EMOJI, failed: FAILED_EMOJI, stopped: STOPPED_EMOJI }[view.last.outcome]
  return threadStatusEmoji(turn, openWork)
}

/** What to take off and put on so the message wears exactly `want` among the status emojis. */
export function statusFix(own: string[], want: string | null): { remove: string[]; add: string | null } {
  const statuses = own.filter((e) => THREAD_STATUS_EMOJIS.includes(e))
  if (!want) return { remove: [], add: null }
  return { remove: statuses.filter((e) => e !== want), add: statuses.includes(want) ? null : want }
}

/**
 * Whether a finished turn may still set the top message's status. Not when finish() started the
 * next turn (`startedNext`), even if that turn already ended: its status is newer. Not when another
 * turn is running now. A failed read of the thread (`live` null) lets it write, as before.
 */
export function topStatusIsOurs(startedNext: boolean, live: { running: { turnId: string } | null } | null, turnId: string): boolean {
  if (startedNext) return false
  return !live?.running || live.running.turnId === turnId
}

/** A lost turn left 👀 on the top message and nothing else will take it off: ❌, unless the next turn starts. */
export async function markLostTurn(env: Env, channel: string, threadTs: string, startsNext: boolean) {
  if (!startsNext) await setThreadStatus(env, channel, threadTs, '', FAILED_EMOJI)
}
