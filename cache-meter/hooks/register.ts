import type { Register } from 'claude-code'

// Claude API list prices, USD per million tokens, as of Dec 2026 (the claude-api reference that ships with
// Claude Code 2.1.330). Check https://platform.claude.com/docs/en/about-claude/pricing and edit if they move.
// Cache writes are priced from `input`: 1.25x for the 5-minute cache, 2x for the 1-hour cache.
// More specific names first: the first match wins.
type Rate = { input: number; output: number; cacheRead: number }
const PRICES: { match: RegExp; name: string; rate: Rate; over100k?: Rate }[] = [
  { match: /(fable|mythos)-5-2/, name: 'Fable 5.2', rate: { input: 8, output: 40, cacheRead: 0.2 } },
  { match: /(fable|mythos)-5-1/, name: 'Fable 5.1', rate: { input: 10, output: 50, cacheRead: 0.25 } },
  { match: /(fable|mythos)-5(?!-)/, name: 'Fable 5', rate: { input: 10, output: 50, cacheRead: 1 } },
  { match: /opus-5-5/, name: 'Opus 5.5', rate: { input: 4, output: 20, cacheRead: 0.2 } },
  { match: /opus-5(?!-)|opus-4-[678]/, name: 'Opus 5 / 4.x', rate: { input: 5, output: 25, cacheRead: 0.5 } },
  { match: /sonnet-5-5/, name: 'Sonnet 5.5', rate: { input: 2, output: 10, cacheRead: 0.1 } },
  { match: /sonnet-5(?!-)/, name: 'Sonnet 5', rate: { input: 2, output: 10, cacheRead: 0.2 } },
  { match: /sonnet-4-6/, name: 'Sonnet 4.6', rate: { input: 3, output: 15, cacheRead: 0.3 } },
  // Haiku 5.5 has two rate cards, split at a 100K-token prompt
  { match: /haiku-5-5/, name: 'Haiku 5.5', rate: { input: 0.1, output: 0.5, cacheRead: 0.01 }, over100k: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
  { match: /haiku-4-5/, name: 'Haiku 4.5', rate: { input: 1, output: 5, cacheRead: 0.1 } },
]
// Models not in the table fall back to Opus 5.5 rates and show "≈".
const FALLBACK = PRICES.find(p => p.name === 'Opus 5.5')!

type Last = {
  at: number // when the request was sent: the cache lifetime runs from then
  model: string
  sessionModel: string // the session's model as /model shows it, to notice a switch
  prefix: number // tokens in the prompt the cache holds: read + written + uncached input
  read: number
  wrote: number
}

const FIVE_MIN = 5 * 60_000
const ONE_HOUR = 60 * 60_000

// The lifetime comes from the API: each cache write says how much it wrote for 5 minutes and for
// 1 hour. Until a write reports it, the meter assumes 5 minutes. The cacheTtl option overrides both.
let ttlSetting: 'auto' | '5m' | '1h' = 'auto'
let isReported = false
let ttlMs = FIVE_MIN
let writeMultiplier = 1.25

function applyTtl(isOneHour: boolean) {
  ttlMs = isOneHour ? ONE_HOUR : FIVE_MIN
  writeMultiplier = isOneHour ? 2 : 1.25
}

function ttlLabel(): string {
  const label = ttlMs >= ONE_HOUR ? '1h' : '5m'
  if (ttlSetting !== 'auto') return label
  return isReported ? `${label}, from the API` : `${label}, assumed`
}
let warn = true

let last: Last | null = null
let warnedFor = 0 // the `at` of the request we already warned about
let isWorking = false
let context: { tokens?: number; window: number; percent?: number } | null = null
let costUsd: number | undefined

function priceFor(model: string, prefix = 0) {
  const hit = PRICES.find(p => p.match.test(model))
  const row = hit ?? FALLBACK
  return { name: row.name, rate: prefix > 100_000 && row.over100k ? row.over100k : row.rate, isGuess: !hit }
}

/** The session's model now, or '' when it cannot be read. */
async function sessionModel($: any): Promise<string> {
  try {
    return String(await $.session.model())
  } catch {
    return ''
  }
}

/** Caches are per model: after /model the next request rewrites the whole prefix. */
async function isSwitched($: any, l: Last): Promise<boolean> {
  const now = await sessionModel($)
  return !!now && !!l.sessionModel && now !== l.sessionModel
}

function money(usd: number): string {
  if (usd < 0.01) return '<$0.01'
  if (usd < 10) return `$${usd.toFixed(2)}`
  return `$${usd.toFixed(0)}`
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function rewriteCost(l: Last, model = l.model): { usd: number; isGuess: boolean } {
  const p = priceFor(model, l.prefix)
  return { usd: (l.prefix / 1e6) * p.rate.input * writeMultiplier, isGuess: p.isGuess }
}

function bar(fraction: number, width = 8): string {
  const full = Math.round(Math.max(0, Math.min(1, fraction)) * width)
  return '▰'.repeat(full) + '▱'.repeat(width - full)
}

async function refreshUsage($: any) {
  try {
    const u = await $.session.usage()
    context = u.context
    costUsd = u.cost?.usd
  } catch {
    // usage figures are optional; the meter still runs on its own counts
  }
}

export const register: Register = (on, options) => {
  const o = (options as { cacheTtl?: string; warnBeforeExpiry?: boolean }) ?? {}
  ttlSetting = o.cacheTtl === '5m' || o.cacheTtl === '1h' ? o.cacheTtl : 'auto'
  applyTtl(ttlSetting === '1h')
  warn = o.warnBeforeExpiry !== false

  on('session.start', async ($, e, next) => {
    // Earlier versions guessed the lifetime and kept the guess for every later session; the API now says it.
    try {
      if (await $.store.get('detectedTtl')) await $.store.delete('detectedTtl')
    } catch {
      // nothing stored
    }
    await refreshUsage($)
    // Redraw once a second so the countdown moves; the engine throttles and coalesces.
    $.clock.every(1000, async () => {
      if (!last) return
      const left = last.at + ttlMs - (await $.clock.now())
      if (warn && !isWorking && left > 0 && !(await isSwitched($, last)) && left <= 60_000 && warnedFor !== last.at) {
        warnedFor = last.at
        $.ui.toast(`Cache goes cold in ${clock(left)}. A miss rewrites ${tokens(last.prefix)} tokens ≈ ${money(rewriteCost(last).usd)} at API rates.`, { timeoutMs: 8000 })
      }
      $.ui.invalidate('ui.render')
    })
    try {
      await $.command.register({ name: 'cache', description: 'Prompt cache: warmth, rewrite cost, context and session cost', immediate: true })
    } catch (err) {
      $.ui.log(`cache-meter: /cache could not be registered: ${(err as Error).message}`)
    }
    return next(e)
  })

  // A subagent's turn is not the session working.
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) isWorking = true
    return next(e)
  })

  // A compaction replaces the prefix: the next request writes a new one.
  on('session.compact', async ($, e, next) => {
    const ran = await next(e)
    if (!e.agentId) {
      last = null
      await refreshUsage($)
      $.ui.invalidate('ui.render')
    }
    return ran
  })

  on('session.end', async ($, e, next) => {
    last = null
    warnedFor = 0
    isWorking = false
    context = null
    costUsd = undefined
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // Every request to the model: what it read from cache, what it wrote, how big the prefix is.
  on('turn.step', async function* ($, e, next) {
    // The cache lifetime runs from the request, not from the end of a long answer.
    const sentAt = await $.clock.now()
    const model = e.agentId ? '' : await sessionModel($)
    const result = yield* next(e)
    if (!e.agentId && result.usage) {
      const u = result.usage
      // A write says its lifetime; a request that wrote nothing keeps the last one's.
      if (ttlSetting === 'auto' && (u.ephemeral_5m_input_tokens || u.ephemeral_1h_input_tokens)) {
        isReported = true
        applyTtl(!u.ephemeral_5m_input_tokens)
      }
      last = {
        at: sentAt,
        sessionModel: model,
        model: u.model || e.model,
        prefix: u.cache_read_input_tokens + u.cache_creation_input_tokens + u.input_tokens,
        read: u.cache_read_input_tokens,
        wrote: u.cache_creation_input_tokens,
      }
      await refreshUsage($)
      $.ui.invalidate('ui.render')
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) isWorking = false
    await refreshUsage($)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('command.run', { command: 'cache' }, async ($) => {
    await refreshUsage($)
    if (!last) return { text: 'No requests yet this session, so nothing is cached.' }
    const switched = await isSwitched($, last)
    const left = switched ? 0 : last.at + ttlMs - (await $.clock.now())
    const model = switched ? await sessionModel($) : last.model
    const p = priceFor(model, last.prefix)
    const miss = rewriteCost(last, model)
    const hitCost = (last.prefix / 1e6) * p.rate.cacheRead
    const lines = [
      `Cache: ${switched ? 'cold: the model changed, and each model has its own cache' : left > 0 ? `warm, ${clock(left)} left of ${ttlLabel()}` : 'cold, the next request rewrites the prefix'}`,
      `Prefix: ${tokens(last.prefix)} tokens (last request read ${tokens(last.read)}, wrote ${tokens(last.wrote)})`,
      `Next request at API rates (${p.name}${p.isGuess ? ', guessed' : ''}): hit ≈ ${money(hitCost)}, miss ≈ ${money(miss.usd)}`,
      context ? `Context: ${context.tokens !== undefined ? tokens(context.tokens) : '?'} / ${tokens(context.window)}${context.percent !== undefined ? ` (${Math.round(context.percent)}%)` : ''}` : '',
      costUsd !== undefined ? `Session so far at API rates: ${money(costUsd)}` : '',
    ]
    return { text: lines.filter(Boolean).join('\n') }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!last || e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const switched = await isSwitched($, last)
    const left = switched ? 0 : last.at + ttlMs - (await $.clock.now())
    const miss = rewriteCost(last, switched ? await sessionModel($) : last.model)
    const approx = miss.isGuess ? '≈' : ''

    const parts: any[] = []
    if (switched) {
      parts.push(Text({ color: 'red', bold: true, children: ['cache cold (model changed)'] }))
    } else if (isWorking && left > 0) {
      parts.push(Text({ color: 'green', children: ['cache live'] }))
    } else if (left > 0) {
      const f = left / ttlMs
      const color = f > 0.5 ? 'green' : f > 0.2 ? 'yellow' : 'red'
      parts.push(Text({ color, children: [`cache ${bar(f)} ${clock(left)}`] }))
    } else {
      parts.push(Text({ color: 'red', bold: true, children: ['cache cold'] }))
    }
    parts.push(Text({ dimColor: true, children: [` · ${left > 0 ? 'miss' : 'next turn'} ${approx}${money(miss.usd)}`] }))
    if (context) {
      const pct = context.percent !== undefined ? ` ${Math.round(context.percent)}%` : ''
      parts.push(Text({ dimColor: true, children: [` · ctx ${context.tokens !== undefined ? tokens(context.tokens) : '?'}/${tokens(context.window)}${pct}`] }))
    }
    if (costUsd !== undefined) parts.push(Text({ dimColor: true, children: [` · session ${money(costUsd)} API`] }))

    const theirs = await next(e)
    return Box({ flexDirection: 'column', children: [Box({ flexDirection: 'row', children: parts }), ...(theirs ? [theirs] : [])] })
  })
}
