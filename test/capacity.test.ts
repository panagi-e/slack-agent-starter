import assert from 'node:assert/strict'
import { test } from 'node:test'
import { busyNote, isCapacityError } from '../src/capacity.ts'

test("E2B's concurrent-sandbox refusal counts as no capacity", () => {
  const e2b = Object.assign(
    new Error('Rate limit exceeded, please try again later - you have reached the maximum number of concurrent E2B sandboxes (10).'),
    { name: 'RateLimitError', statusCode: 429 },
  )
  assert.equal(isCapacityError(e2b), true)
  assert.equal(isCapacityError(new Error('you have reached the maximum number of concurrent E2B sandboxes (10)')), true)
  assert.equal(isCapacityError({ status: 429 }), true)
})

test('other failures are not capacity', () => {
  assert.equal(isCapacityError(Object.assign(new Error('bad key'), { name: 'AuthenticationError' })), false)
  assert.equal(isCapacityError(new Error('fetch failed')), false)
  assert.equal(isCapacityError(null), false)
  assert.equal(isCapacityError('429'), false)
})

test('the busy note says busy, queued and how long it keeps trying', () => {
  const note = busyNote(60_000, 3_600_000)
  assert.match(note, /Busy, queued/)
  assert.match(note, /every minute for up to 60 minutes/)
})
