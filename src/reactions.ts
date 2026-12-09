/**
 * The status reactions: what each emoji means, and the thread's overall status on its top message.
 * Kept apart from src/turn.ts so tests can load it.
 */
import type { Env } from './env.ts'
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
export const THREAD_STATUS_EMOJIS = [WORKING_EMOJI, DONE_EMOJI, OPEN_EMOJI, QUESTION_EMOJI, FAILED_EMOJI, STOPPED_EMOJI]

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
 */
export async function setThreadStatus(env: Env, channel: string, threadTs: string, messageTs: string, emoji: string) {
  if (threadTs === messageTs) return
  await Promise.all([
    react(env, channel, threadTs, emoji),
    ...THREAD_STATUS_EMOJIS.filter((e) => e !== emoji).map((e) => react(env, channel, threadTs, null, e)),
  ])
}
