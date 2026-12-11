/**
 * Suggested prompts in the agent's Messages tab: one click and the prompt is sent, or ignore them.
 *
 * Slack lets no app type into a person's message box, so tab-to-accept ghost text is not possible.
 * The closest it allows is `assistant.threads.setSuggestedPrompts`, up to four clickable prompts at
 * the top of the agent's DM. We set them when the Messages tab opens, and again when the person
 * moves to another channel (`app_context_changed`), so they fit what the person is looking at.
 *
 * Two Slack rules (docs.slack.dev, assistant.threads.setSuggestedPrompts):
 *  - Under `agent_view`, never send `thread_ts`: the call then fails silently.
 *  - Static `suggested_prompts` in the manifest block dynamic ones, so the manifest has none.
 */

export const MAX_PROMPTS = 4
const MAX_TITLE_CHARS = 75

export interface SuggestedPrompt {
  title: string
  message: string
}

/** What the person is looking at in Slack, when Slack says. */
export interface ViewContext {
  channelId?: string
  channelName?: string
  isDm?: boolean
}

const GENERAL: SuggestedPrompt[] = [
  { title: 'Fix an issue', message: 'Find an issue in one of my repositories, fix it, test it, and open a PR.' },
  { title: 'Review my open PRs', message: 'List my open pull requests and tell me what each one still needs.' },
  { title: 'Make a routine', message: 'Every weekday at 9am, summarise yesterday\'s open PRs in this channel.' },
  { title: 'Search Slack', message: 'What did we decide about ' },
]

/** The title and prompts for a context. Pure, so it is tested without Slack. */
export function suggestedPrompts(ctx: ViewContext = {}): { title: string; prompts: SuggestedPrompt[] } {
  const id = ctx.channelId && /^[CG][A-Z0-9]+$/.test(ctx.channelId) ? ctx.channelId : null
  if (!id || ctx.isDm) return { title: 'What can I do for you?', prompts: GENERAL }

  const name = ctx.channelName ? `#${ctx.channelName}` : 'this channel'
  const ref = `<#${id}>`
  const prompts: SuggestedPrompt[] = [
    { title: `Catch me up on ${name}`, message: `Summarise what happened in ${ref} over the last week: decisions, open questions, and anything waiting on me.` },
    { title: `Open questions in ${name}`, message: `Find questions in ${ref} from the last few days that nobody has answered yet.` },
    { title: `Daily digest of ${name}`, message: `Every weekday at 9am, post a short digest of ${ref} from the day before.` },
    GENERAL[0]!,
  ]
  return { title: `Looking at ${name}`, prompts: prompts.map(clip).slice(0, MAX_PROMPTS) }
}

function clip(p: SuggestedPrompt): SuggestedPrompt {
  return p.title.length <= MAX_TITLE_CHARS ? p : { ...p, title: p.title.slice(0, MAX_TITLE_CHARS - 1) + '…' }
}

/** The channel the person is viewing, from an app_context_changed event (most relevant first). */
export function viewedChannel(event: { context?: { entities?: { type?: string; value?: string }[] } }): string | null {
  for (const e of event.context?.entities ?? []) {
    if (e.type === 'slack#/types/channel_id' && typeof e.value === 'string' && e.value) return e.value
  }
  return null
}

/** The person an event is about: `event.user`, else the one non-bot authorization. */
export function eventPerson(event: { user?: string }, authorizations: unknown): string | null {
  if (event.user) return event.user
  const people = (Array.isArray(authorizations) ? authorizations : []).filter(
    (a): a is { user_id: string } => a && a.is_bot === false && typeof a.user_id === 'string',
  )
  return people.length === 1 ? people[0]!.user_id : null
}
