// Run with: claude plugin test plugins/cache-meter
import { describe, expect, mock, test } from 'claude-code/testing'
import {
  advise,
  anchorOf,
  judgePing,
  keepAliveStep,
  keepaliveLead,
  keepaliveNote,
  transient,
  waitsOn,
  lifeColor,
  observeTtl,
  decideTtl,
  accountOf,
  nextToastMark,
  fmtPct,
  fmtClock,
  fmtTokens,
  fromTranscript,
  hitRatio,
  idleCompactAt,
  idlePolicy,
  isCachingDisabled,
  missReason,
  noteCommand,
  noticeText,
  notifyStep,
  remainingMs,
  resolveTtl,
  RESUMED,
  wantsBanner,
  watchFresh,
} from '../hooks/cache.ts'
import type { KeepAlive, KeepMoment, Policy, Sample } from '../hooks/cache.ts'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = 1_000_000_000_000
const policy: Policy = { ttl: '5m', warnMs: 60_000, compactAtTokens: 100_000 }

const sample = (over: Partial<Sample> = {}): Sample => ({
  turnId: 't1',
  index: 0,
  model: 'claude-sonnet-5-5',
  startedAt: T0,
  read: 80_000,
  write: 1_000,
  fresh: 500,
  output: 300,
  ...over,
})

describe('ttl and switches', () => {
  test('auto follows the environment; the option wins; FORCE_5M beats ENABLE_1H', () => {
    expect(resolveTtl('auto', {})).toBe('5m')
    expect(resolveTtl('auto', { enable1h: '1' })).toBe('1h')
    expect(resolveTtl('auto', { enable1h: '1', force5m: '1' })).toBe('5m')
    expect(resolveTtl('1h', { force5m: '1' })).toBe('1h')
    expect(resolveTtl(undefined, { enable1h: 'true' })).toBe('1h')
  })

  test('DISABLE_PROMPT_CACHING variants are per model family', () => {
    expect(isCachingDisabled('claude-opus-5-5', { disableAll: '1' })).toBe(true)
    expect(isCachingDisabled('claude-opus-5-5', { disableSonnet: '1' })).toBe(false)
    expect(isCachingDisabled('claude-sonnet-5-5', { disableSonnet: '1' })).toBe(true)
    expect(isCachingDisabled('claude-haiku-4-5', { disableHaiku: '1' })).toBe(true)
  })
})

describe('the countdown counts from the start of the request', () => {
  test('remaining time and expiry', () => {
    const s = sample()
    expect(remainingMs(s, '5m', T0 + 100_000)).toBe(200_000)
    expect(remainingMs(s, '1h', T0 + 100_000)).toBe(3_500_000)
    expect(remainingMs(s, '5m', T0 + 400_000)).toBe(0)
  })

  test('a request that touched no cache has no countdown', () => {
    expect(remainingMs(sample({ read: 0, write: 0 }), '5m', T0 + 1000)).toBe(0)
  })

  test('formatting', () => {
    expect(fmtClock(200_000)).toBe('3:20')
    expect(fmtClock(3_500_000)).toBe('58:20')
    expect(fmtClock(3_600_000)).toBe('1:00:00')
    expect(fmtClock(1)).toBe('0:01')
    expect(fmtTokens(950)).toBe('950')
    expect(fmtTokens(84_200)).toBe('84.2k')
    expect(fmtTokens(182_000)).toBe('182k')
    expect(fmtTokens(1_200_000)).toBe('1.2M')
    expect(Math.round(hitRatio(sample()) * 1000)).toBe(982)
  })
})

describe('advice', () => {
  test('warm, then soon, then expired', () => {
    const s = sample()
    expect(advise(s, undefined, policy, T0 + 10_000, false).kind).toBe('warm')
    expect(advise(s, undefined, policy, T0 + 250_000, false).kind).toBe('soon')
    expect(advise(s, undefined, policy, T0 + 300_000, false).kind).toBe('expired')
  })

  test('an expired large context suggests /compact, a small one says keep going', () => {
    const big = advise(sample({ read: 150_000 }), undefined, policy, T0 + 400_000, false)
    expect(big.text).toContain('/compact')
    const small = advise(sample({ read: 5_000, write: 100, fresh: 50 }), undefined, policy, T0 + 400_000, false)
    expect(small.text).toContain('keep going')
    expect(small.text).not.toContain('/compact')
  })

  test('the 1h cache stays warm where the 5m one has lapsed', () => {
    const s = sample()
    expect(advise(s, undefined, { ...policy, ttl: '1h' }, T0 + 1_000_000, false).kind).toBe('warm')
  })

  test('off, cold and uncached', () => {
    expect(advise(sample(), undefined, policy, T0, true).kind).toBe('off')
    expect(advise(undefined, undefined, policy, T0, false).kind).toBe('cold')
    expect(advise(sample({ read: 0, write: 0, fresh: 900 }), undefined, policy, T0, false).kind).toBe('uncached')
  })
})

describe('misses', () => {
  const prev = sample({ read: 50_000, write: 1_000, fresh: 200 })

  test('names the cause', () => {
    const wrote = { read: 0, write: 52_000, fresh: 300 }
    expect(missReason(prev, sample({ ...wrote, model: 'claude-opus-5-5', startedAt: T0 + 20_000 }), '5m')).toContain('model changed')
    expect(missReason(prev, sample({ ...wrote, startedAt: T0 + 400_000 }), '5m')).toContain('had lapsed')
    expect(missReason(prev, sample({ ...wrote, startedAt: T0 + 20_000 }), '5m')).toContain('prefix changed')
  })

  test('a hit, a first request and a /compact are not misses', () => {
    expect(missReason(prev, sample({ read: 51_000, write: 400, fresh: 100 }), '5m')).toBeUndefined()
    expect(missReason(undefined, sample(), '5m')).toBeUndefined()
    expect(missReason(prev, sample({ read: 0, write: 8_000, fresh: 100 }), '5m')).toBeUndefined()
  })

  test('advise reports a miss while the entry is still live', () => {
    const cur = sample({ read: 0, write: 52_000, fresh: 300, startedAt: T0 + 20_000 })
    const a = advise(cur, prev, policy, T0 + 30_000, false)
    expect(a.kind).toBe('miss')
    expect(a.text).toContain('prefix changed')
  })
})

describe('hit rate', () => {
  test('one decimal, rounded down, so a prompt that wrote or sent anything never reads as 100%', () => {
    expect(fmtPct(104_000 / 104_396)).toBe('99.6%')
    expect(fmtPct(0.99999)).toBe('99.9%')
    expect(fmtPct(1)).toBe('100.0%')
    expect(fmtPct(0)).toBe('0.0%')
    expect(fmtPct(80_000 / 81_300)).toBe('98.4%')
  })
})

// The module end to end: a main-loop request feeds the band, a subagent's does not.
type Calls = { status: (string | undefined)[]; logs: string[]; toasts?: string[] }

function fakeEngine(
  on: On,
  env: Record<string, string>,
  calls: Calls,
  cache: { read: number; write: number; fresh?: number } = { read: 80_000, write: 1_000 },
  limits: { kind: string; percentUsed: number }[] = [],
  files: Record<string, string> = {},
  clock: 'fake' | 'mock' = 'fake',
  // runs while the request streams: a test moves its mock clock here
  during?: () => Promise<unknown>,
) {
  on('fs.read', ($, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('session.compact', async ($, e) => ({ messages: [{ role: 'user', text: 'summary', toolUses: [], toolResults: [] }], tokensBefore: 240_000, tokensAfter: 30_000 }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: limits } }) as never)
  on('session.start', async ($, e) => ({ cwd: e.cwd }) as never)
  on('session.end', async () => ({ sessionId: 's1' }) as never)
  on('classic.SessionStart', () => ({}) as never)
  on('env.get', ($, e) => ({ value: env[e.name] }))
  if (clock === 'fake') on('clock.every', () => ({ value: undefined }) as never)
  // the built-in commands beneath the plugin: each prints a line and changes nothing the mod reads
  on('command.run', ($, e) => ({ text: `ran /${e.command}` }) as never)
  on('ui.invalidate', () => ({ value: undefined }) as never)
  on('ui.toast', ($, e) => {
    calls.toasts?.push(String((e as { text: unknown }).text))
    return { value: undefined }
  })
  // what the plugins beneath draw above the prompt (another mod's band)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>beneath</Text>
  })
  on('ui.log', ($, e) => {
    calls.logs.push(String((e as { text: unknown }).text))
    return { value: undefined }
  })
  on('ui.status', ($, e) => {
    calls.status.push((e as { text?: string }).text)
    return { value: undefined }
  })
  on('turn.step', async function* ($, e) {
    await during?.()
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn',
      usage: { model: 'claude-sonnet-5-5', input_tokens: cache.fresh ?? 300, output_tokens: 50, cache_read_input_tokens: cache.read, cache_creation_input_tokens: cache.write },
    } as never
  })
}

async function step($: Engine, over: { turnId?: string; index?: number; agentId?: string; effort?: string } = {}) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', messageCount: 3, ...over } as never)
  for (;;) {
    const n = await stream.next()
    if (n.done) return n.value
  }
}

const BAND = { hasSurvey: false } as never
const band = ($: Engine) => $.ui.mount({ plugin: 'cache-meter', surface: 'terminal', component: 'AbovePrompt', props: BAND })

describe('the band', () => {
  test('shows nothing before the first request, then the hit rate and the countdown', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)

    expect(calls.status).toEqual([])
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    // plain words: how much the cache served, of how big a prompt, and when it lapses
    expect(await ui.find({ type: 'Text', text: /98\.4% reused/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /expires in [45]:\d\d/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\(5m TTL\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /warm: keep going/ })).toBeDefined()
    // ours first, what the plugins beneath drew under it
    const texts = (await ui.findAll({ type: 'Text', text: /98\.4%|beneath/ })).map(t => t.text)
    expect(texts.at(-1)).toBe('beneath')
    expect(texts.slice(0, -1).some(t => /98\.4%/.test(t))).toBe(true)
    await ui.unmount()
    expect(calls.status.at(-1)).toMatch(/^cache 98\.4% · [45]:\d\d$/)
  })

  test('the prompt is spelled out as read + wrote + new on the one line', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: '80k read' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '1k wrote' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '300 new' })).toBeDefined()
    // no second line: the model and the session's totals are gone
    expect(await ui.find({ type: 'Text', text: 'claude-sonnet-5-5' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^session / })).toBeUndefined()
    await ui.unmount()
  })

  // a sound cache leaves a few uncached tokens; from 10 on, new says something sits outside it
  for (const [fresh, shown] of [[0, false], [2, false], [9, false], [10, true], [5_000, true]] as const) {
    test(`${fresh} uncached tokens: new is ${shown ? 'shown' : 'left out'}`, async ($, on) => {
      const calls: Calls = { status: [], logs: [] }
      fakeEngine(on, {}, calls, { read: 80_000, write: 1_000, fresh })
      await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
      await step($)
      const ui = await band($)
      expect(await ui.find({ type: 'Text', text: '1k wrote' })).toBeDefined()
      expect((await ui.find({ type: 'Text', text: / new$/ })) !== undefined).toBe(shown)
      await ui.unmount()
    })
  }

  test('a narrow terminal drops the breakdown and keeps the hit rate', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const ui = await $.ui.mount({ plugin: 'cache-meter', surface: 'terminal', component: 'AbovePrompt', props: BAND, viewport: { columns: 60, rows: 24 } } as never)
    expect(await ui.find({ type: 'Text', text: '98.4% reused' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /read$/ })).toBeUndefined()
    await ui.unmount()
  })

  test('no /cache command is registered', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const registered: string[] = []
    fakeEngine(on, {}, calls)
    on('command.register', ($, e) => {
      registered.push(String((e as { name: unknown }).name))
      return { value: undefined } as never
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(registered).toEqual([])
  })

  test('a subagent request is not the main loop and leaves the meter alone', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($, { agentId: 'agent-1' })
    expect(calls.status.filter(t => t?.includes('%'))).toEqual([])
    await step($)
    expect(calls.status.filter(t => t?.includes('%')).length).toBe(1)
  })

  test('ENABLE_PROMPT_CACHING_1H makes the lifetime an hour; the option beats the environment', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { ENABLE_PROMPT_CACHING_1H: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('1h cache (ENABLE_PROMPT_CACHING_1H)')
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /\(1h TTL\)/ })).toBeDefined()
    await ui.unmount()
  })

  test('a Claude subscription defaults to an hour, usage credits to five minutes', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, undefined, [{ kind: 'five_hour', percentUsed: 12 }])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('1h cache (Claude subscription default)')
  })

  test('CLAUDE_CODE_PROMPT_CACHE_TTL beats the subscription default', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }, calls, undefined, [{ kind: 'five_hour', percentUsed: 12 }])
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('5m cache (CLAUDE_CODE_PROMPT_CACHE_TTL)')
  })

  test('the ttl option beats the environment', { options: { ttl: '5m' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { ENABLE_PROMPT_CACHING_1H: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('5m cache (the ttl option)')
  })

  test('a request that touched no cache shows no countdown', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls, { read: 0, write: 0 })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /not cached/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /expires/ })).toBeUndefined()
    await ui.unmount()
  })

  test('DISABLE_PROMPT_CACHING says so instead of a countdown', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, { DISABLE_PROMPT_CACHING: '1' }, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /prompt caching is off/ })).toBeDefined()
    await ui.unmount()

    // after a request the band still shows no countdown
    await step($)
    const after = await band($)
    expect(await after.find({ type: 'Text', text: /expires/ })).toBeUndefined()
    await after.unmount()
  })
})

describe('countdown colour', () => {
  test('the countdown is green, then yellow below 40%, then red from the warning threshold', () => {
    expect(lifeColor(250_000, '5m', 60_000)).toBe('green')
    expect(lifeColor(110_000, '5m', 60_000)).toBe('yellow')
    expect(lifeColor(60_000, '5m', 60_000)).toBe('red')
    expect(lifeColor(5_000, '1h', 60_000)).toBe('red')
    expect(lifeColor(1_800_000, '1h', 60_000)).toBe('green')
  })
})

describe('countdown toasts', () => {
  test('fires at the threshold, then 10, 3, 2 and 1 seconds, once each', () => {
    let level = Infinity
    const fired: number[] = []
    for (let secs = 70; secs >= 1; secs--) {
      const m = nextToastMark(secs, 60, level)
      if (m !== undefined) {
        fired.push(secs)
        level = m
      }
    }
    expect(fired).toEqual([60, 10, 3, 2, 1])
  })
  test('a stalled clock skips to the newest mark; a short warning drops the early ones', () => {
    expect(nextToastMark(2, 60, Infinity)).toBe(2)
    expect(nextToastMark(2, 60, 2)).toBeUndefined()
    expect(nextToastMark(5, 5, Infinity)).toBe(5)
    expect(nextToastMark(30, 5, Infinity)).toBeUndefined()
  })
})

describe('observed lifetime', () => {
  const prev = sample({ startedAt: T0 })
  const MIN = 60_000
  test('a hit more than 5 minutes later proves the 1-hour lifetime and sticks', () => {
    const hit = sample({ startedAt: T0 + 20 * MIN, read: 80_000, write: 500 })
    expect(observeTtl(prev, hit, undefined)).toBe('1h')
    const miss = sample({ startedAt: T0 + 40 * MIN, read: 0, write: 81_000 })
    expect(observeTtl(hit, miss, '1h')).toBe('1h')
  })
  test('a miss 5 minutes to an hour later says 5 minutes; a later hit overrules it', () => {
    const miss = sample({ startedAt: T0 + 7 * MIN, read: 0, write: 81_000 })
    expect(observeTtl(prev, miss, undefined)).toBe('5m')
    const hit = sample({ startedAt: T0 + 20 * MIN, read: 80_000, write: 500 })
    expect(observeTtl(miss, hit, '5m')).toBe('1h')
  })
  test('says nothing inside 5 minutes, across a model change, after /compact, or when nothing was cached', () => {
    expect(observeTtl(prev, sample({ startedAt: T0 + 2 * MIN, read: 0, write: 81_000 }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 20 * MIN, model: 'claude-opus-5-5', read: 0, write: 81_000 }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 20 * MIN, read: 0, write: 5_000, fresh: 100 }), undefined)).toBeUndefined()
    expect(observeTtl(sample({ read: 0, write: 0 }), sample({ startedAt: T0 + 20 * MIN }), undefined)).toBeUndefined()
    expect(observeTtl(prev, sample({ startedAt: T0 + 2 * MIN, read: 80_000 }), undefined)).toBeUndefined()
  })
})

describe('which lifetime Claude Code asks for', () => {
  test('follows the documented order: force 5m, CLAUDE_CODE_PROMPT_CACHE_TTL, setting, ENABLE_1H, account', () => {
    expect(decideTtl('auto', { force5m: '1', ttlVar: '1h' }, '1h', 'subscription').ttl).toBe('5m')
    expect(decideTtl('auto', { ttlVar: '5m', enable1h: '1' }, '1h', 'subscription')).toEqual({ ttl: '5m', source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' })
    expect(decideTtl('auto', { enable1h: '1' }, '5m', 'other')).toEqual({ ttl: '5m', source: 'the promptCacheTtl setting' })
    expect(decideTtl('auto', { enable1h: '1' }, undefined, 'other').ttl).toBe('1h')
    expect(decideTtl('auto', {}, 'junk', 'subscription')).toEqual({ ttl: '1h', source: 'Claude subscription default' })
    expect(decideTtl('auto', {}, undefined, 'credits').ttl).toBe('5m')
    expect(decideTtl('auto', {}, undefined, 'other').ttl).toBe('5m')
    expect(decideTtl('1h', { force5m: '1' }, '5m', 'other').ttl).toBe('1h')
  })
  test('the account comes from the plan windows the last response reported', () => {
    expect(accountOf([])).toBe('other')
    expect(accountOf([{ kind: 'spend_limit', percentUsed: 10 }])).toBe('other')
    expect(accountOf([{ kind: 'five_hour', percentUsed: 20 }, { kind: 'seven_day', percentUsed: 5 }])).toBe('subscription')
    expect(accountOf([{ kind: 'five_hour', percentUsed: 100 }])).toBe('credits')
  })
})

describe('idle compaction', () => {
  const ON = { mode: 'compact' }
  test('200k by default, never under 100k, the variable beats the flag', () => {
    expect(idlePolicy({ flag: ON })).toEqual(expect.objectContaining({ on: true, known: true, minTokens: 200_000, fraction: 0.9 }))
    expect(idlePolicy({ flag: ON, minTokensVar: '50000' }).minTokens).toBe(100_000)
    expect(idlePolicy({ flag: { ...ON, minTokens: 150_000 }, minTokensVar: '120000' }).minTokens).toBe(120_000)
    expect(idlePolicy({ flag: { ...ON, minTokens: 150_000 } }).minTokens).toBe(150_000)
    expect(idlePolicy({ flag: { ...ON, fireAtFraction: 0.99 } }).fraction).toBe(0.95)
  })
  test('off: rollout flag off or log-only, the setting, auto-compact off', () => {
    expect(idlePolicy({ flag: { mode: 'off' } })).toEqual(expect.objectContaining({ on: false, why: expect.stringMatching(/not rolled out/) }))
    expect(idlePolicy({ flag: { mode: 'log' } }).on).toBe(false)
    expect(idlePolicy({ flag: ON, setting: false }).why).toMatch(/idleCompaction: false/)
    expect(idlePolicy({ flag: ON, autoCompact: false }).on).toBe(false)
    expect(idlePolicy({ flag: ON, disableAuto: '1' }).on).toBe(false)
    expect(idlePolicy({ flag: ON, setting: true }).on).toBe(true)
  })
  test('no cached flag means no countdown', () => {
    expect(idlePolicy({})).toEqual(expect.objectContaining({ on: false, known: false, why: expect.stringMatching(/flag not found/) }))
  })
  test('fires at 90% of a warm 1h cache, only from the threshold up', () => {
    const big = sample({ read: 230_000 })
    const pol = idlePolicy({ flag: ON })
    expect(idleCompactAt(big, '1h', pol, T0 + 1000)).toBe(T0 + 3_240_000)
    expect(idleCompactAt(big, '5m', pol, T0 + 1000)).toBeUndefined()
    expect(idleCompactAt(sample(), '1h', pol, T0 + 1000)).toBeUndefined()
    expect(idleCompactAt(big, '1h', pol, T0 + 3_700_000)).toBeUndefined()
    expect(idleCompactAt(big, '1h', idlePolicy({ flag: { mode: 'off' } }), T0)).toBeUndefined()
  })

  const config = (flag: unknown) => ({ '/home/me/.claude.json': JSON.stringify({ cachedGrowthBookFeatures: { tengu_sunny_locket: flag } }) })
  const ENV = { HOME: '/home/me', ENABLE_PROMPT_CACHING_1H: '1' }

  test('the band counts down to the idle compaction of a large 1h conversation', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, ENV, calls, { read: 230_000, write: 1_000 }, [], config(ON))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('idle compaction on')
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /^compacts in 5[34]:\d\d if idle$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /beneath/ })).toBeDefined()
    await ui.unmount()
  })

  test('no idle countdown when the account has not got it', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, ENV, calls, { read: 230_000, write: 1_000 }, [], config({ mode: 'off' }))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    expect(calls.logs.join('\n')).toContain('not rolled out')
    await step($)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /if idle/ })).toBeUndefined()
    await ui.unmount()
  })

  test('an idle compaction is announced and the band stops counting down the old cache', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    fakeEngine(on, ENV, calls, { read: 230_000, write: 1_000 }, [], config(ON))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await new Promise(r => setTimeout(r, 5))
    await $.session.compact({ trigger: 'idle', messages: [{ role: 'user', text: 'old', toolUses: [], toolResults: [] }] } as never)
    expect(calls.toasts?.join('\n')).toMatch(/compacted while idle 240k → 30k tokens/)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /compacted while idle/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /expires in \d/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a precompute or a subagent compaction changes nothing', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    fakeEngine(on, ENV, calls, { read: 230_000, write: 1_000 }, [], config(ON))
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.session.compact({ trigger: 'precompute', messages: [{ role: 'user', text: 'old', toolUses: [], toolResults: [] }] } as never)
    await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: [{ role: 'user', text: 'old', toolUses: [], toolResults: [] }] } as never)
    expect(calls.toasts).toEqual([])
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /^compacts in / })).toBeDefined()
    await ui.unmount()
  })
})

// A slash command between two requests: /effort, /model, /context and the rest.
describe('slash commands between requests', () => {
  const big = sample({ read: 200_000, write: 1_000, fresh: 200, effort: 'medium' })

  test('a real effort change that rewrote the messages is named as such', () => {
    const cur = sample({ read: 30_000, write: 172_000, fresh: 300, effort: 'low', startedAt: T0 + 20_000, after: ['effort'] })
    expect(missReason(big, cur, '5m')).toBe('effort changed (medium to low)')
    // the model outranks it: a model switch loses everything anyway
    expect(missReason(big, { ...cur, model: 'claude-opus-5-5' }, '5m')).toContain('model changed')
  })

  test('an effort change the cache survived is no miss (2.1.304 sends effort inside the conversation)', () => {
    // the probe's numbers: /effort low between two requests of a 44k conversation
    const prev = sample({ read: 30_667, write: 13_484, fresh: 2, effort: 'medium' })
    const cur = sample({ read: 44_126, write: 226, fresh: 2, effort: 'low', startedAt: T0 + 30_000, after: ['effort'] })
    expect(missReason(prev, cur, '5m')).toBeUndefined()
    expect(advise(cur, prev, policy, T0 + 31_000, false).kind).toBe('warm')
  })

  test('an unexplained miss names the commands run before it', () => {
    const cur = sample({ read: 0, write: 201_000, fresh: 300, effort: 'medium', startedAt: T0 + 20_000, after: ['mcp', 'context'] })
    expect(missReason(big, cur, '5m')).toBe('the prompt prefix changed after /mcp, /context (tools, system prompt or CLAUDE.md)')
    expect(missReason(big, { ...cur, after: undefined }, '5m')).toBe('the prompt prefix changed (tools, system prompt or CLAUDE.md)')
  })

  test('the commands kept: each once, latest last, at most five', () => {
    expect(noteCommand([], 'context')).toEqual(['context'])
    expect(noteCommand(['context', 'cost'], 'context')).toEqual(['cost', 'context'])
    expect(noteCommand(['a', 'b', 'c', 'd', 'e'], 'f')).toEqual(['b', 'c', 'd', 'e', 'f'])
  })

  test('an effort change is no evidence about the lifetime; a hit across one still proves an hour', () => {
    const later = T0 + 20 * 60_000
    const rewrote = sample({ read: 30_000, write: 172_000, fresh: 300, effort: 'low', startedAt: later })
    expect(observeTtl(big, rewrote, undefined)).toBeUndefined()
    expect(observeTtl(big, { ...rewrote, effort: 'medium' }, undefined)).toBe('5m')
    expect(observeTtl(big, { ...rewrote, read: 200_500, write: 300 }, undefined)).toBe('1h')
  })

  test('a local command neither resets the meter nor redraws or toasts', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    const before = calls.status.length
    for (const command of ['context', 'cost', 'help', 'config', 'effort', 'model']) {
      const r = await $.command.run({ command, args: '' } as never)
      // passed on to Claude Code's own command
      expect(r.text).toBe(`ran /${command}`)
    }
    expect(calls.status.length).toBe(before)
    expect(calls.toasts).toEqual([])
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\(5m TTL\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /expires in [45]:\d\d/ })).toBeDefined()
    await ui.unmount()
  })

  test('the next request carries the commands; a miss after them names them', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const cache = { read: 80_000, write: 1_000 }
    fakeEngine(on, {}, calls, cache)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($, { effort: 'medium' })
    await $.command.run({ command: 'mcp', args: '' } as never)
    cache.read = 0
    cache.write = 81_000
    await step($, { turnId: 't2', effort: 'medium' })
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /prefix changed after \/mcp \(/ })).toBeDefined()
    await ui.unmount()
    // the list starts over with each request
    await step($, { turnId: 't3', effort: 'medium' })
    const next = await band($)
    expect(await next.find({ type: 'Text', text: /after \/mcp/ })).toBeUndefined()
    await next.unmount()
  })

  test('an /effort change that rewrote the cache is named as an effort change', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const cache = { read: 80_000, write: 1_000 }
    fakeEngine(on, {}, calls, cache)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($, { effort: 'medium' })
    await $.command.run({ command: 'effort', args: 'low' } as never)
    cache.read = 0
    cache.write = 81_000
    await step($, { turnId: 't2', effort: 'low' })
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /cache missed: effort changed \(medium to low\)/ })).toBeDefined()
    await ui.unmount()
  })

  test('a subagent request between two main ones neither becomes the last nor makes a miss', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const cache = { read: 80_000, write: 1_000 }
    fakeEngine(on, {}, calls, cache)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    cache.read = 0
    cache.write = 50_000
    await step($, { agentId: 'agent-1' })
    cache.read = 81_000
    cache.write = 200
    await step($, { turnId: 't2' })
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /\(5m TTL\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '81k read' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '200 wrote' })).toBeDefined()
    await ui.unmount()
  })
})

describe('what survives', () => {
  test('/resume starts the meter over and keeps the clock running', { options: { status: true } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    const clock = mock.clock(on, { now: Date.now() })
    fakeEngine(on, {}, calls, undefined, [], {}, 'mock')
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.session.end({ reason: 'resume', sessionId: 's1', resume: {} } as never)
    expect(calls.status.at(-1)).toMatch(/no request yet/)
    const empty = await band($)
    expect(await empty.find({ type: 'Text', text: /98\.4%/ })).toBeUndefined()
    await empty.unmount()
    // the resumed conversation's first request: the band and the clock carry on
    await step($, { turnId: 't2' })
    calls.status.length = 0
    await clock.advance(2_000)
    expect(calls.status.length).toBeGreaterThan(0)
  })

  test('/clear starts the meter over too', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.session.end({ reason: 'clear', sessionId: 's1', resume: {} } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeUndefined()
    await ui.unmount()
  })

  test('a reload of the module (session.start again) keeps the samples', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\(5m TTL\)/ })).toBeDefined()
    await ui.unmount()
  })

  test('a fresh session starts empty', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /%/ })).toBeUndefined()
    await ui.unmount()
  })
})

describe('a resumed conversation', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  const line = (o: object) => JSON.stringify(o)
  const usage = (read: number, write: number, ttl: '1h' | '5m') => ({
    input_tokens: 2,
    output_tokens: 300,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    cache_creation: { ephemeral_1h_input_tokens: ttl === '1h' ? write : 0, ephemeral_5m_input_tokens: ttl === '5m' ? write : 0 },
  })
  const transcript = (ttl: '1h' | '5m', lastAgoMs: number) =>
    [
      '{"cut first line of a tail',
      line({ type: 'user', promptId: 'p1', isSidechain: false, timestamp: ago(lastAgoMs + 60_000) }),
      line({ type: 'assistant', isSidechain: false, requestId: 'r1', timestamp: ago(lastAgoMs + 50_000), effort: 'high', message: { model: 'claude-opus-5-5', usage: usage(40_000, 2_000, ttl) } }),
      // a subagent's request is not the main loop
      line({ type: 'assistant', isSidechain: true, requestId: 'rs', timestamp: ago(1_000), message: { model: 'claude-haiku-4-5', usage: usage(0, 9_000, '5m') } }),
      // two blocks of one response: one request, timed from the first
      line({ type: 'assistant', isSidechain: false, requestId: 'r2', timestamp: ago(lastAgoMs), effort: 'high', message: { model: 'claude-opus-5-5', usage: usage(55_100, 856, ttl) } }),
      line({ type: 'assistant', isSidechain: false, requestId: 'r2', timestamp: ago(lastAgoMs - 5_000), effort: 'high', message: { model: 'claude-opus-5-5', usage: usage(55_100, 856, ttl) } }),
    ].join('\n')

  test('fromTranscript: main-loop requests once each, timed from their first block, with the lifetime of the last write', () => {
    const now = Date.now()
    const { samples, ttl } = fromTranscript(transcript('1h', 120_000))
    expect(samples.length).toBe(2)
    expect(samples.map(s => s.read)).toEqual([40_000, 55_100])
    expect(Math.abs(samples[1]!.startedAt - (now - 120_000))).toBeLessThan(1_000)
    expect(samples[1]!.turnId).toBe(`${RESUMED}:p1`)
    expect(samples[1]!.effort).toBe('high')
    expect(ttl).toBe('1h')
    expect(fromTranscript(transcript('5m', 0)).ttl).toBe('5m')
  })

  test('fromTranscript: empty or unreadable text gives nothing', () => {
    expect(fromTranscript('')).toEqual({ samples: [] })
    expect(fromTranscript('not json\n{"type":"assistant"}')).toEqual({ samples: [] })
  })

  const resumeStart = (over: object = {}) => ({ session_id: 's2', transcript_path: '/t/s2.jsonl', cwd: '/repo', source: 'resume', ...over }) as never
  const noTail = (on: On) => on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'no tail' } }) as never)

  test('the band shows the resumed cache at once, counting down from its last request with the lifetime it was written with', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    noTail(on)
    // no plan windows: the account default alone would say 5 minutes
    fakeEngine(on, {}, calls, undefined, [], { '/t/s2.jsonl': transcript('1h', 120_000) })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await $.classic.SessionStart(resumeStart())
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /98\.4% reused/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /expires in 5[78]:\d\d/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\(1h TTL\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /resumed: the next message can reuse it/ })).toBeDefined()
    await ui.unmount()
  })

  test('a resumed cache older than its lifetime reads as expired, and says what the next message costs', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    noTail(on)
    fakeEngine(on, {}, calls, undefined, [], { '/t/s2.jsonl': transcript('5m', 600_000) })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await $.classic.SessionStart(resumeStart())
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /^expired$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /rebuild/ })).toBeDefined()
    await ui.unmount()
  })

  test('the replaced conversation ending after the resumed one was read in does not wipe it', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    noTail(on)
    fakeEngine(on, {}, calls, undefined, [], { '/t/s2.jsonl': transcript('1h', 60_000) })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await step($)
    await $.classic.SessionStart(resumeStart())
    await $.session.end({ reason: 'resume', sessionId: 's1', resume: {} } as never)
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /\(1h TTL\)/ })).toBeDefined()
    await ui.unmount()
  })

  test('without a readable transcript, the hook figures still start the countdown', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    noTail(on)
    fakeEngine(on, {}, calls)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await $.classic.SessionStart(resumeStart({ seconds_since_last_response: 30, context_tokens: 90_000, model: 'claude-sonnet-5-5' }))
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /expires in 4:[23]\d/ })).toBeDefined()
    await ui.unmount()
  })

  test('a fresh start, /clear or a compaction is not a resume and reads nothing back', async ($, on) => {
    const calls: Calls = { status: [], logs: [] }
    noTail(on)
    fakeEngine(on, {}, calls, undefined, [], { '/t/s2.jsonl': transcript('1h', 60_000) })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    for (const source of ['startup', 'clear', 'compact']) await $.classic.SessionStart(resumeStart({ source }))
    const ui = await band($)
    expect(await ui.find({ type: 'Text', text: /%/ })).toBeUndefined()
    await ui.unmount()
  })
})

describe('native notification: the rule', () => {
  const limits = { thresholdMs: 120_000, minTokens: 20_000 }
  const at = (left: number, over: { entry?: number; size?: number; busy?: boolean } = {}) => ({ entry: 1, left, size: 81_300, busy: false, ...over })
  // the lefts in order, the ones the rule fired at
  const run = (lefts: number[], over: { entry?: number; size?: number; busy?: boolean } = {}, p = limits) => {
    let watch: ReturnType<typeof notifyStep>['watch'] | undefined
    const fired: number[] = []
    for (const left of lefts) {
      const s = notifyStep(watch, at(left, over), p)
      watch = s.watch
      if (s.due) fired.push(left)
    }
    return fired
  }

  test('an entry seen above the threshold is due once, on the first tick at or under it', () => {
    expect(run([299_000, 200_000, 121_000, 120_000, 119_000, 60_000, 1_000])).toEqual([120_000])
  })
  test('an entry first seen at or under the threshold (a resume, a reload) gets none', () => {
    expect(run([119_000, 60_000, 1_000])).toEqual([])
    expect(run([120_000, 119_000])).toEqual([])
  })
  test('a prompt under 20k tokens gets none', () => {
    expect(run([299_000, 119_000, 1_000], { size: 19_999 })).toEqual([])
  })
  test('no time left gets none: a late tick after sleep sends nothing', () => {
    expect(run([299_000, 0, 0])).toEqual([])
  })
  test('a busy tick waits, and the next idle tick with time left sends it', () => {
    let watch = notifyStep(undefined, at(299_000), limits).watch
    const busy = notifyStep(watch, at(110_000, { busy: true }), limits)
    expect(busy.due).toBe(false)
    watch = busy.watch
    const idle = notifyStep(watch, at(90_000), limits)
    expect(idle.due).toBe(true)
    expect(notifyStep(idle.watch, at(80_000), limits).due).toBe(false)
  })
  test('a new entry starts over; a threshold at or above the lifetime never fires', () => {
    let watch = notifyStep(undefined, at(299_000), limits).watch
    watch = notifyStep(watch, at(100_000), limits).watch
    watch = notifyStep(watch, at(299_000, { entry: 2 }), limits).watch
    expect(notifyStep(watch, at(110_000, { entry: 2 }), limits).due).toBe(true)
    expect(run([299_000, 100_000], {}, { thresholdMs: 300_000, minTokens: 20_000 })).toEqual([])
  })
})

describe('native notification: the words and the banner', () => {
  test('the text names the project, the time left and the prompt size', () => {
    expect(noticeText('shop', 119_200, 81_300)).toBe('shop: prompt cache expires in 2:00. Send a message to keep 81.3k tokens warm.')
  })
  test('a banner carries the words only where the channel left them out', () => {
    expect(wantsBanner({ isSent: true, channel: 'terminal_bell' })).toBe(true)
    expect(wantsBanner({ isSent: false, reason: 'no-channel' })).toBe(true)
    for (const channel of ['iterm2', 'iterm2_with_bell', 'kitty', 'ghostty', 'client']) expect(wantsBanner({ isSent: true, channel })).toBe(false)
    for (const reason of ['disabled', 'no-surface', 'refused']) expect(wantsBanner({ isSent: false, reason })).toBe(false)
  })
})

// The module end to end. The tick reads $.clock.now(), so a mock clock started at the real time moves the countdown.
type Notice = { text: string; key?: string; title?: string }
type Sent = { isSent: true; channel: string } | { isSent: false; reason: string }

function noticeEngine(on: On, calls: Calls, sent: Sent | Error = { isSent: true, channel: 'terminal_bell' }, osascript: 'ok' | 'missing' = 'ok', files: Record<string, string> = {}, requestMs = 0) {
  const notes: Notice[] = []
  const runs: string[][] = []
  const t0 = Date.now()
  const clock = mock.clock(on, { now: t0 })
  fakeEngine(on, {}, calls, undefined, [], files, 'mock', requestMs > 0 ? () => clock.advance(requestMs) : undefined)
  on('session.cwd', () => ({ value: '/Users/me/work/shop' }) as never)
  on('ui.notify', ($, e) => {
    notes.push(e as Notice)
    if (sent instanceof Error) throw sent
    return { value: sent } as never
  })
  on('process.run', ($, e) => {
    const argv = (e as { argv: readonly string[] }).argv
    // a resume reads its transcript with tail first: say no, so it falls back to fs.read
    if (argv[0] === 'tail') return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
    runs.push([...argv])
    if (osascript === 'missing') throw new Error('spawn osascript ENOENT')
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('turn.start', ($, e) => ({ turnId: (e as { turnId: string }).turnId }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  return { clock, notes, runs, t0 }
}

// a resumed conversation whose last request was at `at`: 81.3k tokens, written for 5 minutes
const resumedAt = (at: number) =>
  JSON.stringify({
    type: 'assistant',
    isSidechain: false,
    requestId: 'rr',
    timestamp: new Date(at).toISOString(),
    message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 1_000, cache_creation: { ephemeral_5m_input_tokens: 1_000 } } },
  })

const START = { cwd: '/Users/me/work/shop', surface: 'terminal', isInteractive: true } as never
const whyLines = (calls: Calls) => calls.logs.filter(l => /no native notification/.test(l))

describe('native notification: the module', () => {
  test('the clock sends one $.ui.notify at notifySeconds, naming the project, the time left and the size', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(175_000)
    expect(notes).toEqual([])
    await clock.advance(10_000)
    expect(notes.length).toBe(1)
    expect(notes[0]?.text).toMatch(/^shop: prompt cache expires in [12]:\d\d\. Send a message to keep 81\.3k tokens warm\.$/)
    expect(notes[0]?.key).toBe('cache-expiry')
    await clock.advance(60_000)
    expect(notes.length).toBe(1)
  })

  test('notifySeconds moves the moment', { options: { notifySeconds: 30 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(265_000)
    expect(notes).toEqual([])
    await clock.advance(10_000)
    expect(notes.length).toBe(1)
  })

  test('after a bell, osascript shows the words, passed as arguments and never as script source', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes, runs } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(185_000)
    expect(runs.length).toBe(1)
    expect(runs[0]?.[0]).toBe('osascript')
    expect(runs[0]?.at(-2)).toBe(notes[0]?.text)
    expect(runs[0]?.at(-1)).toBe('cache-meter')
    expect(runs[0]?.slice(0, -2).join(' ')).not.toContain('shop')
  })

  test('a channel that shows the words itself gets no banner', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes, runs } = noticeEngine(on, calls, { isSent: true, channel: 'ghostty' })
    await $.session.start(START)
    await step($)
    await clock.advance(185_000)
    expect(notes.length).toBe(1)
    expect(runs).toEqual([])
  })

  test('no notification while a main-loop turn runs; it comes once the turn ends', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(100_000)
    await $.turn.start({ turnId: 't2', text: '' } as never)
    await clock.advance(90_000)
    expect(notes).toEqual([])
    await $.turn.complete({ turnId: 't2', reason: 'completed' } as never)
    await clock.advance(2_000)
    expect(notes.length).toBe(1)
  })

  test('a subagent turn does not hold it back', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await $.turn.start({ turnId: 'a1', text: '', agentId: 'agent-1' } as never)
    await clock.advance(185_000)
    expect(notes.length).toBe(1)
  })

  test('notify: false sends nothing; the toasts stay as they are', { options: { notify: false, notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes, runs } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(250_000)
    expect(notes).toEqual([])
    expect(runs).toEqual([])
    expect(calls.toasts?.some(t => /cache expires in/.test(t))).toBe(true)
  })

  test('no channel and no osascript: one line says why, once', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const files: Record<string, string> = {}
    const { clock, notes, t0 } = noticeEngine(on, calls, { isSent: false, reason: 'no-channel' }, 'missing', files)
    await $.session.start(START)
    await step($)
    await clock.advance(185_000)
    expect(notes.length).toBe(1)
    // another conversation, resumed: its last request was at the mock clock's now, and its cache lapses too
    files['/t/s2.jsonl'] = resumedAt(t0 + 185_000)
    await $.classic.SessionStart({ session_id: 's2', transcript_path: '/t/s2.jsonl', cwd: '/repo', source: 'resume' } as never)
    await clock.advance(185_000)
    expect(notes.length).toBe(2)
    expect(whyLines(calls).length).toBe(1)
  })

  test('notifications turned off by the person: no banner and no line', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, runs } = noticeEngine(on, calls, { isSent: false, reason: 'disabled' })
    await $.session.start(START)
    await step($)
    await clock.advance(185_000)
    expect(runs).toEqual([])
    expect(whyLines(calls)).toEqual([])
  })

  test('a notify that throws leaves the meter and the toasts working', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls, new Error('a hook denied it'))
    await $.session.start(START)
    await step($)
    await clock.advance(250_000)
    expect(notes.length).toBe(1)
    expect(calls.logs.some(l => /notice failed/.test(l))).toBe(true)
    expect(calls.toasts?.some(t => /cache expires in/.test(t))).toBe(true)
  })
})

describe('native notification: a reply longer than the lifetime less notifySeconds', () => {
  test('a request this process saw is armed at once; one under 20k or with a threshold at or above the lifetime is not', () => {
    const p = { thresholdMs: 120_000, minTokens: 20_000, lifetimeMs: 300_000 }
    expect(watchFresh(1, 81_300, p)).toEqual({ entry: 1, state: 'armed' })
    expect(watchFresh(1, 19_999, p).state).toBe('small')
    expect(watchFresh(1, 81_300, { ...p, thresholdMs: 300_000 }).state).toBe('late')
    // armed under the threshold already: the first idle tick sends it
    expect(notifyStep(watchFresh(1, 81_300, p), { entry: 1, left: 100_000, size: 81_300, busy: false }, p).due).toBe(true)
  })

  test('a reply that took 200 s of a 5-minute cache still gets its notification after it ends', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    // the request streams for 200 s: the countdown runs from its start, the sample lands at its end
    const { clock, notes } = noticeEngine(on, calls, undefined, 'ok', {}, 200_000)
    await $.session.start(START)
    await step($)
    await clock.advance(2_000)
    expect(notes.length).toBe(1)
    expect(notes[0]?.text).toMatch(/expires in 1:\d\d/)
  })
})

describe('native notification: the default moment', () => {
  test('by default it comes 5 minutes before a 1-hour cache lapses', { options: { ttl: '1h' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(3_290_000)
    expect(notes).toEqual([])
    await clock.advance(20_000)
    expect(notes.length).toBe(1)
    expect(notes[0]?.text).toMatch(/expires in (5:00|4:\d\d)\./)
  })

  test('by default a 5-minute cache gets none: 5 minutes is its whole lifetime, so it would fire after every reply', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, notes } = noticeEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(310_000)
    expect(notes).toEqual([])
    expect(calls.toasts?.some(t => /cache expires in/.test(t))).toBe(true)
  })
})

// ---- keep-alive ---------------------------------------------------------------
//
// Requirements, each with its tests below:
//   R1  while the conversation waits on work that will send its next request (a
//       background subagent or workflow left running by the main turn, or a main-loop
//       tool call still running), the cache is re-read shortly before it lapses: on by
//       default, off with keepalive: false
//   R2  a ping is the main thread's last request again with one token out:
//       $.model.complete({ from: {}, maxTokens: 1 })
//   R3  each ping is timed from the start of the request before it (the real one, then
//       each ping), 30 s ahead on a 5-minute cache and 10 minutes ahead on a 1-hour one
//   R4  never a lapsed entry, never two at once, never one a real request overtook, at
//       most keepaliveMaxPings for one request
//   R5  a ping that read the cache goes on; one that wrote it gets one more; one that left
//       most of its prompt uncached, a refusal or a second write in a row stops them; a
//       transient failure is tried again; a refused call turns them off for the session
//   R6  shells, monitors, a new turn, a compaction, /clear and small prompts keep nothing warm
//   R7  the band says it: when the next ping goes, and how many kept the cache; the
//       countdown, the toasts and the notification follow the ping
//   R8  a reload of the module keeps the pings and what the turn left running

describe('keep-alive: what the conversation waits on (R1, R6)', () => {
  test('subagents, remote agents and workflows count; shells, monitors and finished tasks do not', () => {
    expect(waitsOn([{ type: 'subagent', status: 'running' }, { type: 'workflow', status: 'pending' }, { type: 'remote_agent', status: 'running' }])).toBe(3)
    expect(waitsOn([{ type: 'shell', status: 'running' }, { type: 'monitor', status: 'running' }])).toBe(0)
    expect(waitsOn([{ type: 'subagent', status: 'completed' }, { type: 'workflow', status: 'killed' }, { type: 'subagent', status: 'failed' }])).toBe(0)
    expect(waitsOn([])).toBe(0)
    expect(waitsOn(undefined)).toBe(0)
  })
})

describe('keep-alive: the rules (R3, R4, R5)', () => {
  const kept = (over: Partial<KeepAlive> = {}): KeepAlive => ({ of: T0, at: T0, n: 0, ...over })
  const policy5m = { maxPings: 6, minTokens: 20_000, leadMs: keepaliveLead('5m') }
  const at = (now: number, over: Partial<KeepMoment> = {}): KeepMoment => ({ last: sample(), kept: undefined, ttl: '5m', now, waiting: true, pinging: false, off: false, ...over })

  test('the lead: 30 s of a 5-minute cache, 10 minutes of a 1-hour one, and ahead of an early idle compaction', () => {
    expect(keepaliveLead('5m')).toBe(30_000)
    expect(keepaliveLead('1h')).toBe(600_000)
    expect(keepaliveLead('1h', idlePolicy({ flag: { mode: 'compact' } }))).toBe(600_000)
    expect(keepaliveLead('1h', idlePolicy({ flag: { mode: 'compact', fireAtFraction: 0.5 } }))).toBe(1_860_000)
    expect(keepaliveLead('1h', idlePolicy({ flag: { mode: 'off', fireAtFraction: 0.5 } }))).toBe(600_000)
  })

  test('due 30 s before a 5-minute entry lapses, counted from the request start', () => {
    expect(keepAliveStep(at(T0 + 269_999), policy5m)).toEqual({ act: 'wait', dueAt: T0 + 270_000 })
    expect(keepAliveStep(at(T0 + 270_000), policy5m)).toEqual({ act: 'ping' })
  })

  test('after a ping, the next is counted from the ping start; pings for an earlier request count for nothing', () => {
    expect(keepAliveStep(at(T0 + 400_000, { kept: kept({ at: T0 + 271_000, n: 1 }) }), policy5m)).toEqual({ act: 'wait', dueAt: T0 + 541_000 })
    expect(keepAliveStep(at(T0 + 270_000, { kept: kept({ of: T0 - 1, at: T0 + 200_000, n: 6 }) }), policy5m)).toEqual({ act: 'ping' })
  })

  test('nothing while not waiting, off, uncached, small, or stopped', () => {
    expect(keepAliveStep(at(T0 + 280_000, { waiting: false }), policy5m)).toEqual({ act: 'none' })
    expect(keepAliveStep(at(T0 + 280_000, { off: true }), policy5m)).toEqual({ act: 'none' })
    expect(keepAliveStep(at(T0 + 280_000, { last: sample({ read: 0, write: 0 }) }), policy5m)).toEqual({ act: 'none' })
    expect(keepAliveStep(at(T0 + 280_000, { last: sample({ read: 15_000, write: 1_000, fresh: 100 }) }), policy5m)).toEqual({ act: 'none' })
    expect(keepAliveStep(at(T0 + 280_000, { last: undefined }), policy5m)).toEqual({ act: 'none' })
    expect(keepAliveStep(at(T0 + 280_000, { kept: kept({ stopped: 'why' }) }), policy5m)).toEqual({ act: 'none' })
  })

  test('never two at once, never a lapsed entry', () => {
    expect(keepAliveStep(at(T0 + 280_000, { pinging: true }), policy5m)).toEqual({ act: 'wait', dueAt: T0 + 270_000 })
    expect(keepAliveStep(at(T0 + 300_000), policy5m)).toEqual({ act: 'stop', why: 'the cache had already lapsed' })
    expect(keepAliveStep(at(T0 + 3_600_000, { ttl: '1h' }), { ...policy5m, leadMs: 600_000 }).act).toBe('stop')
  })

  test('the cap is read when the next ping is due, so the last one still counts down its whole lifetime', () => {
    const k = kept({ at: T0 + 270_000, n: 6 })
    expect(keepAliveStep(at(T0 + 500_000, { kept: k }), policy5m)).toEqual({ act: 'wait', dueAt: T0 + 540_000 })
    expect(keepAliveStep(at(T0 + 540_000, { kept: k }), policy5m)).toEqual({ act: 'stop', why: 'sent 6 pings for one request, the most allowed' })
  })

  test('a failure worth trying again holds the next ping until retryAt', () => {
    expect(keepAliveStep(at(T0 + 275_000, { kept: kept({ n: 1, retryAt: T0 + 280_000 }) }), policy5m)).toEqual({ act: 'wait', dueAt: T0 + 280_000 })
    expect(keepAliveStep(at(T0 + 280_000, { kept: kept({ n: 1, retryAt: T0 + 280_000 }) }), policy5m)).toEqual({ act: 'ping' })
  })

  // measured on 2.1.346: what each ping read, against what the last request of the conversation had cached
  test('a ping is kept when it read 90% of what the last request cached, as measured between turns and mid-turn after a turn', () => {
    // between turns, interactive: all of it
    expect(judgePing(301_502, sample({ read: 300_788, write: 714 }))).toEqual({ kept: true })
    // mid-turn in a second turn: the turn before, less what this turn added
    expect(judgePing(29_367, sample({ read: 29_367, write: 33 }))).toEqual({ kept: true })
  })

  test('a ping that read another prompt, or found the entry gone, is not kept, as measured before any turn had ended', () => {
    // mid-turn in a first turn: the system prompt alone
    expect(judgePing(14_208, sample({ read: 14_208, write: 15_111 }))).toEqual({ kept: false, stop: 'a ping read 14.2k of the 29.3k tokens the last request cached' })
    // at the end of a single-request first turn: a prompt of its own, read in part and written
    expect(judgePing(16_595, sample({ read: 14_208, write: 15_156 })).kept).toBe(false)
    expect(judgePing(0, sample()).kept).toBe(false)
  })

  test('a transient failure: no status, a timeout, an overload or a server error; a refusal or a rate limit is not', () => {
    for (const status of [null, undefined, 408, 500, 503, 529]) expect(transient(status)).toBe(true)
    for (const status of [400, 401, 402, 403, 404, 413, 429]) expect(transient(status)).toBe(false)
  })

  test('the countdown and the advice count from the last ping', () => {
    const last = sample()
    expect(anchorOf(last, kept({ at: T0 + 270_000, n: 1 }))).toBe(T0 + 270_000)
    expect(anchorOf(last, kept({ of: T0 - 5, at: T0 + 270_000 }))).toBe(T0)
    expect(advise(last, undefined, policy, T0 + 310_000, false).kind).toBe('expired')
    expect(advise(last, undefined, policy, T0 + 310_000, false, T0 + 270_000).kind).toBe('warm')
  })

  test('the band words (R7)', () => {
    const wait = { act: 'wait', dueAt: T0 + 90_000 } as const
    expect(keepaliveNote(undefined, wait, T0, false, 6)).toBe('keep-alive in 1:30')
    expect(keepaliveNote(kept({ n: 2 }), wait, T0, false, 6)).toBe('kept warm ×2 · next ping in 1:30')
    expect(keepaliveNote(kept({ n: 6 }), wait, T0, false, 6)).toBe('kept warm ×6')
    expect(keepaliveNote(kept({ n: 1 }), { act: 'none' }, T0, true, 6)).toBe('keep-alive: pinging')
    expect(keepaliveNote(undefined, { act: 'none' }, T0, false, 6)).toBeUndefined()
  })
})

// what a ping answered in a live session (2.1.346, Opus 5.5, between turns): the whole prefix read, one token out
const MEASURED = { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 70, output_tokens: 1, cache_read_input_tokens: 301_502, cache_creation_input_tokens: 45 }, model: 'claude-opus-5-5' }
const used = (read: number, write: number, fresh: number) => ({ isAnswered: false, reason: 'empty-reply', usage: { input_tokens: fresh, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write } })
const apiError = (status: number | null) => ({ isAnswered: false, reason: 'api-error', status, error: 'api_error', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })

const SUBAGENT = { id: 'a1', type: 'subagent', status: 'running', description: 'review the diff', agent_type: 'general-purpose' }
const WORKFLOW = { id: 'w1', type: 'workflow', status: 'running', description: 'audit', name: 'audit' }
const SHELL = { id: 'b1', type: 'shell', status: 'running', description: 'dev server', command: 'npm run dev' }
const MONITOR = { id: 'm1', type: 'monitor', status: 'running', description: 'log tail', command: 'tail -f x' }

type Reply = object | 'deny' | Promise<object>

// The module end to end on a mock clock: `reply(n)` answers the n-th ping.
function keepEngine(on: On, calls: Calls, reply: (n: number) => Reply = () => MEASURED, opts: { cache?: { read: number; write: number; fresh?: number }; env?: Record<string, string>; files?: Record<string, string> } = {}) {
  const pings: Record<string, unknown>[] = []
  const clock = mock.clock(on, { now: Date.now() })
  fakeEngine(on, opts.env ?? {}, calls, opts.cache, [], opts.files ?? {}, 'mock')
  on('model.complete', async ($, e) => {
    pings.push(e as never)
    const r = await reply(pings.length)
    if (r === 'deny') return { deny: 'no `from` in this Claude Code' } as never
    return { value: r } as never
  })
  on('classic.Stop', () => ({}) as never)
  on('turn.start', ($, e) => ({ turnId: (e as { turnId: string }).turnId }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  return { clock, pings }
}

// A request is stamped with Date.now() and the tick reads the mock clock, so in these tests no request
// follows a clock.advance: it would look as old as the advance. In a session both read the same clock.

// a ping's answer lands after the tick that sent it
const settle = () => new Promise(r => setTimeout(r, 20))
const stopWith = ($: Engine, ...tasks: object[]) => $.classic.Stop({ stop_hook_active: false, background_tasks: tasks } as never)
const bandText = async ($: Engine) => {
  const ui = await band($)
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
  await ui.unmount()
  return texts
}
// to the moment a 5-minute entry's ping is due (270 s after the request), and just past it
async function toPing(clock: { advance: (ms: number) => Promise<unknown> }, before = 265_000) {
  await clock.advance(before)
  await settle()
}

describe('keep-alive: between turns (R1, R2, R3)', () => {
  test('by default, a turn that leaves a subagent running is kept warm: the last request again, one token out, 30 s before a 5-minute cache lapses', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    expect(await bandText($)).toMatch(/keep-alive in 4:[23]\d/)
    await toPing(clock)
    expect(pings).toEqual([])
    await clock.advance(10_000)
    await settle()
    expect(pings.length).toBe(1)
    expect(pings[0]).toMatchObject({ from: {}, maxTokens: 1 })
    expect(String(pings[0]?.prompt)).toMatch(/keep-alive/)
    const text = await bandText($)
    expect(text).toMatch(/kept warm ×1 · next ping in 4:[23]\d/)
    // the entry's lifetime counts from the ping now
    expect(text).toMatch(/expires in 4:[45]\d|expires in 5:00/)
    expect(calls.logs.join('\n')).toMatch(/keep-alive ping 1: kept, read 302k \+ wrote 45 \+ new 70/)
  })

  test('each ping is timed from the start of the one before', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    expect(pings.length).toBe(1)
    await toPing(clock, 260_000)
    expect(pings.length).toBe(1)
    await toPing(clock, 10_000)
    expect(pings.length).toBe(2)
  })

  test('a workflow left running counts as a subagent does', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, WORKFLOW)
    await toPing(clock, 275_000)
    expect(pings.length).toBe(1)
  })

  test('a 1-hour cache is pinged 10 minutes before it lapses', { options: { ttl: '1h' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 2_995_000)
    expect(pings).toEqual([])
    await toPing(clock, 10_000)
    expect(pings.length).toBe(1)
  })

  test('keepalive: false sends nothing, and the toasts stay as they are', { options: { keepalive: false } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 600_000)
    expect(pings).toEqual([])
    expect(calls.toasts?.some(t => /cache expires in/.test(t))).toBe(true)
    expect(await bandText($)).not.toMatch(/keep-alive|kept warm/)
  })
})

describe('keep-alive: what keeps nothing warm (R6)', () => {
  test('a background shell or monitor: it may run for good', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SHELL, MONITOR)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('a turn that leaves nothing running', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('a new main turn stands the wait down; its own Stop says again what is left running', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await $.turn.start({ turnId: 't2', text: '' } as never)
    await $.turn.complete({ turnId: 't2', reason: 'completed' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('a subagent\'s own Stop is not the main turn\'s', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await $.classic.Stop({ stop_hook_active: false, agent_id: 'a9', background_tasks: [SUBAGENT] } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('a prompt under 20k tokens is cheap to write again: not kept warm', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, undefined, { cache: { read: 12_000, write: 500 } })
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('an entry that lapsed before the wait began is never pinged', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await clock.advance(301_000)
    await stopWith($, SUBAGENT)
    await toPing(clock, 600_000)
    expect(pings).toEqual([])
  })

  test('a compaction ends the pings: the conversation they kept is gone', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await new Promise(r => setTimeout(r, 5))
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'old', toolUses: [], toolResults: [] }] } as never)
    await toPing(clock, 600_000)
    expect(pings).toEqual([])
  })

  test('/clear starts over with nothing to keep warm', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
    await toPing(clock, 600_000)
    expect(pings).toEqual([])
  })
})

describe('keep-alive: during a long tool call (R1)', () => {
  // a tool call the test holds open until it lets go
  function heldTool(on: On) {
    let release = () => {}
    on('tool.call', async () => {
      await new Promise<void>(r => (release = r))
      return { result: { stdout: '', stderr: '', interrupted: false } } as never
    })
    return () => release()
  }

  // a turn that ended, then the one that waits on a tool call: a ping re-reads what the first left
  async function secondTurn($: Engine) {
    await $.session.start(START)
    await step($, { turnId: 't0' })
    await $.turn.start({ turnId: 't1', text: '' } as never)
    await step($)
  }

  test('a main-loop tool call still running at the moment is pinged for, once per lifetime', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const release = heldTool(on)
    await secondTurn($)
    const call = $.tool.call({ tool: 'Bash', command: 'sleep 3600' } as never)
    await toPing(clock, 265_000)
    expect(pings).toEqual([])
    await toPing(clock, 10_000)
    expect(pings.length).toBe(1)
    await toPing(clock, 260_000)
    expect(pings.length).toBe(1)
    release()
    await call
    // the call is back: the turn's own next request reads the cache, nothing to wait for
    await toPing(clock, 600_000)
    expect(pings.length).toBe(1)
  })

  test('a tool call that waits on the person (a question, a permission prompt) is not pinged for: they may not come back', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const release = heldTool(on)
    on('session.state', ($, e) => ({ status: (e as { status: string }).status }) as never)
    await secondTurn($)
    const call = $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
    await $.session.state({ status: 'waiting', waitingFor: 'input needed' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
    // answered: the tool runs on, the next request is sure again, and the entry has not lapsed yet
    await $.session.state({ status: 'busy' } as never)
    await toPing(clock, 10_000)
    expect(pings.length).toBe(1)
    release()
    await call
  })

  test('a call an interrupted turn left hanging pings for nothing once the turn is over, nor after the next', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const release = heldTool(on)
    await secondTurn($)
    const call = $.tool.call({ tool: 'Bash', command: 'sleep 3600' } as never)
    await $.turn.complete({ turnId: 't1', reason: 'interrupted' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
    await $.turn.start({ turnId: 't2', text: '' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
    release()
    await call
  })

  test('a long tool call in the conversation\'s first turn is not pinged for: no turn has ended to re-read', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const release = heldTool(on)
    await $.session.start(START)
    await $.turn.start({ turnId: 't1', text: '' } as never)
    await step($)
    const call = $.tool.call({ tool: 'Bash', command: 'sleep 3600' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
    release()
    await call
  })

  test('a subagent\'s tool call is not the main loop\'s', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const release = heldTool(on)
    await secondTurn($)
    const call = $.tool.call({ tool: 'Bash', command: 'sleep 3600', agentId: 'a1' } as never)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
    release()
    await call
  })
})

describe('keep-alive: answers (R4, R5)', () => {
  test('a request that starts while a ping is out takes its place: the ping is not counted', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    let answer = (_: object) => {}
    const { clock, pings } = keepEngine(on, calls, () => new Promise<object>(r => (answer = r)))
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    expect(pings.length).toBe(1)
    await $.turn.start({ turnId: 't2', text: '' } as never)
    await step($, { turnId: 't2' })
    answer(MEASURED)
    await settle()
    expect(await bandText($)).not.toMatch(/kept warm/)
  })

  test('a ping that wrote the prompt instead of reading it (another prompt, or the entry gone) stops them at once, with a line', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, () => used(1_000, 80_000, 300))
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    await toPing(clock, 600_000)
    expect(pings.length).toBe(1)
    expect(calls.logs.join('\n')).toMatch(/keep-alive stopped: a ping read 1k of the 81k tokens the last request cached/)
  })

  test('a ping that read the system prompt alone (the measured first-turn answer) stops them at once', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, () => used(14_208, 0, 14_455))
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    await toPing(clock, 600_000)
    expect(pings.length).toBe(1)
    expect(await bandText($)).not.toMatch(/kept warm ×1 · next/)
  })

  test('a refusal (401) stops them with a line; the countdown goes back to the expiry warnings', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, () => apiError(401))
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    await toPing(clock, 600_000)
    expect(pings.length).toBe(1)
    expect(calls.logs.join('\n')).toMatch(/keep-alive stopped: the API refused a ping \(status 401\)/)
  })

  test('an overload (529) is tried again a third of the lead later, and counts toward the most', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, n => (n === 1 ? apiError(529) : MEASURED))
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 271_000)
    expect(pings.length).toBe(1)
    await toPing(clock, 11_000)
    expect(pings.length).toBe(2)
    expect(await bandText($)).toMatch(/kept warm ×2/)
  })

  test('a Claude Code that refuses the call turns the keep-alive off for the session: one debug line, no retries', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls, () => 'deny')
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    await toPing(clock, 600_000)
    expect(pings.length).toBe(1)
    expect(calls.logs.filter(l => /keep-alive off for this session/.test(l)).length).toBe(1)
    expect(await bandText($)).not.toMatch(/keep-alive|kept warm/)
  })

  test('at most keepaliveMaxPings for one request, then a line', { options: { keepaliveMaxPings: 2 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    for (let i = 0; i < 4; i++) await toPing(clock, 271_000)
    expect(pings.length).toBe(2)
    expect(calls.logs.join('\n')).toMatch(/keep-alive stopped: sent 2 pings for one request/)
    expect(await bandText($)).toMatch(/kept warm ×2/)
  })
})

describe('keep-alive: the countdown, the warnings and a reload (R7, R8)', () => {
  test('no expiry toast or notification while the keep-alive will ping', { options: { notifySeconds: 120 } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    const notes: unknown[] = []
    on('ui.notify', ($, e) => {
      notes.push(e)
      return { value: { isSent: true, channel: 'ghostty' } } as never
    })
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 600_000)
    expect(pings.length).toBe(2)
    expect(calls.toasts?.filter(t => /cache expires in/.test(t))).toEqual([])
    expect(notes).toEqual([])
  })

  test('an idle compaction after a ping is reported, with how to keep the whole conversation', { options: { ttl: '1h' } }, async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const files = { '/home/me/.claude.json': JSON.stringify({ cachedGrowthBookFeatures: { tengu_sunny_locket: { mode: 'compact' } } }) }
    const { clock, pings } = keepEngine(on, calls, undefined, { cache: { read: 230_000, write: 1_000 }, env: { HOME: '/home/me' }, files })
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    // 10 minutes ahead of the hour: before the idle compaction at 54 minutes
    await toPing(clock, 3_005_000)
    expect(pings.length).toBe(1)
    await $.session.compact({ trigger: 'idle', messages: [{ role: 'user', text: 'old', toolUses: [], toolResults: [] }] } as never)
    expect(calls.logs.join('\n')).toMatch(/compacted the idle conversation although the keep-alive had kept its cache warm.*"idleCompaction": false/)
  })

  test('a reload mid-turn does not bring back the last turn\'s wait', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await $.turn.start({ turnId: 't2', text: '' } as never)
    await $.session.start(START)
    await toPing(clock, 280_000)
    expect(pings).toEqual([])
  })

  test('the task types a turn left running go to the debug log', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, WORKFLOW, SHELL)
    expect(calls.logs.join('\n')).toMatch(/the turn left workflow \(running\), shell \(running\) running; the keep-alive waits on 1/)
  })

  test('a reload of the module keeps the pings and what the turn left running', async ($, on) => {
    const calls: Calls = { status: [], logs: [], toasts: [] }
    const { clock, pings } = keepEngine(on, calls)
    await $.session.start(START)
    await step($)
    await stopWith($, SUBAGENT)
    await toPing(clock, 275_000)
    expect(pings.length).toBe(1)
    await $.session.start(START)
    expect(await bandText($)).toMatch(/kept warm ×1/)
    await toPing(clock, 275_000)
    expect(pings.length).toBe(2)
  })
})
