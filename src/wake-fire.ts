import { channelSettings } from './channel-store.ts'
import type { Env } from './env.ts'
import { postMessage } from './slack.ts'
import type { AcceptResult } from './thread.ts'
import { threadStub } from './thread-stub.ts'
import { capWake, claimWake, dueWakeRows, firedWakesOn, releaseWake, saveWakeNoteTs } from './wake-store.ts'
import { cappedNote, failedNote, MAX_WAKES_PER_DAY, wakeNote, wakePrompt, type WakeRow } from './wakes.ts'

/**
 * The Cron Trigger's wake sweep, every minute (src/wakes.ts rule 2). One failure never stops the
 * rest.
 */
export async function sweepWakes(env: Env, now = Date.now()) {
  const due = await dueWakeRows(env, now)
  for (const row of due) {
    try {
      if (await claimWake(env, row.id, now)) await fireWake(env, row, now)
    } catch (err) {
      console.error(`wake ${row.id}: sweep failed:`, err)
    }
  }
  if (due.length) console.log(`wake sweep: ${due.length} due`)
}

/**
 * Posts the note in the thread and wakes it like a mention. A failure before that retries (rule 5).
 * Over the daily cap, the wake is not fired (rule 6).
 */
export async function fireWake(env: Env, row: WakeRow, now: number) {
  const thread = threadStub(env, row.channel, row.thread_ts)
  let result: AcceptResult
  try {
    // Rule 6: a thread wakes itself at most MAX_WAKES_PER_DAY times a UTC day.
    if ((await firedWakesOn(env, { channel: row.channel, threadTs: row.thread_ts }, now, row.id)) >= MAX_WAKES_PER_DAY) {
      if (await capWake(env, row, now)) {
        await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: cappedNote(row) }).catch(() => {})
      }
      console.log(`wake ${row.id}: over today's cap, not fired`)
      return
    }
    // The note's ts is the wake's message ts: unique, so the thread's dedupe never drops it. It is
    // posted once: a retry after a later failure reuses it (rule 5).
    let ts = row.note_ts
    if (!ts) {
      ts = await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: wakeNote(row) })
      await saveWakeNoteTs(env, row.id, ts)
    }
    const settings = await channelSettings(env, row.channel).catch(() => null)
    const msg = { ts, user: row.created_by ?? 'unknown', text: wakePrompt(row) }
    result = await thread.accept(row.channel, row.thread_ts, row.origin, msg, true, settings ? settings.model : undefined)
  } catch (err) {
    const gaveUp = await releaseWake(env, row, now)
    if (gaveUp) {
      await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: failedNote(row, (err as Error).message) }).catch(() => {})
    }
    throw err
  }
  if (result.action === 'start') {
    try {
      await env.TURNS.send({ channel: row.channel, threadTs: row.thread_ts, origin: row.origin, turn: result.turn })
    } catch (err) {
      await thread.abortStart(result.turn)
      const text = ':x: I could not start on that wake. @mention me to try again.'
      await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text }).catch(() => {})
      throw err
    }
  }
  console.log(`wake ${row.id}: fired -> ${result.action}`)
}
