import { channelSettings } from './channel-store.ts'
import type { Env } from './env.ts'
import { getPull, pullsForCommit } from './github.ts'
import { closedNote, planWake, readGithubEvent, stopNote, verifyGithubSignature, wakeNote, wakePrompt } from './pr-follow.ts'
import { activeNumbers, addEvent, claimBatch, dueWakes, endFollow, followsToCheck, pendingLines, releaseBatch, reopenFollow, threadHasActiveFollow, type FollowRow } from './pr-follow-store.ts'
import type { PrRef } from './pr-follow.ts'
import { DONE_EMOJI, OPEN_EMOJI } from './reactions.ts'
import { postMessage, react, slackApi } from './slack.ts'
import type { AcceptResult } from './thread.ts'
import { threadStub } from './thread-stub.ts'
import { pendingWakes } from './wake-store.ts'

/**
 * A followed PR was merged or closed. If that was the thread's last open work (no other followed
 * PR, no pending wake: the same test src/index.ts uses for 🟡) and no turn is running, its top
 * message goes from 🟡 to ✅. Only a 🟡 the bot put there is swapped: removing it
 * fails when it is not there, so a ❓, ❌ or 🛑 is left alone.
 */
async function closeThreadIfDone(env: Env, row: FollowRow) {
  const thread = { channel: row.channel, threadTs: row.thread_ts }
  if (await threadHasActiveFollow(env, thread)) return
  if ((await pendingWakes(env, thread)).length > 0) return
  const { running } = await threadStub(env, row.channel, row.thread_ts).liveView()
  if (running) return
  try {
    await slackApi(env, 'reactions.remove', { channel: row.channel, timestamp: row.thread_ts, name: OPEN_EMOJI })
  } catch (err) {
    // No 🟡 there: the thread shows ❓, ❌ or 🛑 (or ✅ already). Expected, so quiet.
    if (/no_reaction/.test((err as Error).message)) return
    throw err
  }
  await react(env, row.channel, row.thread_ts, DONE_EMOJI)
}

/**
 * A followed PR was merged or closed: ends the follow, posts the note in its thread, and turns the
 * thread's 🟡 into ✅ when nothing else is open. Shared by the webhook and the reconcile sweep.
 * The conditional UPDATE in endFollow is the claim, so only one of them posts the note. If the
 * post fails, the follow is reopened (reopenFollow) and the next reconcile tries again: a note is
 * never lost, and the follow never ends without one.
 */
async function endClosedFollow(env: Env, ref: PrRef, line: string) {
  const row = await endFollow(env, ref)
  if (!row) return false
  const name = `pr ${row.repo}#${row.number}`
  try {
    await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: closedNote(row, line) })
  } catch (err) {
    console.error(`${name}: could not post the closed note, follow kept for the next reconcile:`, err)
    await reopenFollow(env, row).catch((e) => console.error(`${name}: could not reopen the follow:`, e))
    return false
  }
  console.log(`${name}: ${line}, no longer followed`)
  await closeThreadIfDone(env, row).catch((err) => console.warn(`${name}: could not update the thread status:`, err.message))
  return true
}

/** How often (minutes) the Cron Trigger also asks GitHub about followed PRs, and how many per run. */
export const RECONCILE_EVERY_MIN = 15
export const RECONCILE_BATCH = 25

/**
 * Whether the Cron Trigger run planned for `scheduledTime` (controller.scheduledTime, ms) is a
 * reconcile run. The planned time, not the clock: a run that starts late still counts.
 */
export function reconcileDue(scheduledTime: number) {
  return Math.floor(scheduledTime / 60_000) % RECONCILE_EVERY_MIN === 0
}

/**
 * The webhook can miss a merge or close (the App not subscribed to "Pull request" events, a
 * delivery that failed, a Worker that was down). Then the follow stays active for good and the
 * thread keeps its 🟡. So every RECONCILE_EVERY_MIN minutes this asks GitHub about the followed PRs
 * checked longest ago and ends the ones that are merged or closed. A PR GitHub cannot show (null:
 * App not installed, or deleted) is left alone and only marked checked: never guess "closed".
 */
export async function reconcileFollows(env: Env, now = Date.now(), pull: typeof getPull = getPull, batch = RECONCILE_BATCH) {
  let rows: FollowRow[]
  try {
    rows = await followsToCheck(env, batch, now)
  } catch (err) {
    // A D1 error or a missing migration 0007: say so, or the reconcile silently never runs.
    console.error('reconcile: could not read the followed PRs:', err)
    return 0
  }
  let ended = 0
  for (const row of rows) {
    const name = `pr ${row.repo}#${row.number}`
    try {
      const pr = await pull(env, row.repo, row.number)
      if (!pr) {
        // Not found, or the repo left the App's installation: say so, never guess "closed".
        console.warn(`${name}: GitHub shows no such PR (deleted, or repo not in the App's installation); still followed`)
        continue
      }
      if (pr.state !== 'closed') continue
      const line = pr.merged === true || pr.merged_at ? 'merged (seen on GitHub)' : 'closed (seen on GitHub)'
      if (await endClosedFollow(env, row, line)) ended++
    } catch (err) {
      console.warn(`${name}: reconcile failed:`, (err as Error).message)
    }
  }
  if (ended) console.log(`reconcile: ended ${ended} follow(s) the webhook missed`)
  return ended
}

/**
 * GitHub's webhook (POST /github/webhook): signature first (rule 2 in src/pr-follow.ts), then the
 * event is read and either ends a follow (posting the note now) or joins a followed PR's batch.
 * Nothing here starts a turn: the every-minute sweep does, once the batch has waited (rule 5). That
 * keeps the answer fast, and GitHub gets a 2xx for anything it does not need to send again.
 */
export async function githubWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.GITHUB_WEBHOOK_SECRET) {
    console.warn('github webhook refused: GITHUB_WEBHOOK_SECRET is not set')
    return new Response('webhook secret not set', { status: 503 })
  }
  const raw = new Uint8Array(await request.arrayBuffer())
  const refused = await verifyGithubSignature(env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get('x-hub-signature-256'))
  if (refused) return new Response(`bad signature (${refused})`, { status: 401 })

  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return new Response('bad payload', { status: 400 })
  }
  const event = readGithubEvent(request.headers.get('x-github-event'), payload)
  if (event.kind === 'ignored') return new Response(`ignored: ${event.reason}`)

  if (event.kind === 'closed') {
    await endClosedFollow(env, { repo: event.repo, number: event.pr }, event.line)
    return new Response('ok')
  }

  let prs: number[]
  if (event.kind === 'event-on-commit') {
    // Only asks GitHub when the repo has a followed PR at all.
    const followed = await activeNumbers(env, event.repo)
    if (!followed.length) return new Response('ignored: no followed pr')
    const carrying = await pullsForCommit(env, event.repo, event.sha)
    prs = carrying.filter((n) => followed.includes(n))
  } else {
    prs = event.prs
  }
  let added = 0
  for (const number of prs) if (await addEvent(env, { repo: event.repo, number }, event.line)) added++
  return new Response(added ? 'ok' : 'ignored: not followed')
}

/**
 * The Cron Trigger's other half: wakes the thread of every followed PR whose batch has waited
 * long enough (rule 5), within the daily cap (rule 6). One failure never stops the rest.
 */
export async function sweepPrFollows(env: Env, now = Date.now()) {
  const due = await dueWakes(env, now)
  for (const row of due) {
    try {
      await fireBatch(env, row, now)
    } catch (err) {
      console.error(`pr ${row.repo}#${row.number}: wake failed:`, err)
    }
  }
}

export async function fireBatch(env: Env, row: FollowRow, now: number) {
  const lines = pendingLines(row)
  const plan = planWake(row, now)
  if (!(await claimBatch(env, row, plan.counter, now))) return
  const name = `pr ${row.repo}#${row.number}`
  if (!lines.length || plan.action === 'drop') {
    console.log(`${name}: ${lines.length} event(s) dropped, over today's cap`)
    return
  }

  // Until the thread has the wake, a failure gives the batch back (releaseBatch): a Slack error must
  // not lose a CI failure or a review, nor use up one of the day's wakes.
  let result: AcceptResult
  const thread = threadStub(env, row.channel, row.thread_ts)
  try {
    if (plan.action === 'stop-note') {
      await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: stopNote(row, lines) })
      console.log(`${name}: over today's cap, stop note posted`)
      return
    }
    // The note's ts is the wake's message ts: unique, so the thread's dedupe never drops a wake.
    const ts = await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text: wakeNote(row, lines) })
    const settings = await channelSettings(env, row.channel).catch(() => null)
    const msg = { ts, user: row.followed_by ?? 'unknown', text: wakePrompt(row, lines, plan.wakeNumber) }
    // Like a mention: it starts a turn, waits behind the running one, or joins it (src/thread.ts).
    result = await thread.accept(row.channel, row.thread_ts, row.origin, msg, true, settings ? settings.model : undefined)
  } catch (err) {
    await releaseBatch(env, row, plan.counter, lines).catch((e) => console.error(`${name}: could not give the batch back:`, e))
    throw err
  }
  if (result.action === 'start') {
    try {
      await env.TURNS.send({ channel: row.channel, threadTs: row.thread_ts, origin: row.origin, turn: result.turn })
    } catch (err) {
      await thread.abortStart(result.turn)
      const text = ':x: I could not start on that. @mention me to try again.'
      await postMessage(env, { channel: row.channel, thread_ts: row.thread_ts, text }).catch(() => {})
      throw err
    }
  }
  console.log(`${name}: wake ${plan.wakeNumber} (${lines.length} event(s)) -> ${result.action}`)
}
