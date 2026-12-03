import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const USAGE = { startedAt: 0, context: { tokens: 84_000, window: 200_000, percent: 42 }, rateLimits: [], cost: { usd: 4.1 } }
const CACHE = { command: 'cache', args: '', origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 100 } }

// One request's usage; `split` is the API's cache write by lifetime, when it reports one.
function answers(on: On, usage: () => Record<string, unknown>, during?: () => Promise<void>) {
  on('session.usage', async () => ({ value: USAGE }) as any)
  on('command.register', async ($, e) => ({ value: { command: e.name } }))
  on('turn.step', async function* () {
    if (during) await during()
    return { turnId: 't1', index: 0, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: usage() } as any
  })
  on('command.run', async () => ({ text: 'engine' }))
}

async function step($: any, model = 'claude-opus-5-5') {
  const stream = $.turn.step({ turnId: 't1', index: 0, model, messageCount: 1 })
  for await (const _ of stream) { /* drain */ }
  await stream.result
}

const opus = { model: 'claude-opus-5-5', input_tokens: 2_000, output_tokens: 300, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 18_000 }

test('a request starts the clock and prices a miss', async ($, on) => {
  const clock = mock.clock(on)
  answers(on, () => opus)

  const before = await $.command.run(CACHE)
  expect(JSON.stringify(before)).toContain('nothing is cached')

  await step($)
  const warm = JSON.stringify(await $.command.run(CACHE))
  expect(warm).toContain('warm, 5:00 left of 5m')
  expect(warm).toContain('Prefix: 100k tokens')
  // 100k tokens x $4/M x 1.25 = $0.50
  expect(warm).toContain('miss ≈ $0.50')
  expect(warm).toContain('Session so far at API rates: $4.10')

  await clock.advance(5 * 60_000 + 1000)
  const cold = JSON.stringify(await $.command.run(CACHE))
  expect(cold).toContain('cold')
})

test('the lifetime comes from the cache write the API reports', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let split = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 18_000 }
  answers(on, () => ({ ...opus, ...split }))

  await step($)
  const oneHour = JSON.stringify(await $.command.run(CACHE))
  expect(oneHour).toContain('left of 1h, from the API')
  // 100k tokens x $4/M x 2 = $0.80
  expect(oneHour).toContain('miss ≈ $0.80')

  split = { ephemeral_5m_input_tokens: 18_000, ephemeral_1h_input_tokens: 0 }
  await step($)
  expect(JSON.stringify(await $.command.run(CACHE))).toContain('left of 5m, from the API')
})

test('the countdown runs from when the request was sent, not from the end of a long answer', async ($, on) => {
  const clock = mock.clock(on)
  answers(on, () => opus, () => clock.advance(90_000))
  await step($)
  expect(JSON.stringify(await $.command.run(CACHE))).toContain('warm, 3:30 left of 5m')
})

test('a model switch shows the cache cold and prices the miss at the new model', async ($, on) => {
  mock.clock(on)
  let model = 'claude-opus-5-5'
  on('session.model', async () => ({ value: model }))
  answers(on, () => opus)
  await step($)
  expect(JSON.stringify(await $.command.run(CACHE))).toContain('warm')

  model = 'claude-fable-5-2'
  const after = JSON.stringify(await $.command.run(CACHE))
  expect(after).toContain('cold: the model changed')
  // 100k tokens x $8/M x 1.25 = $1.00
  expect(after).toContain('(Fable 5.2): hit ≈ $0.02, miss ≈ $1.00')
})

test('Haiku 5.5 over a 100K-token prompt is priced on its second rate card', async ($, on) => {
  mock.clock(on)
  answers(on, () => ({ model: 'claude-haiku-5-5', input_tokens: 2_000, output_tokens: 300, cache_read_input_tokens: 140_000, cache_creation_input_tokens: 8_000 }))
  await step($, 'claude-haiku-5-5')
  // 150k tokens x $0.50/M x 1.25 = $0.09
  expect(JSON.stringify(await $.command.run(CACHE))).toContain('miss ≈ $0.09')
})
