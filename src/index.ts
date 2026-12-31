import { verifyCallbackToken } from './callback-token.ts'
import { channelSettings } from './channel-store.ts'
import { contextFromInfo, startsWatchedThread, watchedByName, watchPrefixes } from './channels.ts'
import { recordTranscript } from './db.ts'
import type { Env } from './env.ts'
import { canvasFallbackComment, canvasFileName, canvasLinkText, checkCanvas, checkUpload, downloadHeaders, filesFromEvent, fileSharedIn, hostedOutsideSlack, looksLikeSignInPage, MAX_FILE_BYTES, verifyFileGrant } from './files.ts'
import { codeChannelAction } from './code-channel-door.ts'
import { checkCodeChannelAction, isContextRoot } from './code-channels.ts'
import { checkPush, MAX_TOTAL_BYTES } from './memory.ts'
import { pullMemory, pushMemory } from './memory-store.ts'
import { parseModelCommand } from './models.ts'
import { isCosPost } from './prompt.ts'
import { appBotLogin, getPull, parseRepo } from './github.ts'
import { checkFollowAction, followRefusal, prName } from './pr-follow.ts'
import { githubWebhook, reconcileDue, reconcileFollows, sweepPrFollows } from './pr-follow-fire.ts'
import { lastTurn } from './board.ts'
import { followPr, threadHasActiveFollow, unfollowPr } from './pr-follow-store.ts'
import { sweepRoutines } from './routine-fire.ts'
import { sweepWakes } from './wake-fire.ts'
import { cancelWake, checkWakeDayCap, createWake, pendingWakes } from './wake-store.ts'
import { checkDue, checkWakeAction, MAX_PENDING, resolveWhen, wakeView } from './wakes.ts'
import { createRoutine, deleteRoutine, listRoutines, setRoutineStatus } from './routine-store.ts'
import { checkRoutineAction, checkTimezone, findSameRoutine, formatRunTime, parseCron, previewRuns, routineView } from './routines.ts'
import { checkSearch, normalise, publicOnly, resultsOf, searchArgs, searchErrorHint } from './search.ts'
import { channelInfo, createCanvas, deleteMessage, fileInfo, postInChannel, postInThread, postMessage, react, slackApi, updateMessage, uploadToThread, userTimezone, verifySlackSignature } from './slack.ts'
import { endsWithQuestion, followUrl, parseStopClick, statusBlocks, statusLine } from './status.ts'
import { eventPerson, suggestedPrompts, viewedChannel, type ViewContext } from './suggestions.ts'
import { threadStub } from './thread-state.ts'
import { checkTranscriptSize, transcriptKey } from './transcripts.ts'
import { checkLiveEntries } from './live.ts'
import { publishHome, uiRoute } from './ui-routes.ts'
import { checkCost, checkModels, publicChannelName, pruneDue, pruneTurnUsage, recordTurnUsage } from './usage.ts'
import { uiOrigin } from './ui.ts'
import { DONE_EMOJI, FAILED_EMOJI, MIDTURN_EMOJI, QUESTION_EMOJI, QUEUED_EMOJI, runTurnJob, setThreadStatus, STOPPED_EMOJI, threadStatusEmoji, topStatusIsOurs, WORKING_EMOJI, type TurnJob } from './turn.ts'

export { ThreadState } from './thread-state.ts'

/**
 * The ways in:
 *
 *   POST /slack/events      Slack's Events API. Answers within Slack's 3 seconds and queues the work.
 *   POST /slack/interactive Slack's button clicks: the Stop button on a running turn.
 *   POST /sandbox/callback  A sandbox delivering one turn's answer, with its one-turn token.
 *   POST /sandbox/transcript  A sandbox backing up its Claude transcript to R2, same token.
 *   POST /sandbox/progress  A sandbox saying what Claude is doing (the status message), same token.
 *                           The answer says whether to stop, and hands over follow-ups sent mid-turn.
 *   GET  /sandbox/memory    A sandbox pulling its CHANNEL's memory notes before a turn, same token.
 *   POST /sandbox/memory    A sandbox pushing what Claude changed in those notes after a turn.
 *   GET  /sandbox/file      A sandbox fetching one file sent in its thread, with that file's grant.
 *   POST /sandbox/upload    Claude posting a file into its own thread, with the turn's tools token.
 *   POST /sandbox/canvas    Claude posting a canvas into its own thread, same tools token.
 *   POST /sandbox/search    Claude searching the workspace's PUBLIC channels, same tools token.
 *   POST /sandbox/routines  Claude making, listing, pausing or deleting its CHANNEL's routines, same
 *                           tools token (src/routines.ts).
 *   POST /sandbox/follow-pr Claude following a PR it opened, so GitHub can wake its THREAD, same
 *                           tools token (src/pr-follow.ts).
 *   POST /sandbox/code-channel  Claude opening and driving a Slack code channel (beta), same tools
 *                           token: create, post, view, status, archive, summary (src/code-channels.ts).
 *   POST /github/webhook    GitHub App events, signed with GITHUB_WEBHOOK_SECRET: CI failures,
 *                           reviews and comments on a followed PR, and its merge or close.
 *   GET|POST /ui/*          The web UI and its API, behind Cloudflare Access: transcripts (R2 backups
 *                           and the live turn), routines, channel settings (src/ui-routes.ts).
 *   queue                   Starts a turn in a sandbox (src/turn.ts).
 *   POST /sandbox/wakes     Claude setting, listing or cancelling one-off wakes for ITS thread
 *                           (src/wakes.ts), same tools token.
 *   scheduled               The Cron Trigger, every minute: fires due routines (src/routine-fire.ts)
 *                           and wakes the threads of followed PRs (src/pr-follow-fire.ts); hourly,
 *                           deletes old turn costs (src/usage.ts rule 5).
 *
 * Plus the thread's alarm (src/thread-state.ts), which pauses quiet sandboxes.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'POST' && url.pathname === '/slack/events') return slackEvents(request, env, ctx)
    if (request.method === 'POST' && url.pathname === '/slack/interactive') return slackInteractive(request, env, ctx)
    if (request.method === 'POST' && url.pathname === '/sandbox/callback') return sandboxCallback(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/progress') return sandboxProgress(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/transcript') return sandboxTranscript(request, env)
    if (request.method === 'GET' && url.pathname === '/sandbox/memory') return sandboxMemoryPull(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/memory') return sandboxMemoryPush(request, env)
    if (request.method === 'GET' && url.pathname === '/sandbox/file') return sandboxFile(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/upload') return sandboxUpload(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/canvas') return sandboxCanvas(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/search') return sandboxSearch(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/routines') return sandboxRoutines(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/wakes') return sandboxWakes(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/follow-pr') return sandboxFollowPr(request, env)
    if (request.method === 'POST' && url.pathname === '/sandbox/code-channel') return sandboxCodeChannel(request, env)
    if (request.method === 'POST' && url.pathname === '/github/webhook') return githubWebhook(request, env)
    if (url.pathname === '/ui' || url.pathname.startsWith('/ui/')) return uiRoute(request, env)
    if (url.pathname === '/') return new Response('slack-agent is running. Point Slack at /slack/events.\n')
    return new Response('not found', { status: 404 })
  },

  async queue(batch: MessageBatch<TurnJob>, env: Env) {
    for (const message of batch.messages) {
      try {
        await runTurnJob(env, message.body, message.attempts, MAX_ATTEMPTS)
        message.ack()
      } catch (err) {
        console.error(`turn job failed attempt=${message.attempts}:`, err)
        message.retry({ delaySeconds: 5 * message.attempts })
      }
    }
  },

  async scheduled(controller: ScheduledController, env: Env) {
    // Each sweep catches its own errors, so one never stops the other.
    // Every RECONCILE_EVERY_MIN minutes, also catch merged/closed PRs the webhook missed.
    // Once an hour, delete turn costs older than USAGE_KEEP_MS (rule 5 in src/usage.ts).
    const optional: [string, Promise<unknown>][] = []
    if (reconcileDue(controller.scheduledTime)) optional.push(['reconcile', reconcileFollows(env)])
    if (pruneDue(controller.scheduledTime)) optional.push(['usage-prune', pruneTurnUsage(env, controller.scheduledTime)])
    const names = ['routines', 'pr-follows', 'wakes', ...optional.map(([n]) => n)]
    const results = await Promise.allSettled([sweepRoutines(env), sweepPrFollows(env), sweepWakes(env), ...optional.map(([, p]) => p)])
    // allSettled keeps one failure from stopping the rest, but it must not hide it.
    results.forEach((r, i) => {
      if (r.status === 'rejected') console.error(`scheduled: ${names[i]} sweep failed:`, r.reason)
    })
  },
} satisfies ExportedHandler<Env, TurnJob>

/** Must match max_retries + 1 in wrangler.jsonc. */
const MAX_ATTEMPTS = 4

interface SlackEvent {
  type: string
  subtype?: string
  bot_id?: string
  user?: string
  text?: string
  ts: string
  thread_ts?: string
  channel: string
  channel_type?: string
  files?: unknown[]
  /** Slack's search permission, on an @mention or a DM (src/search.ts). */
  action_token?: string
  blocks?: unknown[]
  /** On app_home_opened: which tab was opened. */
  tab?: string
  /** On app_context_changed: what the person is viewing (src/suggestions.ts). */
  context?: { entities?: { type?: string; value?: string }[] }
}

/** Sets the suggested prompts at the top of a person's DM with the agent. Never with thread_ts (agent_view). */
async function setSuggestions(env: Env, dmChannel: string, view: ViewContext) {
  const { title, prompts } = suggestedPrompts(view)
  await slackApi(env, 'assistant.threads.setSuggestedPrompts', { channel_id: dmChannel, title, prompts })
}

async function suggestForContext(env: Env, person: string, channelId: string | null) {
  const opened = await slackApi(env, 'conversations.open', { users: person })
  const dm = (opened.channel as { id?: string } | undefined)?.id
  if (!dm) return
  // The name is shown only in this person's own DM, about the channel they are viewing.
  const info = channelId ? await channelInfo(env, channelId) : null
  await setSuggestions(env, dm, {
    channelId: channelId ?? undefined,
    channelName: typeof info?.name === 'string' ? info.name : undefined,
    isDm: info?.is_im === true || info?.is_mpim === true,
  })
}

async function slackEvents(request: Request, env: Env, ctx: ExecutionContext) {
  const raw = await request.text()
  const ok = await verifySlackSignature(
    env.SLACK_SIGNING_SECRET,
    raw,
    request.headers.get('x-slack-request-timestamp'),
    request.headers.get('x-slack-signature'),
  )
  if (!ok) return new Response('bad signature', { status: 401 })

  const body = JSON.parse(raw)
  if (body.type === 'url_verification') return Response.json({ challenge: body.challenge })
  if (body.type !== 'event_callback') return new Response('ok')

  const event = body.event as SlackEvent
  const botUserId: string | undefined = body.authorizations?.[0]?.user_id
  const origin = url(request)

  // The App Home tab (src/home.ts), drawn fresh each time someone opens it.
  if (event.type === 'app_home_opened') {
    if (event.tab === 'home' && event.user) {
      ctx.waitUntil(publishHome(env, event.user, event.channel ?? null).catch((err) => console.error('could not publish the App Home:', err)))
    }
    // The Messages tab: put one-click suggested prompts at its top (src/suggestions.ts).
    if (event.tab === 'messages' && event.channel) {
      ctx.waitUntil(setSuggestions(env, event.channel, {}).catch((err) => console.warn('could not set suggested prompts:', (err as Error).message)))
    }
    return new Response('ok')
  }

  // The person moved to another channel: suggest prompts about the one they are looking at.
  if (event.type === 'app_context_changed') {
    // Only the person Slack names. No `event.user`: skip it, never guess who is viewing.
    const person = eventPerson(event)
    if (person) {
      ctx.waitUntil(suggestForContext(env, person, viewedChannel(event)).catch((err) => console.warn('could not set suggested prompts:', (err as Error).message)))
    }
    return new Response('ok')
  }

  // Ignore bots (ourselves included), edits, deletes, joins and the like. A message with a file, or
  // a reply also sent to the channel, is still a message from a person. Its files reach Claude when
  // its turn starts (src/files.ts).
  const personSubtypes = new Set(['file_share', 'thread_broadcast'])
  if (event.bot_id || !event.user || event.user === botUserId) return new Response('ok')
  if (event.subtype && !personSubtypes.has(event.subtype)) return new Response('ok')
  if (event.type !== 'app_mention' && event.type !== 'message') return new Response('ok')
  // The Context root at the top of a new code channel quotes the origin message, @mention and all,
  // as the person who opened it. Answering it would start a turn nobody asked for (src/code-channels.ts rule 4).
  if (isContextRoot(event)) return new Response('ok')

  const isDm = event.channel_type === 'im'
  const mentioned = isDm || event.type === 'app_mention' || Boolean(botUserId && event.text?.includes(`<@${botUserId}>`))
  // Watched channels and the channel's default model (src/channels.ts). If D1 cannot answer, the
  // message is handled as if the channel had no settings, and the thread keeps the model it had.
  const settings = await channelSettings(env, event.channel).catch((err) => {
    console.warn(`could not read the settings of ${event.channel}:`, (err as Error).message)
    return null
  })
  // In a watched channel a root message starts a thread as a mention would. A channel is also
  // watched by its name (rule 4 in src/channels.ts); Slack is asked only for a root message that
  // nothing else would start.
  let watched = settings?.watched ?? false
  if (!mentioned && !watched && !event.thread_ts && !isDm) {
    const prefixes = watchPrefixes(env.WATCH_CHANNEL_PREFIXES)
    if (prefixes.length) watched = watchedByName(await channelName(env, event.channel), prefixes)
  }
  const mention = mentioned || startsWatchedThread({ threadTs: event.thread_ts, isDm }, { watched })
  const channelModel = settings ? settings.model : undefined
  // A top-level channel message with no mention is not for us; skip it before touching any state.
  if (!mention && !event.thread_ts) return new Response('ok')

  // In a DM every message is its own thread unless the user replies in one.
  const threadTs = event.thread_ts ?? event.ts
  const files = filesFromEvent(event.files)
  const hasFiles = files.length > 0 || event.subtype === 'file_share'
  const msg = {
    ts: event.ts,
    user: event.user,
    text: stripMention(event.text ?? '', botUserId),
    ...(hasFiles ? { hasFiles } : {}),
    ...(files.length ? { files } : {}),
    ...(typeof event.action_token === 'string' && event.action_token ? { actionToken: event.action_token } : {}),
  }

  const thread = threadStub(env, event.channel, threadTs)

  const command = parseModelCommand(msg.text)
  if (command) {
    const reply = await thread.modelCommand(event.channel, threadTs, origin, msg, command, mention, channelModel)
    if (reply.action === 'reply') {
      ctx.waitUntil(postInThread(env, event.channel, threadTs, reply.text).catch((err) => console.error('could not post the model reply:', err)))
    }
    return new Response('ok')
  }

  const result = await thread.accept(event.channel, threadTs, origin, msg, mention, channelModel)
  if (result.action === 'start') {
    try {
      await env.TURNS.send({ channel: event.channel, threadTs, origin, turn: result.turn })
    } catch (err) {
      // Undo the start and answer 500, so Slack's retry of this event runs it instead of being
      // dropped as a duplicate while the thread waits for a job that was never queued.
      console.error('could not queue the turn:', err)
      await thread.abortStart(result.turn)
      return new Response('queue unavailable', { status: 500 })
    }
  } else if (result.action === 'queued') {
    // Seen, and it joins the next turn once the current one finishes.
    ctx.waitUntil(react(env, event.channel, event.ts, QUEUED_EMOJI))
  } else if (result.action === 'midturn') {
    // Handed to the running turn: Claude reads it at its next tool step and covers it in the same
    // reply (src/thread.ts rule 7). If it does not, it runs as the next turn.
    ctx.waitUntil(react(env, event.channel, event.ts, MIDTURN_EMOJI))
  }
  return new Response('ok')
}

/**
 * A channel's name, kept for 10 minutes per Worker instance, so watching by name (rule 4 in
 * src/channels.ts) costs a busy channel one conversations.info call, not one per message. A failed
 * lookup is not kept: the next message asks again.
 */
const CHANNEL_NAME_TTL_MS = 10 * 60_000
const channelNames = new Map<string, { name: string | undefined; at: number }>()
async function channelName(env: Env, channel: string): Promise<string | undefined> {
  const hit = channelNames.get(channel)
  if (hit && Date.now() - hit.at < CHANNEL_NAME_TTL_MS) return hit.name
  const info = await channelInfo(env, channel)
  if (!info) return undefined
  const name = contextFromInfo(info).name
  if (channelNames.size > 1000) channelNames.clear()
  channelNames.set(channel, { name, at: Date.now() })
  return name
}

async function sandboxCallback(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as {
    turnId?: string
    ok?: boolean
    text?: string
    error?: string
    costUsd?: number
    models?: unknown
    stopped?: boolean
    taken?: unknown
  } | null
  if (!body?.turnId) return Response.json({ ok: false, error: 'missing turnId' }, { status: 400 })

  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body.turnId)
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const { channel, threadTs, turnId, lastTs } = verified.claims
  // Claim the turn FIRST, in one call. Only the first callback for a turn gets past this, so a
  // retry can never post the answer twice. The cost: if Slack refuses the post below, the answer
  // is lost rather than retried, and the thread is told so.
  // `taken` only says which follow-ups Claude read; the thread counts only ones it handed this turn.
  const taken = Array.isArray(body.taken) ? body.taken.filter((t): t is string => typeof t === 'string').slice(0, 200) : []
  const stopped = !body.ok && body.stopped === true
  const last = lastTurn({ ok: body.ok === true, stopped, text: body.text, error: body.error }, Date.now())
  const claim = await threadStub(env, channel, threadTs).finish(turnId, { answered: body.ok === true, taken, last })
  if (!claim.accepted) return Response.json({ ok: true, duplicate: true })

  const text = body.ok
    ? body.text?.trim() || '_(no reply text)_'
    : stopped
      ? `:octagonal_sign: Stopped${claim.stoppedBy ? ` by <@${claim.stoppedBy}>` : ''}. Send a message to carry on.`
      : `:x: The run failed: ${body.error ?? 'unknown error'}`
  try {
    await postInThread(env, channel, threadTs, text)
  } catch (err) {
    console.error(`turn ${turnId}: could not post the answer:`, err)
    await postInThread(env, channel, threadTs, ':warning: I finished, but Slack refused my answer. Ask me to send it again.').catch(() => {})
  }
  // What the turn cost, for a Chief of Staff's Costs page (src/usage.ts). After the answer, so it never
  // delays it (rule 3); a failed post above is caught, so the cost is still kept.
  await keepTurnUsage(env, { turnId, channel, threadTs, ok: body.ok === true, costUsd: body.costUsd, models: body.models })
  // AFTER the answer, never before: deleting first would show a finished turn with no answer.
  if (claim.statusTs) await deleteMessage(env, channel, claim.statusTs)
  const doneEmoji = endsWithQuestion(text) ? QUESTION_EMOJI : DONE_EMOJI
  const finalEmoji = body.ok ? doneEmoji : stopped ? STOPPED_EMOJI : FAILED_EMOJI
  // The thread's top message is ✅ only when nothing is left open in it, like a PR still to merge.
  const openWork =
    finalEmoji === DONE_EMOJI &&
    ((await threadHasActiveFollow(env, { channel, threadTs }).catch(() => false)) ||
      (await pendingWakes(env, { channel, threadTs }).then((w) => w.length > 0).catch(() => false)))
  const threadEmoji = threadStatusEmoji(finalEmoji, openWork)
  // A message that waited for this turn may already have started the next one (finish() starts it),
  // which put 👀 on the top message. Its status wins; this one would put ✅ back beside it.
  const live = await threadStub(env, channel, threadTs).liveView().catch(() => null)
  const topIsOurs = topStatusIsOurs(Boolean(claim.next), live, turnId)
  // When the turn's message IS the top message, it wears the thread's status, unless the next turn owns it.
  if (lastTs !== threadTs || topIsOurs) await react(env, channel, lastTs, lastTs === threadTs ? threadEmoji : finalEmoji, WORKING_EMOJI)
  if (topIsOurs) await setThreadStatus(env, channel, threadTs, lastTs, threadEmoji)
  // Follow-ups this answer covered get no reply of their own, just the tick.
  await Promise.all(claim.folded.map((m) => react(env, channel, m.ts, DONE_EMOJI, MIDTURN_EMOJI)))
  console.log(`turn ${turnId} delivered ok=${body.ok} cost=${body.costUsd ?? '?'}`)
  return Response.json({ ok: true })
}

async function keepTurnUsage(env: Env, t: { turnId: string; channel: string; threadTs: string; ok: boolean; costUsd: unknown; models: unknown }) {
  try {
    // Rule 4 in src/usage.ts: a name only for a channel Slack calls public; never a private one's.
    const info = await channelInfo(env, t.channel).catch(() => null)
    await recordTurnUsage(env, {
      turn_id: t.turnId,
      channel: t.channel,
      channel_name: publicChannelName(info),
      thread_ts: t.threadTs,
      at: Date.now(),
      ok: t.ok,
      cost_usd: checkCost(t.costUsd),
      models: checkModels(t.models),
    })
  } catch (err) {
    console.warn(`turn ${t.turnId}: could not keep its cost:`, (err as Error).message)
  }
}

/**
 * A progress report from the sandbox: edits the turn's status message, and answers whether to stop.
 * The thread, the status message and the clock come from the token and the thread's own records;
 * the body only says what Claude is doing, and src/status.ts caps and escapes that.
 */
async function sandboxProgress(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string; activity?: unknown; steps?: unknown } | null
  if (!body?.turnId) return Response.json({ ok: false, error: 'missing turnId' }, { status: 400 })

  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body.turnId)
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const { channel, threadTs, turnId } = verified.claims
  const thread = threadStub(env, channel, threadTs)
  const view = await thread.progress(turnId)
  // The thread is done with this turn (finished, or given up on): nothing to show, so stop.
  if (!view.running) return Response.json({ ok: true, stop: true })
  // What Claude did since the last report, for the live transcript page (src/live.ts). Kept only
  // for the turn running in the token's thread; a failure costs the page a few lines, never the turn.
  const entries = checkLiveEntries((body as { events?: unknown }).events, Date.now())
  if (entries.length) await thread.appendLive(turnId, entries).catch((err) => console.warn(`turn ${turnId}: could not keep live entries:`, err.message))
  // Stopping: leave the "Stopping…" line alone and tell the sandbox.
  if (view.stop) return Response.json({ ok: true, stop: true })
  // Follow-ups for this turn (rule 7 in src/thread.ts). They come from this thread's own records,
  // so a sandbox only ever sees messages from its own thread.
  // `cos` marks the owner's Chief of Staff (src/prompt.ts isCosPost), so box/inbox.mjs labels it too.
  const owner = env.OWNER_SLACK_USER?.trim() || undefined
  const messages = view.inbox.map(({ ts, user, text }) => ({ ts, user, text, ...(isCosPost(owner, user, text) ? { cos: true } : {}) }))

  if (view.statusTs && body.activity !== undefined) {
    const line = statusLine({
      activity: body.activity as string,
      steps: typeof body.steps === 'number' ? body.steps : undefined,
      elapsedMs: Date.now() - view.startedAt,
    })
    await updateMessage(env, {
      channel,
      ts: view.statusTs,
      text: 'Working…',
      blocks: statusBlocks({ line, followUrl: followUrl(uiOrigin(env), channel, threadTs), turnId }),
    }).catch((err) => console.warn(`turn ${turnId}: could not update the status:`, err.message))
  }
  return Response.json({ ok: true, stop: false, messages })
}

/**
 * Slack's interactivity requests (button clicks), form-encoded with the JSON in `payload`. The one
 * button is Stop (src/status.ts). It marks the turn (src/thread.ts rule 6) and the sandbox ends it
 * on its next progress report. Anyone who can see the thread can press it, as anyone can talk to
 * the bot.
 */
async function slackInteractive(request: Request, env: Env, ctx: ExecutionContext) {
  const raw = await request.text()
  const ok = await verifySlackSignature(
    env.SLACK_SIGNING_SECRET,
    raw,
    request.headers.get('x-slack-request-timestamp'),
    request.headers.get('x-slack-signature'),
  )
  if (!ok) return new Response('bad signature', { status: 401 })

  let payload: unknown = null
  try {
    payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? 'null')
  } catch {
    return new Response('bad payload', { status: 400 })
  }
  const click = parseStopClick(payload)
  if (!click) return new Response('')

  const result = await threadStub(env, click.channel, click.threadTs).requestStop(click.turnId, click.user)
  if (result.action === 'stopping') {
    // Drops the button in the same edit (chat.update keeps only the blocks it is sent).
    const line = `:octagonal_sign: Stopping… (asked by <@${click.user}>)`
    ctx.waitUntil(
      updateMessage(env, {
        channel: click.channel,
        ts: click.messageTs,
        text: 'Stopping…',
        blocks: statusBlocks({ line, followUrl: followUrl(uiOrigin(env), click.channel, click.threadTs), turnId: null }),
      }).catch((err) => console.warn('could not show Stopping…:', err.message)),
    )
  } else if (result.action === 'not-running' && click.responseUrl) {
    ctx.waitUntil(
      fetch(click.responseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text: 'That run has already finished.' }),
      }).catch(() => {}),
    )
  }
  return new Response('')
}

/**
 * One file from the thread, for the runner (box/files.mjs). The grant names the file, channel and
 * thread (src/files.ts); Slack is asked whether the file is still in that channel before a byte
 * moves. The bytes stream through and are never held here.
 */
async function sandboxFile(request: Request, env: Env) {
  const grant = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyFileGrant(env.CALLBACK_SECRET, grant)
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })
  const { channel, fileId } = verified.claims

  let file: Record<string, unknown> | null
  try {
    file = await fileInfo(env, fileId)
  } catch (err) {
    // missing_scope here means the app was not reinstalled after files:read was added.
    return Response.json({ ok: false, error: (err as Error).message }, { status: 502 })
  }
  if (!file || !fileSharedIn(file, channel)) return Response.json({ ok: false, error: 'file is not in this channel' }, { status: 403 })
  if (hostedOutsideSlack(file)) return Response.json({ ok: false, error: 'hosted outside Slack' }, { status: 422 })
  if (typeof file.size === 'number' && file.size > MAX_FILE_BYTES) return Response.json({ ok: false, error: 'too large' }, { status: 413 })
  const source = (file.url_private_download ?? file.url_private) as string | undefined
  if (!source) return Response.json({ ok: false, error: 'Slack gave no download link' }, { status: 502 })

  const upstream = await fetch(source, { headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } })
  if (!upstream.ok || !upstream.body) return Response.json({ ok: false, error: `Slack answered ${upstream.status}` }, { status: 502 })
  if (looksLikeSignInPage(upstream.headers, file)) {
    await upstream.body.cancel()
    return Response.json({ ok: false, error: 'Slack sent its sign-in page: reinstall the app so the token has files:read' }, { status: 502 })
  }
  return new Response(upstream.body, { headers: downloadHeaders(upstream.headers, file) })
}

/**
 * A file from Claude (box/tools.mjs upload), posted into its own thread. Checked before the body is
 * read; the channel and thread come from the token only.
 */
async function sandboxUpload(request: Request, env: Env) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, request.headers.get('x-turn-id') ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkUpload({
    contentLength: request.headers.get('content-length'),
    filename: request.headers.get('x-filename'),
    title: request.headers.get('x-title'),
    comment: request.headers.get('x-comment'),
  })
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: checked.status })

  const { channel, threadTs, turnId } = verified.claims
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength !== checked.size) return Response.json({ ok: false, error: 'body does not match content-length' }, { status: 400 })
  try {
    const permalink = await uploadToThread(env, { channel, threadTs, bytes, ...checked.upload })
    console.log(`turn ${turnId} posted a file (${bytes.byteLength} bytes)`)
    return Response.json({ ok: true, permalink })
  } catch (err) {
    console.error(`turn ${turnId}: upload failed:`, err)
    return Response.json({ ok: false, error: (err as Error).message }, { status: 502 })
  }
}

/**
 * A canvas from Claude (box/tools.mjs canvas): made, shared with the channel, linked in the thread.
 * If Slack refuses the canvas (a Free workspace cannot make standalone canvases), the same Markdown
 * is uploaded into the thread as a file instead, and the answer says so (`fallback: 'file'`).
 */
async function sandboxCanvas(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkCanvas(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  try {
    const { permalink } = await createCanvas(env, { channel, title: checked.title, markdown: checked.markdown })
    // Already Slack mrkdwn (a <link|title>), so it skips the Markdown conversion postInThread does.
    await postMessage(env, { channel, thread_ts: threadTs, text: canvasLinkText(checked.title, permalink) })
    console.log(`turn ${turnId} made a canvas`)
    return Response.json({ ok: true, permalink })
  } catch (err) {
    const reason = (err as Error).message
    console.error(`turn ${turnId}: canvas failed, posting it as a file:`, err)
    try {
      const bytes = new TextEncoder().encode(checked.markdown).buffer as ArrayBuffer
      const permalink = await uploadToThread(env, {
        channel,
        threadTs,
        bytes,
        filename: canvasFileName(checked.title),
        title: checked.title,
        comment: canvasFallbackComment(reason),
      })
      console.log(`turn ${turnId} posted a canvas as a file`)
      return Response.json({ ok: true, permalink, fallback: 'file', reason })
    } catch (err2) {
      console.error(`turn ${turnId}: canvas file fallback failed too:`, err2)
      return Response.json({ ok: false, error: `${reason}; posting it as a file failed too: ${(err2 as Error).message}` }, { status: 502 })
    }
  }
}

/**
 * Workspace search for Claude (box/tools.mjs search), PUBLIC CHANNELS ONLY (src/search.ts). The
 * token says which thread and turn; Slack's search permission comes from that thread's own records,
 * and every result is checked to be from a public channel before it leaves.
 */
async function sandboxSearch(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkSearch(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  const view = await threadStub(env, channel, threadTs).searchView(turnId)
  if (!view.running) return Response.json({ ok: false, error: 'this turn is over' }, { status: 409 })

  let json: Record<string, unknown>
  try {
    json = await slackApi(env, 'assistant.search.context', searchArgs(checked.query, checked.limit, view.actionToken))
  } catch (err) {
    const error = searchErrorHint((err as Error).message, Boolean(view.actionToken))
    console.warn(`turn ${turnId}: search refused: ${error}`)
    return Response.json({ ok: false, error }, { status: 502 })
  }
  const { hits, dropped } = await publicOnly(resultsOf(json).map(normalise), (id) => channelInfo(env, id))
  if (dropped) console.warn(`turn ${turnId}: search dropped ${dropped} result(s) not from a public channel`)
  return Response.json({ ok: true, results: hits })
}

/**
 * Routines for Claude (box/tools.mjs routine). The channel comes from the token, so a thread can
 * only make, list, pause or delete its own channel's routines (src/routines.ts rule 1); the creator
 * is whoever sent the running turn's newest message, from the thread's own records.
 */
async function sandboxRoutines(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkRoutineAction(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  const view = await threadStub(env, channel, threadTs).authorView(turnId)
  if (!view.running) return Response.json({ ok: false, error: 'this turn is over' }, { status: 409 })

  const action = checked.value
  if (action.action === 'list') return Response.json({ ok: true, routines: await listRoutines(env, channel) })
  if (action.action === 'create') {
    // No time zone given: the person's own Slack time zone, so "9am" means their 9am.
    let timezone = action.timezone
    if (!timezone && view.author) {
      const tz = checkTimezone(await userTimezone(env, view.author))
      if (tz.ok) timezone = tz.value
    }
    if (action.dryRun) {
      const cron = parseCron(action.cron)
      if (!cron.ok) return Response.json({ ok: false, error: cron.error }, { status: 400 })
      const tz = timezone ?? 'UTC'
      return Response.json({ ok: true, dryRun: true, preview: { cron: action.cron, timezone: tz, model: action.model ?? null, ...previewRuns(cron.value, tz, Date.now()) } })
    }
    // The same routine again (a retried call) is the one already there, not a second one.
    const same = findSameRoutine(await listRoutines(env, channel), {
      prompt: action.prompt,
      cron: action.cron,
      timezone: timezone ?? 'UTC',
      model: action.model ?? null,
    })
    if (same) return Response.json({ ok: true, existing: true, routine: same })
    const routine = await createRoutine(env, {
      channel,
      prompt: action.prompt,
      cron: action.cron,
      timezone: timezone ?? 'UTC',
      model: action.model ?? null,
      origin: url(request),
      createdBy: view.author ?? null,
      createdThreadTs: threadTs,
    })
    console.log(`turn ${turnId} made routine ${routine.id} in ${channel}`)
    return Response.json({ ok: true, routine: routineView(routine) })
  }
  if (action.action === 'delete') {
    const deleted = await deleteRoutine(env, channel, action.id)
    if (!deleted) return Response.json({ ok: false, error: `no routine ${action.id} in this channel` }, { status: 404 })
    console.log(`turn ${turnId} deleted routine ${action.id}`)
    return Response.json({ ok: true })
  }
  const routine = await setRoutineStatus(env, channel, action.id, action.action === 'pause' ? 'paused' : 'active')
  if (!routine) return Response.json({ ok: false, error: `no routine ${action.id} in this channel` }, { status: 404 })
  return Response.json({ ok: true, routine })
}

/**
 * One-off wakes for Claude (box/tools.mjs wake), src/wakes.ts. The thread comes from the token, so
 * a turn can only set, list or cancel its own thread's wakes (rule 1). Times are read in the
 * person's Slack time zone unless --tz says otherwise.
 */
async function sandboxWakes(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkWakeAction(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  const thread = { channel, threadTs }
  const view = await threadStub(env, channel, threadTs).authorView(turnId)
  if (!view.running) return Response.json({ ok: false, error: 'this turn is over' }, { status: 409 })

  const action = checked.value
  let timezone = action.action === 'create' ? action.timezone : undefined
  if (!timezone && view.author) {
    const tz = checkTimezone(await userTimezone(env, view.author))
    if (tz.ok) timezone = tz.value
  }
  const tz = timezone ?? 'UTC'

  if (action.action === 'list') return Response.json({ ok: true, wakes: (await pendingWakes(env, thread)).map((w) => wakeView(w, tz)) })
  if (action.action === 'cancel') {
    if (!(await cancelWake(env, thread, action.id))) return Response.json({ ok: false, error: `no pending wake ${action.id} in this thread` }, { status: 404 })
    return Response.json({ ok: true })
  }

  const now = Date.now()
  const when = resolveWhen(action, tz, now)
  if (!when.ok) return Response.json({ ok: false, error: when.error }, { status: 400 })
  const due = checkDue(when.value, now)
  if (!due.ok) return Response.json({ ok: false, error: due.error }, { status: 400 })
  if (action.dryRun) return Response.json({ ok: true, dryRun: true, due: formatRunTime(due.value, tz), dueAt: due.value })
  const pending = await pendingWakes(env, thread)
  if (pending.length >= MAX_PENDING) {
    return Response.json({ ok: false, error: `this thread already has ${MAX_PENDING} pending wakes`, hint: 'Cancel one with `wake cancel <id>` first.' }, { status: 409 })
  }
  // Rule 6: at most MAX_WAKES_PER_DAY wakes per thread per UTC day.
  const capped = await checkWakeDayCap(env, thread, due.value)
  if (capped) {
    return Response.json({ ok: false, error: capped, hint: 'Pick another day, cancel one with `wake cancel <id>`, or tell the person to @mention you when it is time.' }, { status: 409 })
  }
  const wake = await createWake(env, { channel, threadTs, origin: url(request), note: action.note, createdBy: view.author ?? null, dueAt: due.value }, now)
  console.log(`turn ${turnId} set wake ${wake.id} for ${new Date(wake.due_at).toISOString()}`)
  return Response.json({ ok: true, wake: wakeView(wake, tz) })
}

/**
 * Following a PR for Claude (box/tools.mjs follow-pr), rule 1 in src/pr-follow.ts. The thread
 * comes from the token, and GitHub is asked that the PR is open and was opened by our App, so a
 * thread can only follow the bot's own PRs and only for itself. Never the memory repo.
 */
async function sandboxFollowPr(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkFollowAction(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  const view = await threadStub(env, channel, threadTs).authorView(turnId)
  if (!view.running) return Response.json({ ok: false, error: 'this turn is over' }, { status: 409 })

  const { action, pr } = checked.value
  if (action === 'unfollow') {
    if (!(await unfollowPr(env, pr, { channel, threadTs }))) {
      return Response.json({ ok: false, error: `this thread does not follow ${prName(pr)}` }, { status: 404 })
    }
    return Response.json({ ok: true })
  }

  const memory = parseRepo(env.MEMORY_REPO)
  if (memory && `${memory.owner}/${memory.name}`.toLowerCase() === pr.repo) {
    return Response.json({ ok: false, error: 'the memory repo is never followed' }, { status: 403 })
  }
  let pull: Record<string, any> | null
  let botLogin: string
  try {
    ;[pull, botLogin] = await Promise.all([getPull(env, pr.repo, pr.number), appBotLogin(env)])
  } catch (err) {
    console.error(`turn ${turnId}: could not read ${prName(pr)}:`, err)
    return Response.json({ ok: false, error: (err as Error).message }, { status: 502 })
  }
  const refusal = followRefusal(pull, botLogin)
  if (refusal) return Response.json({ ok: false, error: refusal }, { status: 403 })

  await followPr(env, {
    ...pr,
    channel,
    threadTs,
    origin: url(request),
    url: typeof pull!.html_url === 'string' ? pull!.html_url : `https://github.com/${pr.repo}/pull/${pr.number}`,
    title: typeof pull!.title === 'string' ? pull!.title.slice(0, 200) : null,
    followedBy: view.author ?? null,
  })
  console.log(`turn ${turnId} follows ${prName(pr)}`)
  return Response.json({ ok: true, webhook: Boolean(env.GITHUB_WEBHOOK_SECRET) })
}

/**
 * Slack code channels for Claude (box/tools.mjs code-channel), src/code-channels.ts. The calling
 * thread comes from the token: a new channel's origin is that thread, a summary goes where Slack
 * says the channel came from, and the feature-off note goes into that thread once.
 */
async function sandboxCodeChannel(request: Request, env: Env) {
  const body = (await request.json().catch(() => null)) as { turnId?: string } | null
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, body?.turnId ?? '', Date.now(), 'tools')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const checked = checkCodeChannelAction(body)
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  const thread = threadStub(env, channel, threadTs)
  const view = await thread.authorView(turnId)
  if (!view.running) return Response.json({ ok: false, error: 'this turn is over' }, { status: 409 })

  const answer = await codeChannelAction(
    {
      slack: (method, args) => slackApi(env, method, args),
      postInThread: (c, ts, text) => postInThread(env, c, ts, text),
      postInChannel: (c, text) => postInChannel(env, c, text),
      noteOnce: (key) => thread.noteOnce(turnId, key),
    },
    { channel, threadTs, ...(view.author ? { author: view.author } : {}) },
    checked.value,
  )
  if (!answer.body.ok) console.warn(`turn ${turnId}: code-channel ${checked.value.action} refused: ${answer.body.error}`)
  return Response.json(answer.body, { status: answer.status })
}

/**
 * The channel's memory notes, for the runner (box/memory.mjs). The folder comes from the token's
 * channel only (src/memory.ts), so a sandbox reads its own channel's notes and no one else's.
 */
async function sandboxMemoryPull(request: Request, env: Env) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, request.headers.get('x-turn-id') ?? '')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })
  const { channel, turnId } = verified.claims
  try {
    const files = await pullMemory(env, channel)
    return Response.json({ ok: true, files: files.map(({ path, content }) => ({ path, content })) })
  } catch (err) {
    console.error(`turn ${turnId}: memory pull failed:`, err)
    return Response.json({ ok: false, error: (err as Error).message }, { status: 502 })
  }
}

/** What Claude changed in its notes, committed to the token's channel folder (src/memory-store.ts). */
async function sandboxMemoryPush(request: Request, env: Env) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, request.headers.get('x-turn-id') ?? '')
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })
  // JSON escaping can double the text, plus paths and shas; anything past that is not memory.
  if (Number(request.headers.get('content-length') ?? 0) > 3 * MAX_TOTAL_BYTES) {
    return Response.json({ ok: false, error: 'too large' }, { status: 413 })
  }
  const checked = checkPush(await request.json().catch(() => null))
  if (!checked.ok) return Response.json({ ok: false, error: checked.error }, { status: 400 })

  const { channel, threadTs, turnId } = verified.claims
  try {
    const commit = await pushMemory(env, { channel, threadTs, turnId }, checked.push)
    console.log(`turn ${turnId}: memory ${commit ? `committed ${commit}` : 'unchanged'}`)
    return Response.json({ ok: true, commit })
  } catch (err) {
    console.error(`turn ${turnId}: memory push failed:`, err)
    return Response.json({ ok: false, error: (err as Error).message }, { status: 502 })
  }
}

/**
 * Stores one turn's transcript in R2. The body is the gzipped JSONL; the key comes from the
 * token's claims only (src/transcripts.ts), so a sandbox can write its own thread's backups and
 * nothing else. Each turn writes its own object once: a second upload for the same turn is refused,
 * and nothing here can delete or replace one.
 */
async function sandboxTranscript(request: Request, env: Env) {
  const turnId = request.headers.get('x-turn-id') ?? ''
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  const verified = await verifyCallbackToken(env.CALLBACK_SECRET, token, turnId)
  if (!verified.ok) return Response.json({ ok: false, error: verified.reason }, { status: 401 })

  const refused = checkTranscriptSize(request.headers.get('content-length'))
  if (refused) return Response.json({ ok: false, error: refused.error }, { status: refused.status })

  const { claims } = verified
  const key = transcriptKey(claims)
  // Write-once: a backup is never replaced, so a leaked reply token cannot swap a stored one later.
  if (await env.TRANSCRIPTS.head(key)) return Response.json({ ok: false, error: 'this turn\'s transcript is already stored' }, { status: 409 })
  const body = await request.arrayBuffer()
  await env.TRANSCRIPTS.put(key, body, {
    httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
    customMetadata: { channel: claims.channel, threadTs: claims.threadTs, turnId: claims.turnId },
  })
  // The bytes are safe in R2 now. A failed index row costs the page a listing, not the backup.
  await recordTranscript(env, {
    key,
    channel: claims.channel,
    thread_ts: claims.threadTs,
    turn_id: claims.turnId,
    bytes: body.byteLength,
    created_at: Date.now(),
  }).catch((err) => console.error(`turn ${claims.turnId}: could not index the transcript:`, err))
  console.log(`turn ${claims.turnId} transcript stored ${key} (${body.byteLength} bytes)`)
  return Response.json({ ok: true, key })
}

function stripMention(text: string, botUserId?: string) {
  return botUserId ? text.replaceAll(`<@${botUserId}>`, '').trim() : text.trim()
}

function url(request: Request) {
  return new URL(request.url).origin
}
