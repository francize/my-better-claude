/**
 * cache-meter — Claude Mod
 *
 * A prompt-cache meter for Claude Code. Every main-loop request reports how
 * many prompt tokens the cache served (`cache_read_input_tokens`), wrote
 * (`cache_creation_input_tokens`) and sent uncached (`input_tokens`); this mod
 * keeps those per request and per turn, counts down to the moment the cache
 * lapses, and says what to do about it: keep going, /compact or /clear.
 *
 *   - `turn.step` reads each main-loop request's usage (subagents have their
 *     own prefixes and are left out). Only the main loop's requests reach it,
 *     and only while a turn runs (2.1.304): Claude Code's side requests (titles,
 *     suggestions, /context's count, /compact's summary) never do, so they can
 *     neither replace the last sample nor restart the countdown
 *   - `command.run`, unfiltered, notes the slash commands run between two
 *     requests; a local command changes nothing here, and a miss right after
 *     one names it
 *   - the samples are mirrored in `$.state`, so a reload of the module (an
 *     option changed in /config, /reload-plugins, a respawned hooks worker)
 *     keeps them; /clear starts a new conversation and a new meter
 *   - a resumed conversation (`claude --resume`, /resume) is read back from its
 *     transcript (`classic.SessionStart`, source resume or fork): the last
 *     request's time and usage, and the lifetime its write asked for, so the
 *     countdown goes on from where the conversation left it
 *   - `$.clock.every(1000)` redraws the countdown, and only while its text
 *     changes: an idle, expired session costs one clock read a second
 *   - a row above the prompt (the AbovePrompt component): the hit rate, the
 *     prompt as read + wrote (+ new, from 10 uncached tokens on), the
 *     countdown and advice. An optional status line entry repeats the hit
 *     rate and countdown
 *   - idle compaction (Claude Code 2.1.290+): when Claude Code will compact
 *     the conversation by itself before the 1-hour cache lapses, the band
 *     counts down to that moment as well as to the expiry, and
 *     `session.compact` (trigger "idle") says when it happened (see idlePolicy
 *     in ./cache.ts for the conditions)
 *   - one native notification per cache entry (`$.ui.notify`, the person's own
 *     preferredNotifChannel and Notification hooks) when the countdown reaches
 *     notifySeconds while Claude waits at the prompt (`turn.start` /
 *     `turn.complete` say when it works; see notifyStep in ./cache.ts). A bell
 *     carries no words, so on macOS `osascript` shows them as a banner. The
 *     plugin writes no OSC 7501: Claude Code owns that stream
 *   - keep-alive: while the conversation waits on work that will send its next
 *     request (between turns, a background subagent or workflow, from
 *     `classic.Stop`'s background_tasks; after the conversation's first
 *     request, a main-loop tool call still running that waits on nobody, from
 *     `tool.call` and `session.state`), the clock re-reads the cache shortly
 *     before it lapses with `$.model.complete({ from: {}, maxTokens: 1 })`, the
 *     main thread's transcript up to any tool call still out with one token
 *     out, so the next request reads the conversation instead of writing it
 *     again (see keepAliveStep and judgePing in ./cache.ts)
 *
 * The lifetime is counted from the start of the request that last wrote or read
 * the cache, as Anthropic documents it. Which lifetime Claude Code asked for
 * follows its documented rules (see decideTtl in ./cache.ts): FORCE_PROMPT_CACHING_5M,
 * CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl setting, ENABLE_PROMPT_CACHING_1H,
 * then the account (1 hour on a Claude subscription, 5 minutes otherwise). A
 * response that wrote the cache names the lifetime it wrote for (turn.step's
 * usage, 2.1.346), and that settles it (writtenTtl). Where none is named the
 * mod watches the gaps between requests instead: a hit more than 5 minutes
 * after the entry was last read, a keep-alive ping included, proves 1 hour
 * (observeTtl). `ttl: "5m" | "1h"` pins it.
 *
 * Needs Claude Code >= 2.1.295 ($.ui.notify); the keep-alive needs `$.model.complete`
 * with `from`, checked on 2.1.346, and stays off for the session where it is refused.
 *
 * Options (pluginConfigs["cache-meter@skills-dir"].options):
 *   ttl: "auto" | "5m" | "1h"   cache lifetime (default auto)
 *   warnSeconds: number         countdown threshold for the warning (default 60)
 *   compactAtTokens: number     prompt size that makes an expired cache suggest /compact (default 100000)
 *   band: boolean               row above the prompt (default true)
 *   status: boolean             entry under the prompt (default false)
 *   toast: boolean              toasts near expiry: at warnSeconds, then 10, 3, 2 and 1 s (default true)
 *   notify: boolean             one native notification near expiry (default true)
 *   notifySeconds: number       countdown threshold for the native notification (default 300; none on a 5-minute cache)
 *   idleCompact: boolean        idle compaction countdown and notice (default true)
 *   keepalive: boolean          keep the cache warm while the conversation waits on its own work (default true)
 *   keepaliveMaxPings: number   the most pings for one request, 1 to 50 (default 0: half of what the rewrite costs, by the price list or a subscription's measured weights)
 */
import type { EngineInterface, Register, TurnStepResult } from 'claude-code'
import {
  advise,
  anchorOf,
  autoMaxPings,
  MAX_PINGS,
  judgePing,
  keepAliveStep,
  keepaliveLead,
  keepaliveNote,
  keptFor,
  transient,
  waitsOn,
  COUNTDOWN_MARKS,
  fit,
  fmtClock,
  fmtPct,
  fmtTokens,
  fromTranscript,
  RESUMED,
  hitRatio,
  idleCompactAt,
  idlePolicy,
  isCachingDisabled,
  accountOf,
  decideTtl,
  observeTtl,
  lifeColor,
  nextToastMark,
  noticeText,
  notifyStep,
  positive,
  promptTokens,
  remainingMs,
  ttlMs,
  wantsBanner,
  watchFresh,
  writtenTtl,
} from './cache.ts'
import type { Account, Advice, CacheEnv, IdleCompact, KeepAlive, KeepStep, Sample, Ttl, Watch } from './cache.ts'
import { noteCommand } from './cache.ts'
import type { Snapshot } from '../types'

const KEEP = 200
// below this a lapsed cache costs too little to interrupt anyone about
const TOAST_MIN_TOKENS = 20_000
// a sound cache leaves a few uncached tokens after its last breakpoint; more means something sits outside it
const NEW_MIN_TOKENS = 10

let samples: Sample[] = []
let ttl: Ttl = '5m'
let baseTtl: Ttl = '5m'
let pinned = false
let observed: Ttl | undefined
let setting: unknown
let account: Account = 'other'
let ttlSource = 'default'
let envSource = 'default'
let env: CacheEnv = {}
let timer: { cancel: () => void } | undefined
let lastKey = ''
let toastedFor = 0
let toastLevel = Infinity
let idle: IdleCompact = idlePolicy({})
// the last compaction of the main conversation: a cache entry older than it is gone
let compacted: { at: number; trigger: string; before?: number; after?: number } | undefined
// slash commands run since the last request, for the next sample's `after`
let pending: string[] = []
// the session id a resumed transcript was read for: the session.end of the one it replaced must not wipe it
let seededFor: string | undefined
// what one read of the transcript copies at most: the last requests are at its end
const TAIL_BYTES = 4_000_000
// the native notification: the entry the clock watches, whether a main-loop turn runs,
// the project its words name, and whether the person was told it has no way out
let watch: Watch | undefined
let busy = false
let place = 'Claude Code'
let saidWhy = false
const NOTICE_KEY = 'cache-expiry'
const BANNER_TITLE = 'cache-meter'
// osascript takes the words as argv, never as AppleScript source
const BANNER = ['osascript', '-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run']
// the keep-alive: its options, the pings for the last request, and what the conversation waits on
let keepOn = true
// the option's number; undefined leaves it to the price (autoMaxPings)
let maxPings: number | undefined
// refused before it went (a Claude Code without `from`): not tried again in this process
let keepOff = false
let kept: KeepAlive | undefined
// background subagents and workflows the last main turn left running (classic.Stop)
let waitingOn = 0
// main-loop tool calls running, and main-loop requests out, now
let toolsOut = 0
let requestsOut = 0
// the session waits on the person (a question, a permission prompt): whether they come back is anyone's guess
let personWaits = false
let pinging = false
// main-loop requests started: a ping that one overtook is not counted
let epoch = 0
// what a ping sends after the transcript; the model reads it and writes one token
const KEEPALIVE_PROMPT = 'cache keep-alive: nothing to answer'
// the longest a ping's answer is waited for, and less where the entry lapses sooner: one given up counts as failed
const PING_TIMEOUT_MS = 60_000

const SNAPSHOT = { plugin: 'cache-meter', key: 'snapshot' } as const

// what a reload of the module would otherwise lose; best effort, the meter works without it
function save($: EngineInterface) {
  const value: Snapshot = { samples, observed: observed ?? null, compacted: compacted ?? null, pending, kept: kept ?? null, waiting: waitingOn }
  return $.state.set(SNAPSHOT, value).catch(() => undefined)
}

// the end of the transcript: `tail` first, as $.fs.read refuses a file over 4 MiB
async function readTail($: EngineInterface, path: string): Promise<string | undefined> {
  const tail = await $.process.run(['tail', '-c', String(TAIL_BYTES), path]).catch(() => undefined)
  if (tail && tail.exitCode === 0) return tail.stdout
  return $.fs.read(path).catch(() => undefined)
}

// One native notification through the person's own channel; the toasts stay either way.
// A bell or no channel leaves the words out, so on macOS a banner carries them.
async function sendNotice($: EngineInterface, text: string) {
  let sent: Awaited<ReturnType<EngineInterface['ui']['notify']>>
  try {
    sent = await $.ui.notify(text, { key: NOTICE_KEY })
  } catch (err) {
    // a hook's deny, a failed write, or a Claude Code before 2.1.295
    $.ui.log(`cache-meter: notice failed: ${String(err)}`, { to: 'debug' })
    return
  }
  $.ui.log(`cache-meter: notice ${sent.isSent ? `sent by ${sent.channel}` : `not sent (${sent.reason})`}`, { to: 'debug' })
  if (!wantsBanner(sent)) return
  // exit 0 is no proof it showed: macOS drops it while Script Editor may not post notifications
  const shown = await $.process.run([...BANNER, text, BANNER_TITLE]).then(
    r => r.exitCode === 0,
    () => false,
  )
  if (shown || sent.isSent || saidWhy) return
  saidWhy = true
  $.ui.log('cache-meter: no native notification here (no channel, no osascript). Set preferredNotifChannel in /config')
}

// a new conversation (/clear, /resume): its cache is a new one
function forget() {
  samples = []
  pending = []
  lastKey = ''
  toastedFor = 0
  compacted = undefined
  observed = undefined
  watch = undefined
  busy = false
  kept = undefined
  waitingOn = 0
  pinging = false
  epoch++
}

// The most pings for the last request: the option's number, or as many as cost half of the rewrite they save.
const pingCap = () => maxPings ?? autoMaxPings(ttl, samples[samples.length - 1]?.model ?? '', account)

// The keep-alive's step on this tick (keepAliveStep in ./cache.ts); none while it is off.
function keepStep(now: number): KeepStep {
  if (!keepOn || keepOff) return { act: 'none' }
  const last = samples[samples.length - 1]
  const off = !last || isCachingDisabled(last.model, env) || (compacted !== undefined && compacted.at > last.startedAt)
  // the next request is sure to come: a main-loop tool call runs in a running turn and waits on no person,
  // or the turn ended with background agents running. A ping during a tool call re-reads the transcript up
  // to that call: the conversation's first request (the first since a compaction) has nothing before its own
  const since = compacted?.at ?? 0
  const earlier = samples.filter(s => s.startedAt > since).length >= 2
  const waiting = requestsOut === 0 && ((busy && toolsOut > 0 && !personWaits && earlier) || (!busy && waitingOn > 0))
  return keepAliveStep({ last, kept, ttl, now, waiting, pinging, off }, { maxPings: pingCap(), minTokens: TOAST_MIN_TOKENS, leadMs: keepaliveLead(ttl, idle) })
}

// One ping: the main thread's transcript again, one token out, given up at `by`, when the entry lapses. A
// refusal turns the keep-alive off for the session; a failure worth trying again waits a third of the lead;
// a ping a real request overtook is not counted.
async function sendPing($: EngineInterface, last: Sample, by: number) {
  pinging = true
  const was = epoch
  const at = await $.clock.now().catch(() => Date.now())
  const base: KeepAlive = keptFor(last, kept) ?? { of: last.startedAt, at: last.startedAt, n: 0 }
  let r: Awaited<ReturnType<EngineInterface['model']['complete']>>
  try {
    r = await $.model.complete({ from: {}, prompt: KEEPALIVE_PROMPT, maxTokens: 1, timeoutMs: Math.max(1_000, Math.min(PING_TIMEOUT_MS, by - at)) })
  } catch (err) {
    pinging = false
    keepOff = true
    lastKey = ''
    $.ui.log(`cache-meter: keep-alive off for this session: ${String(err)}`, { to: 'debug' })
    return
  }
  pinging = false
  lastKey = ''
  if (epoch !== was || samples[samples.length - 1]?.startedAt !== last.startedAt) return
  const n = base.n + 1
  const ms = (await $.clock.now().catch(() => Date.now())) - at
  if (r.isAnswered || r.reason === 'empty-reply') {
    const u = { read: r.usage.cache_read_input_tokens, write: r.usage.cache_creation_input_tokens, fresh: r.usage.input_tokens }
    const v = judgePing(u.read, last)
    // a ping that fell short renewed nothing to count on: the lifetime stays with the last read that did
    kept = v.stop === undefined ? { of: base.of, at, n } : { ...base, n, stopped: v.stop }
    $.ui.log(`cache-meter: keep-alive ping ${n}: ${v.kept ? 'kept' : 'lost'}, read ${fmtTokens(u.read)} + wrote ${fmtTokens(u.write)} + new ${fmtTokens(u.fresh)} in ${(ms / 1000).toFixed(1)}s`, { to: 'debug' })
    if (v.stop !== undefined) $.ui.log(`cache-meter: keep-alive stopped: ${v.stop}`)
  } else if (r.reason === 'api-error' && !transient(r.status)) {
    kept = { ...base, n, stopped: `the API refused a ping (status ${r.status})` }
    $.ui.log(`cache-meter: keep-alive stopped: ${kept.stopped}`)
  } else {
    kept = { ...base, n, retryAt: at + keepaliveLead(ttl, idle) / 3 }
    const why = r.reason === 'api-error' ? `status ${r.status ?? 'none'}` : r.reason
    $.ui.log(`cache-meter: keep-alive ping ${n} failed (${why}), trying again`, { to: 'debug' })
  }
  await save($)
}

// The pings stop for this request; a lapse before any ping is no news (the wait began too late).
function stopKeep($: EngineInterface, last: Sample, why: string) {
  const base: KeepAlive = keptFor(last, kept) ?? { of: last.startedAt, at: last.startedAt, n: 0 }
  kept = { ...base, stopped: why }
  lastKey = ''
  if (base.n > 0) $.ui.log(`cache-meter: keep-alive stopped: ${why}`)
  else $.ui.log(`cache-meter: keep-alive stopped: ${why}`, { to: 'debug' })
  save($)
}

type Policy = { warnMs: number; compactAtTokens: number }

function current(policy: Policy, now: number) {
  const last = samples[samples.length - 1]
  const prev = samples[samples.length - 2]
  const disabled = last ? isCachingDisabled(last.model, env) : isCachingDisabled('', env)
  if (last && compacted && compacted.at > last.startedAt) {
    // the conversation the last request cached is gone: the next one starts from the summary
    const sizes = compacted.before && compacted.after ? ` (${fmtTokens(compacted.before)} → ${fmtTokens(compacted.after)})` : ''
    const how = compacted.trigger === 'idle' ? 'compacted while idle' : 'compacted'
    const advice: Advice = { kind: 'cold', text: `${how}${sizes}: the next message starts from the summary` }
    return { last, advice, left: 0, idleAt: undefined, kept: undefined }
  }
  // a keep-alive ping read the entry since: its lifetime counts from the ping
  const k = keptFor(last, kept)
  const advice: Advice = advise(last, prev, { ttl, ...policy }, now, disabled, k?.at)
  const left = last ? remainingMs({ ...last, startedAt: anchorOf(last, kept) }, ttl, now) : 0
  const idleAt = disabled ? undefined : idleCompactAt(last, ttl, idle, now)
  return { last, advice, left, idleAt, kept: k }
}

// "compacts in 41:12 if idle" until Claude Code compacts on its own, "compacting now (idle)" once that moment has come
const idleClock = (idleAt: number, now: number) => (idleAt > now ? `compacts in ${fmtClock(idleAt - now)} if idle` : 'compacting now (idle)')

const COLOR: Record<Advice['kind'], string | undefined> = {
  warm: 'green',
  soon: 'yellow',
  expired: 'red',
  miss: 'red',
  off: undefined,
  cold: undefined,
  uncached: undefined,
}

const ICON: Record<Advice['kind'], string> = {
  warm: '●',
  soon: '▲',
  expired: '✖',
  miss: '✖',
  off: '○',
  cold: '○',
  uncached: '○',
}

const HIT_COLOR = (pct: number) => (pct >= 80 ? 'green' : pct >= 40 ? 'yellow' : 'red')

function shortLine(policy: Policy, now: number): string {
  const { last, advice, left } = current(policy, now)
  if (!last || advice.kind === 'off') return `cache: ${advice.text}`
  const clock = left > 0 ? ` · ${fmtClock(left)}` : ''
  return `cache ${fmtPct(hitRatio(last))}${clock}`
}

type Settings = { promptCacheTtl?: unknown; idleCompaction?: unknown; autoCompactEnabled?: unknown }

// the settings the mod follows, each from the first settings file that sets it (local over project over user)
async function readSettings($: EngineInterface): Promise<Settings> {
  const home = await $.env.get('HOME').catch(() => undefined)
  const cwd = await $.session.cwd().catch(() => undefined)
  const files = [cwd && `${cwd}/.claude/settings.local.json`, cwd && `${cwd}/.claude/settings.json`, home && `${home}/.claude/settings.json`]
  const out: Settings = {}
  for (const file of files) {
    if (!file) continue
    try {
      const json = JSON.parse(await $.fs.read(file))
      if (out.promptCacheTtl === undefined && (json.promptCacheTtl === '5m' || json.promptCacheTtl === '1h')) out.promptCacheTtl = json.promptCacheTtl
      if (out.idleCompaction === undefined && typeof json.idleCompaction === 'boolean') out.idleCompaction = json.idleCompaction
      if (out.autoCompactEnabled === undefined && typeof json.autoCompactEnabled === 'boolean') out.autoCompactEnabled = json.autoCompactEnabled
    } catch {
      // missing or unreadable: the next file
    }
  }
  return out
}

// Claude Code's global config: the cached idle-compaction rollout flag, and autoCompactEnabled as /config saves it.
// Only those two keys are kept; nothing else in the file is held by the mod.
async function readGlobalConfig($: EngineInterface): Promise<{ flag?: unknown; autoCompact?: unknown }> {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)
  const home = await $.env.get('HOME').catch(() => undefined)
  const file = dir ? `${dir}/.claude.json` : home ? `${home}/.claude.json` : undefined
  if (!file) return {}
  try {
    const json = JSON.parse(await $.fs.read(file))
    const flag = json?.cachedGrowthBookFeatures?.tengu_sunny_locket
    return { flag: flag && typeof flag === 'object' ? flag : undefined, autoCompact: json?.autoCompactEnabled }
  } catch {
    return {}
  }
}

export const register: Register = (on, options) => {
  const policy: Policy = {
    warnMs: positive(options.warnSeconds, 60) * 1000,
    compactAtTokens: positive(options.compactAtTokens, 100_000),
  }
  const showBand = options.band !== false
  const showStatus = options.status === true
  const wantToast = options.toast !== false
  const wantNotify = options.notify !== false
  const notifyMs = positive(options.notifySeconds, 300) * 1000
  const showIdle = options.idleCompact !== false
  keepOn = options.keepalive !== false
  const askedPings = Math.floor(positive(options.keepaliveMaxPings, 0))
  maxPings = askedPings >= 1 ? Math.min(MAX_PINGS, askedPings) : undefined

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    forget()
    // a reload (not a new process) finds the conversation's samples in $.state
    const snap = (await $.state.get(SNAPSHOT).catch(() => undefined))?.value
    if (snap) {
      samples = snap.samples
      pending = snap.pending
      compacted = snap.compacted ?? undefined
      kept = snap.kept ?? undefined
      waitingOn = snap.waiting ?? 0
    }
    keepOff = false
    const none = () => undefined
    env = {
      enable1h: await $.env.get('ENABLE_PROMPT_CACHING_1H').catch(none),
      force5m: await $.env.get('FORCE_PROMPT_CACHING_5M').catch(none),
      ttlVar: await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(none),
      disableAll: await $.env.get('DISABLE_PROMPT_CACHING').catch(none),
      disableHaiku: await $.env.get('DISABLE_PROMPT_CACHING_HAIKU').catch(none),
      disableSonnet: await $.env.get('DISABLE_PROMPT_CACHING_SONNET').catch(none),
      disableOpus: await $.env.get('DISABLE_PROMPT_CACHING_OPUS').catch(none),
    }
    pinned = options.ttl === '5m' || options.ttl === '1h'
    observed = pinned ? undefined : (snap?.observed ?? undefined)
    const cwd = await $.session.cwd().catch(() => undefined)
    place = cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Claude Code'
    const settings = await readSettings($)
    setting = settings.promptCacheTtl
    const global = await readGlobalConfig($)
    idle = idlePolicy({
      minTokensVar: await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS').catch(none),
      disableAuto: await $.env.get('DISABLE_AUTO_COMPACT').catch(none),
      disableAll: await $.env.get('DISABLE_COMPACT').catch(none),
      setting: settings.idleCompaction,
      autoCompact: settings.autoCompactEnabled ?? global.autoCompact,
      flag: global.flag,
    })
    account = accountOf((await $.session.usage().catch(() => undefined))?.rateLimits ?? [])
    const choice = decideTtl(options.ttl, env, setting, account)
    baseTtl = choice.ttl
    envSource = choice.source
    ttl = observed ?? baseTtl
    ttlSource = observed ? `observed from request timing; ${envSource} said ${baseTtl}` : envSource

    $.ui.log(`cache-meter loaded: ${ttl} cache (${ttlSource})`, { to: 'debug' })
    $.ui.log(`cache-meter: idle compaction ${idle.on ? 'on' : 'off'}, ${idle.why}${idle.known ? '' : ' (rollout flag not found)'}`, { to: 'debug' })
    $.ui.log(`cache-meter: keep-alive ${keepOn ? `on, ${maxPings === undefined ? 'as many pings for one request as cost half a rewrite' : `at most ${maxPings} pings for one request`}` : 'off'}`, { to: 'debug' })

    timer?.cancel()
    timer = $.clock.every(1000, async () => {
      // the wall clock, read through the engine so a test's mock clock moves it
      const now = await $.clock.now().catch(() => Date.now())
      const { last, advice, left, idleAt, kept: k } = current(policy, now)
      const step = keepStep(now)
      if (step.act === 'ping' && last) void sendPing($, last, step.by)
      else if (step.act === 'stop' && last) stopKeep($, last, step.why)
      // the keep-alive pings before the entry lapses: nobody needs telling to send a message
      const keeping = pinging || step.act === 'wait' || step.act === 'ping'
      const keepText = keepOn ? (keepaliveNote(k, step, now, pinging, pingCap()) ?? '') : ''
      const key = `${advice.kind}|${advice.text}|${left > 0 ? fmtClock(left) : ''}|${showIdle && idleAt ? idleClock(idleAt, now) : ''}|${keepText}`
      if (key !== lastKey) {
        lastKey = key
        if (showStatus) $.ui.status(shortLine(policy, now))
        $.ui.invalidate('ui.render')
      }
      const entry = last ? anchorOf(last, kept) : 0
      if (wantToast && last && left > 0 && !keeping && promptTokens(last) >= TOAST_MIN_TOKENS) {
        if (toastedFor !== entry) {
          toastedFor = entry
          toastLevel = Infinity
        }
        // the first toast comes at warnSeconds, then 10, 3, 2 and 1 seconds; a late tick skips to the newest one
        const secs = Math.ceil(left / 1000)
        const mark = nextToastMark(secs, policy.warnMs / 1000, toastLevel)
        if (mark !== undefined) {
          toastLevel = mark
          const tail = secs <= COUNTDOWN_MARKS[0] ? 'send a message now' : `send a message to keep ${fmtTokens(promptTokens(last))} tokens warm`
          $.ui.toast(`cache expires in ${secs >= 60 ? fmtClock(left) : `${secs}s`}: ${tail}`)
        }
      }
      if (wantNotify && last) {
        const told = notifyStep(watch, { entry, left, size: promptTokens(last), busy: busy || keeping }, { thresholdMs: notifyMs, minTokens: TOAST_MIN_TOKENS })
        watch = told.watch
        if (told.due) void sendNotice($, noticeText(place, left, promptTokens(last)))
      }
    })
    return r
  })

  // a main-loop turn runs: "send a message" could not be acted on, so the notification waits
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      busy = true
      // the turn's own Stop says again what it leaves running; one cut short says nothing, so nothing is assumed.
      // A call or request of an earlier turn still counted never settled (an interrupt): it counts no more
      toolsOut = 0
      requestsOut = 0
      if (waitingOn !== 0) {
        waitingOn = 0
        save($)
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) busy = false
    return next(e)
  })

  if (keepOn) {
    // a main-loop tool call that runs long (a foreground subagent, a long command): the turn's next request is sure to come
    on('tool.call', async ($, e, next) => {
      if (e.agentId) return next(e)
      toolsOut++
      try {
        return await next(e)
      } finally {
        toolsOut = Math.max(0, toolsOut - 1)
      }
    }).catch(($, e, next) => next(e))

    // a main turn that ends with background subagents or workflows running: the report of each starts the next one
    on('classic.Stop', async ($, e, next) => {
      if (!e.agent_id) {
        const tasks = e.background_tasks ?? []
        const n = waitsOn(tasks)
        if (tasks.length > 0) $.ui.log(`cache-meter: the turn left ${tasks.map(t => `${t.type} (${t.status})`).join(', ')} running; the keep-alive waits on ${n}`, { to: 'debug' })
        if (n !== waitingOn) {
          waitingOn = n
          lastKey = ''
          save($)
        }
      }
      return next(e)
    }).catch(($, e, next) => next(e))

    on('session.state', async ($, e, next) => {
      personWaits = e.status === 'waiting'
      return next(e)
    })
  }

  on('session.end', async ($, e, next) => {
    // /clear and /resume go on in the same process with another conversation, and
    // no session.start follows them: keep the clock, start the meter over
    if (e.reason === 'clear' || e.reason === 'resume') {
      // the resumed conversation was read in before the old one's end: keep it
      if (e.reason === 'resume' && seededFor !== undefined && seededFor !== e.sessionId) return next(e)
      forget()
      seededFor = undefined
      ttl = baseTtl
      ttlSource = envSource
      save($)
      if (showStatus) $.ui.status(shortLine(policy, Date.now()))
      $.ui.invalidate('ui.render')
      return next(e)
    }
    timer?.cancel()
    timer = undefined
    return next(e)
  })

  // a resumed conversation: its cache may still be warm, so the meter starts from its last request
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    if (e.source !== 'resume' && e.source !== 'fork') return r
    const text = e.transcript_path ? await readTail($, e.transcript_path) : undefined
    const read = text ? fromTranscript(text) : { samples: [] }
    forget()
    seededFor = e.session_id
    if (read.samples.length > 0) {
      samples = read.samples.slice(-KEEP)
    } else if (e.seconds_since_last_response !== undefined && e.context_tokens) {
      // no transcript to read: the hook's own figures, the whole context counted as cached
      const at = Date.now() - e.seconds_since_last_response * 1000
      samples = [{ turnId: RESUMED, index: 0, model: e.model ?? '', startedAt: at, read: e.context_tokens, write: 0, fresh: 0, output: 0 }]
    }
    // the write's own lifetime, which the live usage does not carry; the ttl option still wins
    if (!pinned) {
      observed = read.ttl
      ttl = read.ttl ?? baseTtl
      ttlSource = read.ttl ? `the resumed transcript's last write; ${envSource} said ${baseTtl}` : envSource
    }
    $.ui.log(`cache-meter: resumed, ${samples.length} requests read back, ${ttl} cache (${ttlSource})`, { to: 'debug' })
    await save($)
    if (showStatus) $.ui.status(shortLine(policy, Date.now()))
    $.ui.invalidate('ui.render')
    return r
  }).catch(($, e, next) => next(e))

  // a compaction of the main conversation replaces what the cache held; "idle" is Claude Code compacting on its own (2.1.290+)
  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    // a precompute only prepares a summary; the conversation is unchanged until it is used.
    // "idle" is not in SessionCompactTrigger yet (d.ts of 2.1.304), hence the string: re-check when it is regenerated
    const trigger = String(e.trigger)
    if (e.agentId || trigger === 'precompute' || 'skip' in r) return r
    const pinged = keptFor(samples[samples.length - 1], kept)?.n ?? 0
    kept = undefined
    // no undefined inside: the snapshot in $.state takes JSON only
    compacted = { at: Date.now(), trigger, ...(r.tokensBefore !== undefined && { before: r.tokensBefore }), ...(r.tokensAfter !== undefined && { after: r.tokensAfter }) }
    lastKey = ''
    save($)
    if (trigger === 'idle') {
      const sizes = r.tokensBefore && r.tokensAfter ? ` ${fmtTokens(r.tokensBefore)} → ${fmtTokens(r.tokensAfter)} tokens` : ''
      $.ui.log(`cache-meter: compacted while idle${sizes}, before the ${ttl} cache lapsed`)
      if (showIdle && wantToast) $.ui.toast(`compacted while idle${sizes}: your next message starts from the summary`)
      // not known beforehand: whether a ping puts Claude Code's idle compaction off
      if (pinged > 0) $.ui.log('cache-meter: Claude Code compacted the idle conversation although the keep-alive had kept its cache warm. To keep the whole conversation, set "idleCompaction": false in settings')
    }
    if (showStatus) $.ui.status(shortLine(policy, Date.now()))
    $.ui.invalidate('ui.render')
    return r
  })

  // each main-loop request: what the cache did with it
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    const startedAt = Date.now()
    epoch++
    requestsOut++
    let r: TurnStepResult
    try {
      r = yield* next(e)
    } finally {
      requestsOut = Math.max(0, requestsOut - 1)
    }
    if (r.usage) {
      // a keep-alive ping read the last request's entry since: the lifetime this request met counts from the ping
      const before = samples[samples.length - 1]
      const pings = keptFor(before, kept)
      const pingedAt = before && pings && pings.at > before.startedAt ? pings.at : undefined
      if (before && pingedAt !== undefined) samples[samples.length - 1] = { ...before, pingedAt }
      const sample: Sample = {
        turnId: e.turnId,
        index: e.index,
        model: r.usage.model || e.model,
        startedAt,
        read: r.usage.cache_read_input_tokens,
        write: r.usage.cache_creation_input_tokens,
        fresh: r.usage.input_tokens,
        output: r.usage.output_tokens,
        ...(e.effort !== undefined && { effort: e.effort }),
        ...(pending.length > 0 && { after: pending }),
      }
      samples.push(sample)
      pending = []
      if (samples.length > KEEP) samples = samples.slice(-KEEP)
      if (!pinned) {
        // the account can change under a session: a subscription running out of plan usage moves to usage credits
        account = accountOf((await $.session.usage().catch(() => undefined))?.rateLimits ?? [])
        const choice = decideTtl(options.ttl, env, setting, account)
        baseTtl = choice.ttl
        envSource = choice.source
        if (observed === undefined) {
          ttl = baseTtl
          ttlSource = envSource
        }
        // the lifetime the response names for its own write; where it names none, what the requests' timing shows,
        // unless the pings before it stopped short (a miss may have written the prompt anew: a hit then proves nothing)
        const named = writtenTtl(r.usage)
        const seen = named ?? (pings?.stopped ? observed : observeTtl(samples[samples.length - 2], sample, observed))
        if (seen !== observed) {
          observed = seen
          ttl = seen ?? baseTtl
          ttlSource = `${named ? "the last write's own lifetime" : 'observed from request timing'}; ${envSource} said ${baseTtl}`
          $.ui.log(`cache-meter: cache lifetime is ${ttl} (${ttlSource})`, { to: 'debug' })
        }
      }
      // seen here from its start: armed now, so a reply longer than the lifetime less notifySeconds still gets its notice
      watch = watchFresh(sample.startedAt, promptTokens(sample), { thresholdMs: notifyMs, minTokens: TOAST_MIN_TOKENS, lifetimeMs: ttlMs(ttl) })
      // what the pings came to: the one figure that says whether they saved the rewrite
      if (pings && pingedAt !== undefined) {
        $.ui.log(`cache-meter: after ${pings.n} keep-alive ping${pings.n === 1 ? '' : 's'} the next request read ${fmtTokens(sample.read)} and wrote ${fmtTokens(sample.write)} tokens`)
      }
      lastKey = ''
      save($)
      if (showStatus) $.ui.status(shortLine(policy, Date.now()))
      $.ui.invalidate('ui.render')
    }
    return r
  })

  // every slash command, the person's or a plugin's: observed and passed on, nothing redrawn or reset
  on('command.run', async ($, e, next) => {
    pending = noteCommand(pending, e.command)
    save($)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!showBand || e.props.hasSurvey) return next(e)
    // the engine's clock, as the tick reads it, so the band and the keep-alive agree
    const now = await $.clock.now().catch(() => Date.now())
    const { last, advice, left, idleAt, kept: k } = current(policy, now)
    if (!last && advice.kind !== 'off') return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const columns = e.viewport?.columns ?? 100
    const color = COLOR[advice.kind]
    // The band is one instance: whatever the plugins beneath draw (another mod's band) stays, under this line.
    const below = await next(e)
    const stack = (own: ReturnType<typeof Text>) => (
      <Box flexDirection="column">
        {own}
        {below}
      </Box>
    )

    if (!last) return stack(<Text dimColor>{fit(`cache: ${advice.text}`, columns)}</Text>)

    // one Text with coloured runs: it cannot break into columns, and it truncates at the end
    const ratio = hitRatio(last)
    const counting = advice.kind !== 'uncached' && advice.kind !== 'off' && advice.kind !== 'cold'
    // past the idle-compaction moment after a ping, whether it still comes is not known: no clock for it
    const idleNote = showIdle && idleAt !== undefined && !(k !== undefined && k.n > 0 && now >= idleAt)
    const keepNote = keepOn ? keepaliveNote(k, keepStep(now), now, pinging, pingCap()) : undefined
    const resumed = last.turnId.startsWith(RESUMED) && advice.kind === 'warm' ? 'resumed: the next message can reuse it' : undefined
    // the idle clock and the keep-alive name themselves: no note after them to repeat what they say
    const note = idleNote || keepNote ? undefined : (resumed ?? advice.text)
    const sep = <Text dimColor>{' · '}</Text>
    return stack(
      <Text wrap="truncate-end">
        <Text bold color={color}>{`${ICON[advice.kind]} `}</Text>
        <Text bold color="cyan">cache</Text>
        {sep}
        <Text bold color={HIT_COLOR(ratio * 100)}>{`${fmtPct(ratio)} reused`}</Text>
        {columns >= 70 ? (
          <Text dimColor>
            {' ('}
            <Text color="green">{`${fmtTokens(last.read)} read`}</Text>
            {' + '}
            <Text color="yellow">{`${fmtTokens(last.write)} wrote`}</Text>
            {last.fresh >= NEW_MIN_TOKENS ? ' + ' : null}
            {last.fresh >= NEW_MIN_TOKENS ? <Text color="cyan">{`${fmtTokens(last.fresh)} new`}</Text> : null}
            {')'}
          </Text>
        ) : null}
        {counting ? sep : null}
        {counting ? <Text bold color={left > 0 ? lifeColor(left, ttl, policy.warnMs) : 'red'}>{left > 0 ? `expires in ${fmtClock(left)}` : 'expired'}</Text> : null}
        {counting ? <Text dimColor>{` (${ttl} TTL)`}</Text> : null}
        {keepNote ? sep : null}
        {keepNote ? <Text color="cyan">{keepNote}</Text> : null}
        {idleNote ? sep : null}
        {idleNote && idleAt !== undefined ? <Text bold color="magenta">{idleClock(idleAt, now)}</Text> : null}
        {note ? sep : null}
        {note ? <Text dimColor>{note}</Text> : null}
      </Text>,
    )
  })
}
