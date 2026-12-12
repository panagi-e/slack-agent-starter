import { dbAll, dbChanges, dbFirst, dbRun } from './db.ts'
import type { Env } from './env.ts'
import { dayCapError, MAX_ATTEMPTS, MAX_WAKES_PER_DAY, newWakeId, utcDay, type WakeRow } from './wakes.ts'

/**
 * Wakes in D1 (the rules: src/wakes.ts). Every query the sandbox reaches is scoped to the thread
 * from the turn's token, so a thread only sees, sets and cancels its own wakes.
 */
type DbEnv = Pick<Env, 'DB'>
type Thread = { channel: string; threadTs: string }

const COLUMNS = 'id, channel, thread_ts, origin, note, created_by, due_at, status, attempts, created_at, fired_at, note_ts'

export interface NewWake extends Thread {
  origin: string
  note: string
  createdBy: string | null
  dueAt: number
}

export async function createWake(env: DbEnv, w: NewWake, now = Date.now()): Promise<WakeRow> {
  const id = newWakeId()
  await dbRun(
    env,
    `INSERT INTO wakes (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL)`,
    id,
    w.channel,
    w.threadTs,
    w.origin,
    w.note,
    w.createdBy,
    w.dueAt,
    now,
  )
  return (await dbFirst<WakeRow>(env, `SELECT ${COLUMNS} FROM wakes WHERE id = ?`, id))!
}

/** The thread's pending wakes, soonest first. */
export async function pendingWakes(env: DbEnv, t: Thread) {
  return dbAll<WakeRow>(
    env,
    `SELECT ${COLUMNS} FROM wakes WHERE channel = ? AND thread_ts = ? AND status = 'pending' ORDER BY due_at LIMIT 50`,
    t.channel,
    t.threadTs,
  )
}

/** Cancels a pending wake, only in its own thread. False when the thread has no such wake. */
export async function cancelWake(env: DbEnv, t: Thread, id: string) {
  const changed = await dbChanges(
    env,
    "UPDATE wakes SET status = 'cancelled' WHERE id = ? AND channel = ? AND thread_ts = ? AND status = 'pending'",
    id,
    t.channel,
    t.threadTs,
  )
  return changed > 0
}

export async function dueWakeRows(env: DbEnv, now: number) {
  return dbAll<WakeRow>(env, `SELECT ${COLUMNS} FROM wakes WHERE status = 'pending' AND due_at <= ? ORDER BY due_at LIMIT 100`, now)
}

/** Takes a due wake for this sweep (rule 2): one conditional UPDATE, so only one sweep wins. */
export async function claimWake(env: DbEnv, id: string, now: number) {
  return (await dbChanges(env, "UPDATE wakes SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'", now, id)) > 0
}

/**
 * The wake could not start (rule 5): back to pending for the next minute, or 'failed' after
 * MAX_ATTEMPTS. Returns true when it gave up, so the caller tells the thread.
 */
export async function releaseWake(env: DbEnv, row: WakeRow, now: number) {
  const attempts = row.attempts + 1
  const status = attempts >= MAX_ATTEMPTS ? 'failed' : 'pending'
  await dbRun(env, 'UPDATE wakes SET status = ?, attempts = ?, due_at = ?, fired_at = NULL WHERE id = ?', status, attempts, now + 60_000, row.id)
  return status === 'failed'
}

/** Rule 5: the "Back as planned" note is posted; a retry reuses its ts instead of posting again. */
export async function saveWakeNoteTs(env: DbEnv, id: string, ts: string) {
  await dbRun(env, 'UPDATE wakes SET note_ts = ? WHERE id = ?', ts, id)
}

/** Rule 6: wakes this thread fired on the UTC day of `ms`, leaving out `exceptId`. */
export async function firedWakesOn(env: DbEnv, t: Thread, ms: number, exceptId = '') {
  const { start, end } = utcDay(ms)
  const row = await dbFirst<{ n: number }>(
    env,
    "SELECT COUNT(*) AS n FROM wakes WHERE channel = ? AND thread_ts = ? AND status = 'fired' AND fired_at >= ? AND fired_at < ? AND id != ?",
    t.channel,
    t.threadTs,
    start,
    end,
    exceptId,
  )
  return Number(row?.n ?? 0)
}

/**
 * Rule 6, when a wake is set: null if the thread may have one more on the UTC day `dueAt` falls in,
 * else the error for Claude. Counts the wakes fired that day and those pending and due that day.
 */
export async function checkWakeDayCap(env: DbEnv, t: Thread, dueAt: number): Promise<string | null> {
  const { day, start, end } = utcDay(dueAt)
  const pending = await dbFirst<{ n: number }>(
    env,
    "SELECT COUNT(*) AS n FROM wakes WHERE channel = ? AND thread_ts = ? AND status = 'pending' AND due_at >= ? AND due_at < ?",
    t.channel,
    t.threadTs,
    start,
    end,
  )
  const total = Number(pending?.n ?? 0) + (await firedWakesOn(env, t, dueAt))
  return total >= MAX_WAKES_PER_DAY ? dayCapError(day) : null
}

/**
 * Rule 6, when a claimed wake would go over the cap: it is marked 'capped' and not fired. Returns
 * true when it is the thread's first capped wake that UTC day, so the caller posts the one note.
 */
export async function capWake(env: DbEnv, row: WakeRow, now: number) {
  await dbRun(env, "UPDATE wakes SET status = 'capped', fired_at = ? WHERE id = ?", now, row.id)
  const { start, end } = utcDay(now)
  const before = await dbFirst<{ n: number }>(
    env,
    "SELECT COUNT(*) AS n FROM wakes WHERE channel = ? AND thread_ts = ? AND status = 'capped' AND fired_at >= ? AND fired_at < ? AND id != ?",
    row.channel,
    row.thread_ts,
    start,
    end,
    row.id,
  )
  return Number(before?.n ?? 0) === 0
}
