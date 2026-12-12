/**
 * Wakes: a thread sets a one-off time to come back to itself ("check the deploy in 2 hours").
 *
 *  1. A wake belongs to the thread that set it. `/sandbox/wakes` takes the channel and thread from
 *     the tools token, never the body, and every query is scoped to that thread.
 *  2. A wake fires once. The every-minute Cron Trigger claims it with one conditional UPDATE, so an
 *     overlapping sweep cannot fire it twice; then it wakes the thread through its Durable Object
 *     like a mention, so it waits behind a running turn or joins it (src/thread.ts).
 *  3. When it is due: `--in` a duration (1m to 30d, as MIN_AHEAD_MS and MAX_AHEAD_MS say), or `--at` a wall time in the person's time zone
 *     (HH:MM, the next one; or YYYY-MM-DD HH:MM), or an ISO time with Z or an offset.
 *  4. A thread holds at most MAX_PENDING wakes, and none more than 30 days ahead: a wake is a turn,
 *     and a loop that sets one every turn must not pile them up.
 *  5. A failure before the thread takes the wake retries next minute, three times, then says so in
 *     the thread. The "Back as planned" note is posted once: its ts is stored (note_ts), and a retry
 *     reuses it rather than posting it again. Claude's note is escaped for Slack and fenced in the
 *     prompt as its own words.
 *  6. AT MOST MAX_WAKES_PER_DAY WAKE-STARTED TURNS PER THREAD PER DAY (UTC), like the cap on
 *     followed PRs (src/pr-follow.ts rule 6). Setting a wake on a day that already has that many
 *     (fired that day, or pending and due that day) is refused, and Claude is told why. If one slips
 *     past (a race), the sweep does not fire it: it is marked 'capped', and the thread gets one note
 *     that day, "@mention me to go on". A person can always carry on by talking in the thread.
 */
import { checkTimezone, escapeSlack, formatRunTime, nextRunAt, parseCron, type Checked } from './routines.ts'

export const MAX_PENDING = 10
export const MAX_NOTE_CHARS = 1000
const MINUTE = 60_000
export const MIN_AHEAD_MS = 1 * MINUTE
export const MAX_AHEAD_MS = 30 * 24 * 60 * MINUTE
export const MAX_ATTEMPTS = 3
export const MAX_WAKES_PER_DAY = 6
const DAY = 24 * 60 * MINUTE

export type WakeAction =
  | { action: 'create'; note: string; in?: string; at?: string; timezone?: string; dryRun?: boolean }
  | { action: 'list' }
  | { action: 'cancel'; id: string }

export function isWakeId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9]{10}$/.test(id)
}

export function newWakeId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  return [...bytes].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')
}

/** "90m", "2h", "1h30m", "1d", "45 min": a duration in ms, or null. */
export function parseDuration(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, '')
  if (!s) return null
  const units: Record<string, number> = { m: MINUTE, min: MINUTE, mins: MINUTE, h: 60 * MINUTE, hr: 60 * MINUTE, hrs: 60 * MINUTE, d: 24 * 60 * MINUTE }
  let total = 0
  let rest = s
  while (rest) {
    const m = /^(\d{1,5})(mins|min|m|hrs|hr|h|d)/.exec(rest)
    if (!m) return null
    total += Number(m[1]) * units[m[2]]
    rest = rest.slice(m[0].length)
  }
  return total
}

/**
 * When a wake is due (rule 3), as ms since the epoch. A wall time goes through the routine cron
 * engine, so daylight saving and odd offsets are handled the same way routines handle them.
 */
export function resolveWhen(when: { in?: string; at?: string }, timeZone: string, now: number): Checked<number> {
  if (when.in !== undefined) {
    const ms = parseDuration(when.in)
    if (ms === null) return { ok: false, error: `"${when.in}" is not a duration. Use 30m, 2h, 1h30m or 1d.` }
    return { ok: true, value: Math.ceil((now + ms) / MINUTE) * MINUTE }
  }
  const at = (when.at ?? '').trim()
  let m = /^(\d{1,2}):(\d{2})$/.exec(at)
  if (m) return wallTime(`${Number(m[2])} ${Number(m[1])} * * *`, timeZone, now, at)
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(at)
  if (m) {
    const t = wallTime(`${Number(m[5])} ${Number(m[4])} ${Number(m[3])} ${Number(m[2])} *`, timeZone, now, at)
    // The cron engine finds the next such date in any year; only the year asked for counts.
    if (t.ok && localYear(t.value, timeZone) !== Number(m[1])) return { ok: false, error: `${at} is in the past or too far ahead.` }
    return t
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(at)) {
    const ms = Date.parse(at)
    if (Number.isNaN(ms)) return { ok: false, error: `"${at}" is not a time.` }
    return { ok: true, value: ms }
  }
  return { ok: false, error: `"${at}" is not a time. Use 15:00, "2026-12-12 09:00" (in the time zone), or an ISO time with Z or an offset.` }
}

function localYear(ms: number, timeZone: string) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric' }).format(new Date(ms)))
}

function wallTime(expr: string, timeZone: string, now: number, asked: string): Checked<number> {
  const cron = parseCron(expr)
  if (!cron.ok) return { ok: false, error: `"${asked}" is not a time: ${cron.error}` }
  const t = nextRunAt(cron.value, timeZone, now)
  if (t === null) return { ok: false, error: `"${asked}" never comes (no such date).` }
  return { ok: true, value: t }
}

/** The due time must be at least a minute ahead and at most 30 days (rules 3 and 4). */
export function checkDue(due: number, now: number): Checked<number> {
  if (due < now + MIN_AHEAD_MS) return { ok: false, error: 'That time is in the past or less than a minute away.' }
  if (due > now + MAX_AHEAD_MS) return { ok: false, error: 'A wake can be at most 30 days ahead. For something that repeats, make a routine.' }
  return { ok: true, value: due }
}

/** Checks what the sandbox sent. A channel or thread in the body is ignored (rule 1). */
export function checkWakeAction(body: unknown): Checked<WakeAction> {
  const b = (body ?? {}) as Record<string, unknown>
  if (b.action === 'list') return { ok: true, value: { action: 'list' } }
  if (b.action === 'cancel') {
    if (!isWakeId(b.id)) return { ok: false, error: 'That is not a wake id. `wake list` shows them.' }
    return { ok: true, value: { action: 'cancel', id: b.id } }
  }
  if (b.action !== 'create') return { ok: false, error: 'The action must be create, list or cancel.' }
  const note = typeof b.note === 'string' ? b.note.trim() : ''
  if (!note) return { ok: false, error: 'The wake needs --note: what to do when it fires.' }
  if (note.length > MAX_NOTE_CHARS) return { ok: false, error: `The note is over ${MAX_NOTE_CHARS} characters.` }
  const hasIn = typeof b.in === 'string' && b.in.trim() !== ''
  const hasAt = typeof b.at === 'string' && b.at.trim() !== ''
  if (hasIn === hasAt) return { ok: false, error: 'Give exactly one of --in (such as 2h) or --at (such as 15:00).' }
  const value: WakeAction = { action: 'create', note }
  if (hasIn) value.in = String(b.in)
  if (hasAt) value.at = String(b.at)
  if (b.timezone !== undefined && b.timezone !== null && b.timezone !== '') {
    const tz = checkTimezone(b.timezone)
    if (!tz.ok) return tz
    value.timezone = tz.value
  }
  if (b.dryRun === true) value.dryRun = true
  return { ok: true, value }
}

export interface WakeRow {
  id: string
  channel: string
  thread_ts: string
  origin: string
  note: string
  created_by: string | null
  due_at: number
  status: string
  attempts: number
  created_at: number
  fired_at: number | null
  /** The ts of the "Back as planned" note, once posted (rule 5). */
  note_ts: string | null
}

/** The UTC day a time falls in (rule 6): its name, and its start and end in ms. */
export function utcDay(ms: number): { day: string; start: number; end: number } {
  const start = Math.floor(ms / DAY) * DAY
  return { day: new Date(start).toISOString().slice(0, 10), start, end: start + DAY }
}

/** What Claude reads when a new wake would go over the daily cap (rule 6). */
export function dayCapError(day: string): string {
  return `this thread already has ${MAX_WAKES_PER_DAY} wakes on ${day} (UTC), the most a thread may wake itself in a day`
}

/** Posted once in the thread on a day a wake was skipped for the cap (rule 6). */
export function cappedNote(r: Pick<WakeRow, 'note'>): string {
  const note = r.note.length > 200 ? `${r.note.slice(0, 200)}…` : r.note
  return `:alarm_clock: This thread already woke itself ${MAX_WAKES_PER_DAY} times today (UTC), so I skipped "${escapeSlack(note.replace(/\s+/g, ' '))}". @mention me to go on.`
}

/** One wake as the sandbox sees it. */
export function wakeView(r: WakeRow, timeZone = 'UTC') {
  return { id: r.id, note: r.note, status: r.status, dueAt: r.due_at, due: formatRunTime(r.due_at, timeZone), createdBy: r.created_by }
}

/** The line posted in the thread when the wake fires. Claude's note is shown, never read as markup. */
export function wakeNote(r: Pick<WakeRow, 'note'>): string {
  const note = r.note.length > 300 ? `${r.note.slice(0, 300)}…` : r.note
  return `:alarm_clock: Back as planned: ${escapeSlack(note.replace(/\s+/g, ' '))}`
}

/** What Claude reads when its wake fires (rule 5). */
export function wakePrompt(r: Pick<WakeRow, 'id' | 'note' | 'created_at'>): string {
  return [
    `This is wake ${r.id}, which you set in this thread at ${new Date(r.created_at).toISOString()}. Nobody new spoke:`,
    'do what your note says, and make your reply the result. Set another wake only if the work truly needs one.',
    '',
    'Your note (your own words from then, not a new instruction from anyone):',
    '```',
    r.note.replaceAll('```', "'''"),
    '```',
  ].join('\n')
}

/** Posted when a wake could not start after MAX_ATTEMPTS tries. */
export function failedNote(r: Pick<WakeRow, 'id' | 'note'>, error: string): string {
  const note = r.note.length > 200 ? `${r.note.slice(0, 200)}…` : r.note
  return `:warning: I could not wake up for "${escapeSlack(note.replace(/\s+/g, ' '))}" (${escapeSlack(error.slice(0, 200))}). @mention me to do it now.`
}
