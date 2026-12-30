#!/usr/bin/env node
// Claude's tools for its own Slack thread. Claude runs them with Bash:
//
//   node ~/.agent/tools.mjs upload <file> [--title "Title"] [--comment "A line about it"]
//   node ~/.agent/tools.mjs canvas <markdown-file> --title "Title"
//   node ~/.agent/tools.mjs search "<question or words>" [--limit 10]
//   node ~/.agent/tools.mjs routine create --cron "0 9 * * 1" [--tz Europe/London] [--model sonnet] --prompt "What to do"
//   node ~/.agent/tools.mjs routine list | pause <id> | resume <id> | delete <id>
//   node ~/.agent/tools.mjs wake create (--in 2h | --at 15:00) --note "…" [--tz Area/City] [--dry-run] | list | cancel <id>
//   node ~/.agent/tools.mjs follow-pr <PR link> | unfollow-pr <PR link>
//   node ~/.agent/tools.mjs code-channel create "<name>" | post <C…> "<text>" | status <C…> <status>
//   node ~/.agent/tools.mjs code-channel view <C…> <file> [--type html|diff|block_kit] [--name "Tab"] [--key k]
//   node ~/.agent/tools.mjs code-channel archive <C…> | summary "<text>"
//   node ~/.agent/tools.mjs help [command]      (any command also takes --json)
//
// code-channel drives a Slack code channel (beta). There is no delete. A turn inside a code channel
// cannot open another one. If Slack says the feature is off, the thread is told once and the
// command says to keep working in the thread (src/code-channels.ts).
//
// wake makes THIS thread come back once, at a time, with Claude's note (src/wakes.ts).
//
// follow-pr makes GitHub wake THIS thread when the PR's CI fails or a person reviews or comments on
// it, until it is merged or closed. Only PRs this bot opened can be followed (src/pr-follow.ts).
//
// routine works on THIS channel's routines only: the Worker takes the channel from the token. Each
// run posts a new thread in the channel and starts a turn there (src/routines.ts).
//
// search reads PUBLIC channels only: the Worker asks Slack for public channels and drops anything
// else before it answers (src/search.ts).
//
// Each calls a Worker door with this turn's `tools` token (AGENT_TOOLS_TOKEN). The Worker holds the
// Slack token and picks the channel and thread from the token, so these can only post into the
// thread this sandbox belongs to. The token cannot deliver the turn's answer or stop the turn.

import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

export const USAGE = [
  'Usage:',
  '  node ~/.agent/tools.mjs upload <file> [--title "Title"] [--comment "A line about it"]',
  '  node ~/.agent/tools.mjs canvas <markdown-file> --title "Title"',
  '  node ~/.agent/tools.mjs search "<question or words>" [--limit 10]',
  '  node ~/.agent/tools.mjs routine create --cron "0 9 * * 1" [--tz Europe/London] [--model sonnet] --prompt "What to do" [--dry-run]',
  '  node ~/.agent/tools.mjs routine list',
  '  node ~/.agent/tools.mjs routine pause|resume|delete <id>',
  '  node ~/.agent/tools.mjs wake create (--in 2h | --at 15:00) --note "What to do then" [--tz Europe/London] [--dry-run]',
  '  node ~/.agent/tools.mjs wake list | cancel <id>',
  '  node ~/.agent/tools.mjs follow-pr <PR link>',
  '  node ~/.agent/tools.mjs unfollow-pr <PR link>',
  '  node ~/.agent/tools.mjs code-channel create "<name>"',
  '  node ~/.agent/tools.mjs code-channel post <channel id> "<text>"',
  '  node ~/.agent/tools.mjs code-channel view <channel id> <file> [--type html|diff|block_kit] [--name "Tab"] [--key key] [--base main] [--head branch]',
  '  node ~/.agent/tools.mjs code-channel status <channel id> processing|active|suspended',
  '  node ~/.agent/tools.mjs code-channel archive <channel id>',
  '  node ~/.agent/tools.mjs code-channel summary "<text>"',
  '  node ~/.agent/tools.mjs help [command]',
].join('\n')

/**
 * `help <command>`: when to reach for each command, and a line to copy. Written for the agent that
 * runs them, so it says when to use one, not only what it is.
 */
export const HELP = {
  upload: [
    'upload <file> [--title "Title"] [--comment "A line about it"]',
    'Use when: the answer is a file (a report, chart, patch, log). Posts into this thread only.',
    'Example: node ~/.agent/tools.mjs upload report.pdf --title "Q3 report" --comment "Numbers to 30 Sep"',
  ],
  canvas: [
    'canvas <markdown-file> --title "Title"',
    'Use when: the answer is a long doc people will read or edit. Posts its link in this thread (as a Markdown file if Slack refuses canvases).',
    'Example: node ~/.agent/tools.mjs canvas plan.md --title "Launch plan"',
  ],
  search: [
    'search "<question>" [--limit 1-20]',
    'Use when: someone asks what was said elsewhere. PUBLIC channels only; needs a turn started by an @mention or DM.',
    'A plain question beats keywords. Slack rate-limits it: a few searches per question at most.',
    'Example: node ~/.agent/tools.mjs search "what did we decide about the launch date?" --limit 10',
  ],
  routine: [
    'routine create --cron "<5 fields>" [--tz Area/City] [--model sonnet|haiku|opus] --prompt "What to do" [--dry-run]',
    'routine list | pause <id> | resume <id> | delete <id>',
    'Use when: someone wants a task to run on a schedule. Each run is a new thread in this channel with only memory notes,',
    'so write the prompt to stand on its own. Creating the same routine twice returns the first one.',
    '--dry-run shows the next runs and runs per week without saving: use it when unsure of a cron, or before anything more often than hourly.',
    'Example: node ~/.agent/tools.mjs routine create --cron "0 9 * * 1-5" --tz Europe/London --prompt "Check open PRs in owner/repo and list stale ones"',
  ],
  wake: [
    'wake create (--in 2h | --at 15:00 | --at "2026-12-12 09:00") --note "What to do then" [--tz Area/City] [--dry-run]',
    'wake list | cancel <id>',
    'Use when: you need to come back to THIS thread later, once (a deploy, a job, a promise to check). The note is for',
    'your future self: write what to check and what to reply. For something that repeats, make a routine. At most 10 pending, 6 a day (UTC).',
    'Example: node ~/.agent/tools.mjs wake create --in 2h --note "Check the deploy of owner/repo finished; reply with its status"',
  ],
  'follow-pr': [
    'follow-pr <PR link> | unfollow-pr <PR link>',
    'Use when: you just opened a PR. GitHub wakes this thread on a failed check, a review or a comment (3 wakes a day at most),',
    'until it is merged or closed. Only PRs this bot opened.',
    'Example: node ~/.agent/tools.mjs follow-pr https://github.com/owner/repo/pull/12',
  ],
  'code-channel': [
    'code-channel create "<name>" | post <C…> "<text>" | view <C…> <file> [--type html|diff|block_kit] [--name "Tab"] [--key k]',
    'code-channel status <C…> processing|active|suspended | archive <C…> | summary "<text>"',
    'Use when: someone asks for one, or a long build is easier to follow there. Slack beta; NOT AVAILABLE means stay in the thread.',
    'Example: node ~/.agent/tools.mjs code-channel view C0123 page.html --name "Preview" --key preview',
  ],
}
HELP['unfollow-pr'] = HELP['follow-pr']

export const GLOBAL_HELP = [
  'Every command also takes --json: print the Worker\'s answer as JSON instead of a sentence.',
  'help <command> says when to use one and gives an example.',
].join('\n')

export function helpFor(topic) {
  if (!topic) return `${USAGE}\n\n${GLOBAL_HELP}`
  const lines = HELP[topic]
  if (!lines) return `no help for ${topic}${suggest(topic)}\n\n${USAGE}`
  return lines.join('\n')
}

/** " Did you mean X?" for a near miss, so a typo costs one retry, not a read of the usage. */
export function suggest(word) {
  const names = Object.keys(HELP)
  const best = names
    .map((n) => [n, distance(String(word), n)])
    .sort((a, b) => a[1] - b[1])[0]
  return best && best[1] <= 2 ? `. Did you mean ${best[0]}?` : ''
}

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = cur
    }
  }
  return row[b.length]
}

const CODE_ACTIONS = ['create', 'post', 'view', 'status', 'archive', 'summary']
const VIEW_FLAGS = { '--type': 'type', '--name': 'tab', '--key': 'key', '--base': 'base', '--head': 'head' }

/** `code-channel <action> ...`: the Worker checks the channel ids, the sizes and the fields. */
function parseCodeChannel(rest) {
  const [action, ...args] = rest
  if (!CODE_ACTIONS.includes(action)) {
    return { error: action ? `unknown code-channel action ${action}; the actions are ${CODE_ACTIONS.join(', ')}` : `code-channel needs an action: ${CODE_ACTIONS.join(', ')}` }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const name = VIEW_FLAGS[args[i]]
    if (name && action === 'view') {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      flags[name] = args[++i]
    } else if (args[i].startsWith('--')) {
      return { error: `unknown option ${args[i]} for code-channel ${action}` }
    } else {
      positional.push(args[i])
    }
  }
  const want = { create: ['name'], post: ['channel', 'text'], view: ['channel', 'path'], status: ['channel', 'status'], archive: ['channel'], summary: ['text'] }[action]
  if (positional.length !== want.length) return { error: `code-channel ${action} takes ${want.join(' and ')}; quote text` }
  const out = { command: 'code-channel', action }
  want.forEach((key, i) => (out[key] = positional[i]))
  if (action === 'view') {
    if (flags.type && !['html', 'diff', 'block_kit'].includes(flags.type)) return { error: '--type is html, diff or block_kit' }
    Object.assign(out, flags)
  }
  return out
}

/** The tab the Worker gets: a block_kit file is a JSON array of blocks (or `{ "blocks": [...] }`). */
export function viewFrom(cmd, fileText) {
  const view = { type: cmd.type ?? 'html' }
  if (cmd.tab) view.name = cmd.tab
  if (cmd.key) view.view_key = cmd.key
  if (view.type === 'block_kit') {
    let parsed
    try {
      parsed = JSON.parse(fileText)
    } catch {
      throw new Error(`${cmd.path} is not JSON; a block_kit tab is a JSON array of blocks`)
    }
    view.blocks = Array.isArray(parsed) ? parsed : parsed?.blocks
    return view
  }
  view.content = fileText
  if (view.type === 'diff') {
    if (cmd.base) view.base_branch = cmd.base
    if (cmd.head) view.head_branch = cmd.head
  }
  return view
}

const WAKE_FLAGS = { '--in': 'in', '--at': 'at', '--note': 'note', '--tz': 'timezone' }

/** `wake <action> ...`: the Worker reads the time and checks the limits. */
function parseWake(rest) {
  const [action, ...args] = rest
  if (!['create', 'list', 'cancel'].includes(action)) {
    return { error: action ? `unknown wake action ${action}; the actions are create, list and cancel` : 'wake needs an action: create, list or cancel' }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run' && action === 'create') {
      flags.dryRun = true
      continue
    }
    const name = WAKE_FLAGS[args[i]]
    if (name && action === 'create') {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      flags[name] = args[++i]
    } else if (args[i].startsWith('--')) {
      return { error: `unknown option ${args[i]} for wake ${action}` }
    } else {
      positional.push(args[i])
    }
  }
  if (action === 'create') {
    if (positional.length) return { error: 'wake create takes only --in or --at, --note, --tz and --dry-run; quote each value' }
    if (Boolean(flags.in) === Boolean(flags.at)) return { error: 'wake create needs one of --in (such as 2h) or --at (such as 15:00)' }
    if (!flags.note?.trim()) return { error: 'wake create needs --note: what to do when it fires' }
    return { command: 'wake', action, ...flags }
  }
  if (action === 'list') return positional.length ? { error: 'wake list takes nothing else' } : { command: 'wake', action }
  if (positional.length !== 1) return { error: 'wake cancel takes one wake id' }
  return { command: 'wake', action, id: positional[0] }
}

const ROUTINE_FLAGS = { '--cron': 'cron', '--tz': 'timezone', '--model': 'model', '--prompt': 'prompt' }

/** `routine <action> ...`: the Worker checks the cron, the time zone and the model. */
function parseRoutine(rest) {
  const [action, ...args] = rest
  if (!['create', 'list', 'pause', 'resume', 'delete'].includes(action)) {
    return { error: action ? `unknown routine action ${action}` : 'routine needs an action: create, list, pause, resume or delete' }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run' && action === 'create') {
      flags.dryRun = true
      continue
    }
    const name = ROUTINE_FLAGS[args[i]]
    if (name) {
      if (i + 1 >= args.length) return { error: `${args[i]} needs a value` }
      flags[name] = args[++i]
    } else if (args[i].startsWith('--')) {
      return { error: `unknown option ${args[i]}` }
    } else {
      positional.push(args[i])
    }
  }
  if (action === 'create') {
    if (positional.length) return { error: 'routine create takes only --cron, --tz, --model, --prompt and --dry-run; quote each value' }
    if (!flags.cron) return { error: 'routine create needs --cron, such as "0 9 * * 1" (Mondays 9:00)' }
    if (!flags.prompt?.trim()) return { error: 'routine create needs --prompt: what to do on each run' }
    return { command: 'routine', action, ...flags }
  }
  if (Object.keys(flags).length) return { error: `routine ${action} takes no options` }
  if (action === 'list') {
    if (positional.length) return { error: 'routine list takes nothing else' }
    return { command: 'routine', action }
  }
  if (positional.length !== 1) return { error: `routine ${action} takes one routine id` }
  return { command: 'routine', action, id: positional[0] }
}

/** Reads the command line. Returns the command, or `{ error }` with what is wrong. */
export function parseArgs(argv) {
  // --json and --help work anywhere on the line; a quoted value that is exactly "--json" is rare
  // enough to accept that trade.
  const json = argv.includes('--json')
  const args = argv.filter((a) => a !== '--json')
  if (args[0] === 'help' || args.includes('--help') || args[0] === '-h') {
    const topic = args[0] === 'help' ? args[1] : args[0] === '--help' || args[0] === '-h' ? undefined : args[0]
    return { command: 'help', topic }
  }
  const cmd = parseCommand(args)
  return json && !cmd.error ? { ...cmd, json: true } : cmd
}

function parseCommand(argv) {
  const [command, ...rest] = argv
  if (command === 'routine') return parseRoutine(rest)
  if (command === 'code-channel') return parseCodeChannel(rest)
  if (command === 'wake') return parseWake(rest)
  if (command === 'follow-pr' || command === 'unfollow-pr') {
    // The Worker checks the link; here only its shape.
    if (rest.length !== 1 || rest[0].startsWith('--')) return { error: `${command} takes one PR link, such as https://github.com/owner/repo/pull/12` }
    return { command, pr: rest[0] }
  }
  const flags = {}
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--title' || arg === '--comment' || arg === '--limit') {
      if (i + 1 >= rest.length) return { error: `${arg} needs a value` }
      flags[arg.slice(2)] = rest[++i]
    } else if (arg.startsWith('--')) {
      return { error: `unknown option ${arg}` }
    } else {
      positional.push(arg)
    }
  }
  if (command !== 'search' && flags.limit !== undefined) return { error: `${command ?? 'that'} takes no --limit` }
  if (command === 'search') {
    if (positional.length !== 1 || !positional[0].trim()) return { error: 'search takes one query; quote it' }
    if (flags.title || flags.comment) return { error: 'search takes only --limit' }
    if (flags.limit === undefined) return { command, query: positional[0] }
    const limit = Number(flags.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) return { error: '--limit must be a whole number from 1 to 20' }
    return { command, query: positional[0], limit }
  }
  if (command === 'upload') {
    if (positional.length !== 1) return { error: 'upload takes one file' }
    return { command, path: positional[0], title: flags.title, comment: flags.comment }
  }
  if (command === 'canvas') {
    if (positional.length !== 1) return { error: 'canvas takes one markdown file' }
    if (!flags.title) return { error: 'canvas needs --title' }
    if (flags.comment) return { error: 'canvas takes no --comment' }
    return { command, path: positional[0], title: flags.title }
  }
  return { error: command ? `unknown command ${command}${suggest(command)}` : 'no command' }
}

/** Runs one parsed command against the Worker. Returns what to print; throws with the reason. */
export async function run(cmd, { env = process.env, fetchImpl = fetch } = {}) {
  if (cmd.command === 'help') return helpFor(cmd.topic)
  if (!env.AGENT_API_URL || !env.AGENT_TOOLS_TOKEN || !env.TURN_ID) {
    throw new Error('these tools only work inside a turn (AGENT_API_URL, AGENT_TOOLS_TOKEN and TURN_ID are not set)')
  }
  const auth = { authorization: `Bearer ${env.AGENT_TOOLS_TOKEN}`, 'x-turn-id': env.TURN_ID }

  if (cmd.command === 'upload') {
    const size = statSync(cmd.path).size
    const res = await fetchImpl(new URL('/sandbox/upload', env.AGENT_API_URL), {
      method: 'POST',
      headers: {
        ...auth,
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        // Headers carry only ASCII, and a name or comment can be anything; the Worker decodes them.
        'x-filename': encodeURIComponent(basename(cmd.path)),
        ...(cmd.title ? { 'x-title': encodeURIComponent(cmd.title) } : {}),
        ...(cmd.comment ? { 'x-comment': encodeURIComponent(cmd.comment) } : {}),
      },
      body: readFileSync(cmd.path),
    })
    const out = await answer(res)
    if (cmd.json) return asJson(out)
    return `Posted ${basename(cmd.path)} in the thread${out.permalink ? `: ${out.permalink}` : '.'}`
  }

  if (cmd.command === 'search') {
    const res = await fetchImpl(new URL('/sandbox/search', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, query: cmd.query, ...(cmd.limit ? { limit: cmd.limit } : {}) }),
    })
    const out = await answer(res)
    if (cmd.json) return asJson(out)
    return formatResults(cmd.query, Array.isArray(out.results) ? out.results : [])
  }

  if (cmd.command === 'routine') {
    const { command, ...fields } = cmd
    const res = await fetchImpl(new URL('/sandbox/routines', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, ...fields }),
    })
    const out = await answer(res)
    if (cmd.json) return asJson(out)
    if (cmd.action === 'list') return formatRoutines(Array.isArray(out.routines) ? out.routines : [])
    if (cmd.action === 'delete') return `Deleted routine ${cmd.id}. It will not run again.`
    const r = out.routine ?? {}
    if (cmd.action === 'create' && out.dryRun) {
      const p = out.preview ?? {}
      return [
        `Dry run, nothing saved: \`${p.cron}\` in ${p.timezone}${p.model ? `, on ${p.model}` : ''}.`,
        `Next runs: ${(p.next ?? []).join('; ') || 'none this week'}.`,
        `That is ${p.runsPerWeek} run(s) a week; each is a turn. Run it again without --dry-run to make it.`,
      ].join('\n')
    }
    if (cmd.action === 'create' && out.existing) {
      return `Routine ${r.id} already does exactly this (\`${r.cron}\` in ${r.timezone}); no second one was made. Next run: ${r.nextRun ?? 'never'}.`
    }
    if (cmd.action === 'create') {
      return [
        `Made routine ${r.id}: \`${r.cron}\` in ${r.timezone}${r.model ? `, on ${r.model}` : ''}.`,
        `Next run: ${r.nextRun ?? 'never'}. Each run posts a new thread in this channel.`,
        `Tell the person the schedule in words and the time zone, and that \`routine pause ${r.id}\` or \`routine delete ${r.id}\` stops it.`,
      ].join('\n')
    }
    return cmd.action === 'pause' ? `Paused routine ${r.id}.` : `Resumed routine ${r.id}. Next run: ${r.nextRun ?? 'never'}.`
  }

  if (cmd.command === 'wake') {
    const { command, json, ...fields } = cmd
    const res = await fetchImpl(new URL('/sandbox/wakes', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, ...fields }),
    })
    const out = await answer(res)
    if (cmd.json) return asJson(out)
    return wakeLine(cmd.action, out, cmd.id)
  }

  if (cmd.command === 'follow-pr' || cmd.command === 'unfollow-pr') {
    const action = cmd.command === 'follow-pr' ? 'follow' : 'unfollow'
    const res = await fetchImpl(new URL('/sandbox/follow-pr', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: env.TURN_ID, action, pr: cmd.pr }),
    })
    const out = await answer(res)
    if (cmd.json) return asJson(out)
    if (action === 'unfollow') return `Stopped following ${cmd.pr}. GitHub will not wake this thread for it any more.`
    return [
      `Following ${cmd.pr}. A failed check, a review or a comment from a person wakes this thread (at most 3 times a day);`,
      'a merge or close ends it with a note.',
      ...(out.webhook === false ? ['WARNING: the GitHub webhook secret is not set, so nothing will arrive yet. Say so in your reply.'] : []),
    ].join(' ')
  }

  if (cmd.command === 'code-channel') {
    const { action } = cmd
    const payload = { turnId: env.TURN_ID, action }
    for (const field of ['name', 'channel', 'text', 'status']) if (cmd[field] !== undefined) payload[field] = cmd[field]
    if (action === 'view') payload.view = viewFrom(cmd, readFileSync(cmd.path, 'utf8'))
    const res = await fetchImpl(new URL('/sandbox/code-channel', env.AGENT_API_URL), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => ({}))
    // Feature off is not a failure to retry: the thread was told, and Claude carries on there.
    if (body.fallback) return cmd.json ? asJson(body) : `NOT AVAILABLE: ${body.hint ?? 'Slack code channels are off here. Keep working in this thread.'}`
    const out = await answer(res, body)
    if (cmd.json) return asJson(out)
    return codeChannelLine(action, out)
  }

  const res = await fetchImpl(new URL('/sandbox/canvas', env.AGENT_API_URL), {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ turnId: env.TURN_ID, title: cmd.title, markdown: readFileSync(cmd.path, 'utf8') }),
  })
  const out = await answer(res)
  if (cmd.json) return asJson(out)
  if (out.fallback === 'file') {
    return `Slack would not make a canvas (${out.reason}), so the Markdown was posted in the thread as a file instead${out.permalink ? `: ${out.permalink}` : '.'}`
  }
  return `Made the canvas and posted its link in the thread${out.permalink ? `: ${out.permalink}` : '.'}`
}

/** Search results as Claude reads them: where, when, who, the text, and the link to cite. */
export function formatResults(query, results) {
  if (!results.length) return `No public-channel messages found for "${query}". Private channels and DMs are never searched.`
  const lines = [`${results.length} result(s) for "${query}", from public channels only:`, '']
  for (const r of results) {
    const when = /^\d+(\.\d+)?$/.test(r.ts ?? '') ? new Date(Number(r.ts) * 1000).toISOString().replace('T', ' ').slice(0, 16) : '?'
    lines.push(`[${when}] #${r.channelName || r.channelId || '?'} <@${r.user || '?'}>`, r.text || '(no text)')
    if (r.permalink) lines.push(r.permalink)
    lines.push('')
  }
  // Every field blank is what a change in Slack's answer looks like, not what "found it" looks like.
  if (results.every((r) => !r.text && !r.ts)) lines.push('WARNING: every result came back empty. Say so rather than treat it as an answer.')
  return lines.join('\n').trimEnd()
}

/** A channel's routines as Claude reads them. */
export function formatRoutines(routines) {
  if (!routines.length) return 'This channel has no routines.'
  const lines = [`${routines.length} routine(s) in this channel:`, '']
  for (const r of routines) {
    const by = r.createdBy ? ` by <@${r.createdBy}>` : ''
    const when = r.status === 'paused' ? 'paused' : `next ${r.nextRun ?? 'never'}`
    lines.push(`${r.id} · \`${r.cron}\` ${r.timezone}${r.model ? ` · ${r.model}` : ''} · ${when}${by}`)
    const prompt = String(r.prompt ?? '')
    lines.push(`  ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}`, '')
  }
  return lines.join('\n').trimEnd()
}

/** What Claude reads after a wake action worked. */
export function wakeLine(action, out, id) {
  if (action === 'cancel') return `Cancelled wake ${id}. It will not fire.`
  if (action === 'list') {
    const wakes = Array.isArray(out.wakes) ? out.wakes : []
    if (!wakes.length) return 'This thread has no pending wakes.'
    return [`${wakes.length} pending wake(s) in this thread:`, ...wakes.map((w) => `${w.id} · ${w.due} · ${String(w.note ?? '').slice(0, 200)}`)].join('\n')
  }
  if (out.dryRun) return `Dry run, nothing saved: it would fire ${out.due}. Run it again without --dry-run to set it.`
  const w = out.wake ?? {}
  return `Set wake ${w.id} for ${w.due}. This thread wakes then with your note. Tell the person when you will be back; \`wake cancel ${w.id}\` stops it.`
}

/** What Claude reads after a code-channel action worked. */
export function codeChannelLine(action, out) {
  const ch = out.channel ? `<#${out.channel}>` : 'the channel'
  if (action === 'create') {
    return [
      `Opened code channel ${out.channel} (${ch}).${out.originLinked === false ? ` It is not linked to this thread (${out.originError}).` : ''}`,
      out.invited === false ? 'The person who asked could not be invited; tell them the channel name.' : '',
      `Use its id with post, view, status and archive.`,
    ].filter(Boolean).join(' ')
  }
  if (action === 'post') return `Posted in ${ch}.`
  if (action === 'view') return `Set the tab in ${ch}${out.view_key ? ` (key ${out.view_key}; reuse it to replace this tab)` : ''}.`
  if (action === 'status') return `Set ${ch} to ${out.status}.`
  if (action === 'archive') return `Closed and archived ${ch}.`
  return `Posted the summary in the thread this channel was opened from.`
}

function asJson(out) {
  return JSON.stringify(out, null, 2)
}

async function answer(res, parsed) {
  const body = parsed ?? (await res.json().catch(() => ({})))
  if (!res.ok || !body.ok) throw new Error(`the Worker refused: ${body.error ?? res.status}${body.hint ? `. ${body.hint}` : ''}`)
  return body
}

// Run only when started as a program, so the tests can import the functions above.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = parseArgs(process.argv.slice(2))
  if (cmd.error) {
    console.error(`${cmd.error}\n\n${USAGE}`)
    process.exit(2)
  }
  try {
    console.log(await run(cmd))
  } catch (err) {
    console.error(String(err?.message ?? err))
    process.exit(1)
  }
}
