// Suggested prompts in the agent's Messages tab (src/suggestions.ts).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eventPerson, MAX_PROMPTS, suggestedPrompts, viewedChannel } from '../src/suggestions.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('no context gives the general prompts, at most four', () => {
  const s = suggestedPrompts()
  assert.ok(s.prompts.length > 0 && s.prompts.length <= MAX_PROMPTS)
  assert.ok(s.prompts.every((p) => p.title && p.message))
})

test('a channel gives prompts about that channel, linked by id', () => {
  const s = suggestedPrompts({ channelId: 'C0ABC123', channelName: 'launch' })
  assert.ok(s.prompts.length <= MAX_PROMPTS)
  assert.match(s.title, /#launch/)
  assert.ok(s.prompts.some((p) => p.message.includes('<#C0ABC123>')))
})

test('a DM or a bad id falls back to the general prompts', () => {
  const general = suggestedPrompts()
  assert.deepEqual(suggestedPrompts({ channelId: 'D0ABC', isDm: true }), general)
  assert.deepEqual(suggestedPrompts({ channelId: 'C0>@here' }), general)
})

test('long channel names are clipped in titles', () => {
  const s = suggestedPrompts({ channelId: 'C0ABC', channelName: 'x'.repeat(200) })
  assert.ok(s.prompts.every((p) => p.title.length <= 75))
})

test('viewedChannel reads the first channel entity', () => {
  assert.equal(viewedChannel({ context: { entities: [{ type: 'other', value: 'x' }, { type: 'slack#/types/channel_id', value: 'C1' }] } }), 'C1')
  assert.equal(viewedChannel({ context: {} }), null)
  assert.equal(viewedChannel({}), null)
})

test('eventPerson takes event.user only', () => {
  assert.equal(eventPerson({ user: 'U1' }), 'U1')
  assert.equal(eventPerson({}), null)
  assert.equal(eventPerson({ user: '' }), null)
})

test('a context change with no event.user sets no prompts, even with one human authorization', () => {
  // The installer's authorization must never stand in for the viewer.
  const authorizations = [{ user_id: 'UINSTALLER', is_bot: false }]
  assert.equal((eventPerson as (e: object, a?: unknown) => string | null)({}, authorizations), null)
  const src = readFileSync(join(root, 'src/index.ts'), 'utf8')
  const branch = src.slice(src.indexOf("event.type === 'app_context_changed'"))
  const block = branch.slice(0, branch.indexOf('return new Response'))
  assert.ok(block.includes('eventPerson(event)'))
  assert.ok(!block.includes('authorizations'))
})

test('the manifest has no static prompts (they block dynamic ones) and gets the events', () => {
  const m = JSON.parse(readFileSync(join(root, 'slack-manifest.json'), 'utf8'))
  assert.equal(m.features.agent_view.suggested_prompts, undefined)
  assert.ok(m.oauth_config.scopes.bot.includes('assistant:write'))
  for (const e of ['app_context_changed', 'app_home_opened']) assert.ok(m.settings.event_subscriptions.bot_events.includes(e))
})

test('setSuggestedPrompts is never sent a thread_ts (agent_view fails silently with one)', () => {
  const src = readFileSync(join(root, 'src/index.ts'), 'utf8')
  const call = src.slice(src.indexOf("'assistant.threads.setSuggestedPrompts'"))
  assert.ok(!call.slice(0, call.indexOf('\n')).includes('thread_ts'))
})
