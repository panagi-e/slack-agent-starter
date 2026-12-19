import { signCallbackToken } from './callback-token.ts'
import { channelSecretsForTurn } from './channel-store.ts'
import { channelRepo, contextFromInfo, type ChannelContext } from './channels.ts'
import { claudeAuth, maxTurnMs, type Env } from './env.ts'
import { manifestFor } from './files.ts'
import { githubMissing, mintTurnToken, repoReachable } from './github.ts'
import { buildPrompt, sessionIdFor, type OpenWork } from './prompt.ts'
import { threadFollows } from './pr-follow-store.ts'
import { listRoutines } from './routine-store.ts'
import { pendingWakes } from './wake-store.ts'
import { modelId } from './models.ts'
import { launchTurn, reserveThreadSandbox } from './sandbox.ts'
import { busyNote, isCapacityError } from './capacity.ts'
import { CAPACITY_MAX_WAIT_MS, CAPACITY_RETRY_MS } from './thread.ts'
import { channelInfo, deleteMessage, postInThread, postMessage, react, threadHistory } from './slack.ts'
import { followUrl, statusBlocks, statusLine } from './status.ts'
import { threadStub } from './thread-state.ts'
import { uiOrigin } from './ui.ts'
import type { CapacityResult, ThreadData, Turn } from './thread.ts'

export interface TurnJob {
  channel: string
  threadTs: string
  origin: string
  turn: Turn
}

// The status reactions live in src/reactions.ts, which tests can load (this file cannot).
import { FAILED_EMOJI, MIDTURN_EMOJI, QUEUED_EMOJI, setThreadStatus, WORKING_EMOJI } from './reactions.ts'
import { lastTurn } from './board.ts'
export * from './reactions.ts'

/** How long the reply token outlives the turn limit, for a slow last upload. */
const TOKEN_GRACE_MS = 10 * 60_000

export async function enqueueTurn(env: Env, data: ThreadData, turn: Turn) {
  await env.TURNS.send({ channel: data.channel, threadTs: data.threadTs, origin: data.origin, turn })
}

/**
 * Starts one turn: gathers the prompt, mints the short-lived tokens, launches Claude in the sandbox.
 * Throws to let the queue retry. On the last attempt it tells the thread and frees it instead.
 */
export async function runTurnJob(env: Env, job: TurnJob, attempt: number, maxAttempts: number) {
  const { channel, threadTs, turn } = job
  const lastTs = turn.messages.at(-1)!.ts
  // Set once this job posted or reacted in Slack, so a refusal knows to tidy up after it (rule 11).
  let touchedSlack = false
  try {
    // A job the thread no longer runs (it was put back in line, finished or given up on) must not
    // launch: the thread may already have started another turn for the same messages.
    if (!(await threadStub(env, channel, threadTs).progress(turn.turnId)).running) {
      console.warn(`turn ${turn.turnId}: no longer the thread's running turn; not launching`)
      return
    }
    // A retry after the provider was full checks for a sandbox first: while the provider stays
    // full, each retry costs one call, not a status message, reactions and tokens (rule 11).
    if (turn.capacityRetry) await reserveThreadSandbox(env, channel, threadTs)
    touchedSlack = true
    await react(env, channel, lastTs, WORKING_EMOJI)
    await setThreadStatus(env, channel, threadTs, lastTs, WORKING_EMOJI)
    // Messages that waited for this turn wore an hourglass, or an envelope if the last turn was
    // handed them but did not answer them (rule 7); they are being read now.
    await Promise.all(
      turn.messages.flatMap((m) => [react(env, channel, m.ts, null, QUEUED_EMOJI), react(env, channel, m.ts, null, MIDTURN_EMOJI)]),
    )
    await postStatus(env, job)

    const auth = claudeAuth(env)
    if ('missing' in auth) throw new Fatal(auth.missing)
    // The GitHub App is required: memory lives in a repo only the App reaches.
    const githubGaps = githubMissing(env)
    if (githubGaps.length) throw new Fatal(githubGaps.join(' '))

    let githubToken: string | null = null
    let githubNote = ''
    try {
      // Every repo but the memory repo, which the sandbox only reaches through the memory door.
      githubToken = await mintTurnToken(env)
      if (!githubToken) githubNote = '\n(The GitHub App is installed on the memory repo only, so this turn has no repos to work in.)'
    } catch (err) {
      // A broken GitHub setup costs the turn its GitHub access, not its answer.
      console.error('github token mint failed:', err)
      githubNote = `\n(GitHub access failed for this turn: ${(err as Error).message})`
    }

    // This channel's secrets, by the job's own channel: no other channel's ever reach this sandbox.
    // A database error is retried like any other; a missing key only costs the turn its secrets.
    const secrets = await channelSecretsForTurn(env, channel)

    const history = turn.firstTurn ? await threadHistory(env, channel, threadTs, turn.messages[0].ts) : { messages: [], leftOut: 0 }
    const prompt =
      buildPrompt({
        messages: turn.messages,
        history: history.messages,
        historyLeftOut: history.leftOut,
        githubEnabled: Boolean(githubToken),
        open: await openWork(env, channel, threadTs),
        owner: env.OWNER_SLACK_USER?.trim() || undefined,
        // The channel's name, topic and purpose; its repo comes from them (rule 5 in src/channels.ts).
        channel: channel.startsWith('D') ? undefined : await channelContext(env, channel, githubToken),
      }) +
      githubNote +
      (secrets.note ? `\n${secrets.note}` : '')

    // The time limit counts from when the thread started the turn, not from this launch, so a
    // launch delayed by queue retries cannot outlive the thread's lost-turn alarm.
    const deadline = turn.startedAt + maxTurnMs(env)
    const claims = { channel, threadTs, turnId: turn.turnId, lastTs, exp: deadline + TOKEN_GRACE_MS }
    const callbackToken = await signCallbackToken(env.CALLBACK_SECRET, claims)
    // Claude's own token, for the doors it calls (box/tools.mjs). A different key from the reply
    // token, so it cannot deliver an answer or stop the turn (src/callback-token.ts).
    const toolsToken = await signCallbackToken(env.CALLBACK_SECRET, claims, 'tools')
    // A grant per file the turn's messages carried; the runner swaps them for the bytes.
    const files = await manifestFor(env.CALLBACK_SECRET, { channel, threadTs, exp: claims.exp, messages: turn.messages })

    await launchTurn(env, {
      channel,
      threadTs,
      turnId: turn.turnId,
      sessionId: await sessionIdFor(channel, threadTs),
      prompt,
      callbackUrl: new URL('/sandbox/callback', job.origin).toString(),
      callbackToken,
      transcriptUrl: new URL('/sandbox/transcript', job.origin).toString(),
      progressUrl: new URL('/sandbox/progress', job.origin).toString(),
      memoryUrl: new URL('/sandbox/memory', job.origin).toString(),
      origin: job.origin,
      toolsToken,
      files,
      // A job queued before models existed has no model; modelId falls back to the default.
      model: modelId(turn.model),
      claudeEnvs: auth.envs,
      channelEnvs: secrets.envs,
      githubToken,
      deadline,
    })
  } catch (err) {
    let failure = (err as Error)?.message
    let fatal = err instanceof Fatal || (err as Error)?.name === 'AuthenticationError'
    // Every sandbox is in use (src/thread.ts rule 11): hold the turn and retry, do not fail it.
    if (isCapacityError(err)) {
      const held = await holdForCapacity(env, job, err, touchedSlack)
      if (held === 'held') return
      failure =
        held === 'give-up'
          ? `every sandbox stayed in use for ${Math.round(CAPACITY_MAX_WAIT_MS / 60_000)} minutes. @mention me to try again.`
          : 'every sandbox is in use, and I could not queue a retry. @mention me to try again.'
      fatal = true
      await Promise.all(turn.messages.map((m) => react(env, channel, m.ts, null, QUEUED_EMOJI)))
    }
    // A wrong key or a missing secret fails the same way on every retry; say so at once.
    if (!fatal && attempt < maxAttempts) throw err
    console.error(`turn ${turn.turnId} could not start:`, err)
    await postInThread(env, channel, threadTs, `:x: I could not start: ${failure}`).catch((postErr) =>
      console.error(`turn ${turn.turnId}: could not post the start failure in ${channel}:${threadTs}:`, postErr),
    )
    await react(env, channel, lastTs, FAILED_EMOJI, WORKING_EMOJI)
    await setThreadStatus(env, channel, threadTs, lastTs, FAILED_EMOJI)
    // Free the thread, and start the next turn if messages arrived meanwhile.
    // Recorded as failed, so the board and the status repair (src/status-repair.ts) keep its ❌.
    const last = lastTurn({ ok: false, error: `I could not start: ${failure}` }, Date.now())
    const done = await threadStub(env, channel, threadTs).finish(turn.turnId, { answered: false, last })
    if (done.accepted && done.statusTs) await deleteMessage(env, channel, done.statusTs)
  }
}

/**
 * Rule 11 in src/thread.ts: the provider has no free sandbox. The thread puts the turn back in
 * line and its alarm retries it. When this job touched Slack (the first refusal of a wait, or a
 * retry refused after it got going): take down the status message and swap 👀 for ⏳ on the
 * turn's messages and the top message. "Busy, queued" is posted on the first refusal only.
 * 'give-up' means it waited too long; 'error' means the thread could not be told, and the caller
 * fails the turn as usual instead of letting the queue retry a turn the thread may have moved on from.
 */
async function holdForCapacity(env: Env, job: TurnJob, cause: unknown, touchedSlack: boolean): Promise<'held' | 'give-up' | 'error'> {
  const { channel, threadTs, turn } = job
  let result: CapacityResult
  try {
    result = await threadStub(env, channel, threadTs).deferForCapacity(turn)
  } catch (err) {
    console.error(`turn ${turn.turnId}: no free sandbox, and the thread could not hold the turn:`, err)
    return 'error'
  }
  if (result.action === 'give-up') return 'give-up'
  const next = result.action === 'deferred' ? `retrying at ${new Date(result.retryAt).toISOString()}` : 'turn already over'
  console.warn(`turn ${turn.turnId}: no free sandbox (${(cause as Error)?.name}: ${(cause as Error)?.message}); ${next}`)
  if (result.action !== 'deferred' || !(result.firstWait || touchedSlack)) return 'held'
  if (result.statusTs) await deleteMessage(env, channel, result.statusTs).catch(() => {})
  await Promise.all(turn.messages.map((m) => react(env, channel, m.ts, QUEUED_EMOJI, WORKING_EMOJI)))
  await setThreadStatus(env, channel, threadTs, turn.messages.at(-1)!.ts, QUEUED_EMOJI).catch(() => {})
  if (result.firstWait) {
    await postInThread(env, channel, threadTs, busyNote(CAPACITY_RETRY_MS, CAPACITY_MAX_WAIT_MS)).catch((err) =>
      console.error(`turn ${turn.turnId}: could not post "Busy, queued" in ${channel}:${threadTs}:`, err),
    )
  }
  return 'held'
}

/**
 * Posts the turn's live status message with its Stop button (src/status.ts), once per turn: a
 * retried job finds the one it already posted. A status message is a nicety, so a failure here
 * costs the turn its status line, never its answer.
 */
async function postStatus(env: Env, job: TurnJob) {
  const { channel, threadTs, turn } = job
  const thread = threadStub(env, channel, threadTs)
  try {
    if (await thread.statusOf(turn.turnId)) return
    const ts = await postMessage(env, {
      channel,
      thread_ts: threadTs,
      text: 'Working…',
      blocks: statusBlocks({
        line: statusLine({ elapsedMs: Date.now() - turn.startedAt }),
        followUrl: followUrl(uiOrigin(env), channel, threadTs),
        turnId: turn.turnId,
      }),
    })
    // The turn may have ended while the post was in flight; then nobody else will delete it.
    if (!(await thread.setStatus(turn.turnId, ts))) await deleteMessage(env, channel, ts)
  } catch (err) {
    console.warn(`turn ${turn.turnId}: could not post the status message:`, (err as Error).message)
  }
}

/** What is open for this thread. A nicety: a database error costs the prompt these lines, not the turn. */
async function openWork(env: Env, channel: string, threadTs: string): Promise<OpenWork | undefined> {
  try {
    const [prs, routines, wakes] = await Promise.all([
      threadFollows(env, { channel, threadTs }),
      listRoutines(env, channel),
      pendingWakes(env, { channel, threadTs }),
    ])
    return {
      prs,
      activeRoutines: routines.filter((r) => r.status === 'active').length,
      wakes: wakes.map((w) => ({ id: w.id, dueAt: w.due_at, note: w.note })),
    }
  } catch (err) {
    console.warn('could not read the thread\'s open work:', (err as Error).message)
    return undefined
  }
}

/** A failure a retry cannot fix, such as a missing secret. */
class Fatal extends Error {}

/**
 * The channel's name, topic and purpose, and whether this turn's token reaches the repo they name
 * (rule 5 in src/channels.ts). With no token, no named repo is reachable.
 */
async function channelContext(env: Env, channel: string, githubToken: string | null): Promise<ChannelContext> {
  const ctx = contextFromInfo(await channelInfo(env, channel))
  const repo = channelRepo(ctx)
  if (!repo) return ctx
  return { ...ctx, repoReachable: githubToken ? await repoReachable(githubToken, repo) : false }
}
