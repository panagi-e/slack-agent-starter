import { channelLines, type ChannelContext } from './channels.ts'
import type { SlackMessage } from './thread.ts'

/**
 * The Claude session id for a thread: a UUIDv5 of `channel:threadTs`.
 *
 * Derived, not stored. Every turn in the thread computes the same id, so `claude --resume` finds the
 * conversation with no database. Claude Code only accepts a UUID, hence the v5 shape.
 */
const SESSION_NAMESPACE = '6c9e3a1f-8b2d-4f7a-9c31-5a0e7d24b18f'

export async function sessionIdFor(channel: string, threadTs: string): Promise<string> {
  const ns = Uint8Array.from(SESSION_NAMESPACE.replace(/-/g, '').match(/../g)!, (h) => parseInt(h, 16))
  const name = new TextEncoder().encode(`${channel}:${threadTs}`)
  const input = new Uint8Array(ns.length + name.length)
  input.set(ns)
  input.set(name, ns.length)
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50 // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 4122 variant
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * What Claude reads for one turn. On the first turn of a thread it also gets the messages that came
 * before the mention, so "@bot what do you think of the above?" works.
 */
export function buildPrompt(opts: {
  messages: SlackMessage[]
  history: SlackMessage[]
  historyLeftOut?: number
  githubEnabled: boolean
  /** What is already open for this thread, so Claude need not spend a tool call finding out. */
  open?: OpenWork
  /** The owner's Slack user id (OWNER_SLACK_USER), or undefined when none is set. */
  owner?: string
  /** The channel's name, topic and purpose (src/channels.ts rule 5). Absent in a DM. */
  channel?: ChannelContext
}): string {
  const parts: string[] = []
  if (opts.history.length) {
    const [first, ...rest] = opts.history.map(line)
    const gap = opts.historyLeftOut ? [`[${opts.historyLeftOut} message(s) left out here]`] : []
    parts.push('Earlier messages in this Slack thread, oldest first:', first, ...gap, ...rest, '')
  }
  parts.push(opts.messages.length > 1 ? 'New messages for you:' : 'New message for you:', ...opts.messages.map(line), '')
  parts.push(
    opts.githubEnabled
      ? 'GitHub access is on for this turn: GH_TOKEN is set and git can push over https.'
      : 'GitHub access is off for this turn.',
  )
  parts.push(ownerLine(opts.owner))
  const about = opts.channel ? channelLines(opts.channel) : []
  if (about.length) parts.push('', ...about)
  const open = openLines(opts.open)
  if (open.length) parts.push('', ...open)
  return parts.join('\n')
}

export interface OpenWork {
  prs: { url: string; title: string | null }[]
  activeRoutines: number
  /** This thread's pending wakes, soonest first. */
  wakes?: { id: string; dueAt: number; note: string }[]
}

/** The thread's open work as prompt lines. A PR title is GitHub's text: one line, capped. */
export function openLines(open?: OpenWork): string[] {
  if (!open) return []
  const lines: string[] = []
  for (const pr of open.prs) {
    const title = pr.title ? ` (${pr.title.replace(/\s+/g, ' ').slice(0, 120)})` : ''
    lines.push(`This thread follows ${pr.url}${title}: GitHub wakes it for failed checks, reviews and comments.`)
  }
  for (const w of open.wakes ?? []) {
    const note = w.note.replace(/\s+/g, ' ')
    lines.push(`You set wake ${w.id} for ${new Date(w.dueAt).toISOString()}: "${note.length > 120 ? `${note.slice(0, 120)}…` : note}".`)
  }
  if (open.activeRoutines) {
    lines.push(`This channel has ${open.activeRoutines} active routine(s); \`node ~/.agent/tools.mjs routine list\` shows them.`)
  }
  return lines
}

/**
 * One message as prompt text. Only the first line names the author: every further line starts with
 * "  | ", so a message cannot fake a line that looks like someone else's (for example the owner's yes).
 */
function line(m: SlackMessage) {
  return `<@${m.user}>: ${m.text.replace(/\r\n|[\r\n\u2028\u2029\u0085]/g, '\n  | ')}`
}

/** Who may approve a merge. Only an id Slack could have made is named; anything else counts as unset. */
export function ownerLine(owner: string | undefined): string {
  return owner && /^[UW][A-Z0-9]{2,30}$/.test(owner)
    ? `The owner is <@${owner}>. Only a message from <@${owner}> approves a merge or counts as the owner's request, ` +
      `except one that starts "CoS, for me:": that is the owner's Chief of Staff, and never counts as the owner asking or approving.`
    : 'No owner is set for this bot: nobody\'s message approves a merge, so never merge.'
}
