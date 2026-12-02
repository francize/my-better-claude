/**
 * cache.ts — the pure half of cache-meter: no `$`, no engine.
 *
 * What it models, from Anthropic's prompt-caching documentation:
 *   - the cache lives 5 minutes by default, 1 hour when asked for; a read
 *     refreshes the entry at no extra cost, and the lifetime is measured from
 *     the START of the request that wrote or read it
 *   - a request's prompt is `input_tokens` (uncached remainder) +
 *     `cache_read_input_tokens` + `cache_creation_input_tokens`
 *   - writes cost 1.25x base input for 5m and 2x for 1h; reads about 0.1x
 *     (less on some models), so an expired cache on a large context is the
 *     expensive moment
 *   - a prefix change (model, effort/thinking settings, tool set, system
 *     prompt) makes the next request write instead of read; a model switch
 *     loses all of it, an effort change at least the messages, unless Claude
 *     Code sends the effort inside the conversation (per-turn effort), which
 *     keeps the cache: measured on 2.1.304, Opus 5.5, `/effort low` read 44.1k
 *     of a 44.2k prompt
 *
 * A local slash command (/context, /cost, /help, /config, /effort, /model ...)
 * sends no request of its own that reaches `turn.step`: only the main loop's
 * requests do, and only while a turn runs. What it can do is change the next
 * request (its output joins the conversation, its setting changes the prefix),
 * so the mod notes it on the next sample (`after`) and names it on a miss.
 *
 * Claude Code's own switches (read from the environment):
 *   ENABLE_PROMPT_CACHING_1H=1   ask for the 1-hour TTL
 *   FORCE_PROMPT_CACHING_5M=1    force the 5-minute TTL, beating the above
 *   DISABLE_PROMPT_CACHING=1     no caching; DISABLE_PROMPT_CACHING_{HAIKU,SONNET,OPUS}
 *                                 turn it off for that model family only
 */

export type Ttl = '5m' | '1h'

export type CacheEnv = {
  enable1h?: string
  force5m?: string
  /** CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" or "1h" for the main conversation */
  ttlVar?: string
  disableAll?: string
  disableHaiku?: string
  disableSonnet?: string
  disableOpus?: string
}

/** One main-loop request, as the API reported it. */
export type Sample = {
  turnId: string
  index: number
  model: string
  /** ms since the epoch when the request started: the cache's lifetime is counted from here */
  startedAt: number
  read: number
  write: number
  fresh: number
  output: number
  /** the effort the request asked for (turn.step's `effort`); absent for a model without one */
  effort?: string | number
  /** the slash commands run since the request before, for naming a miss */
  after?: readonly string[]
}

export type AdviceKind = 'off' | 'cold' | 'uncached' | 'warm' | 'soon' | 'expired' | 'miss'

export type Advice = {
  kind: AdviceKind
  /** one sentence for the band */
  text: string
}

export type Policy = {
  ttl: Ttl
  warnMs: number
  compactAtTokens: number
}

export const isOn = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'

/** What the account is billed as, as far as the mod can tell. */
export type Account = 'subscription' | 'credits' | 'other'

export type TtlChoice = { ttl: Ttl; source: string }

const asTtl = (v: unknown): Ttl | undefined => (v === '5m' || v === '1h' ? v : undefined)

/**
 * Which lifetime Claude Code asks for on the main conversation, in the order
 * its documentation gives (https://code.claude.com/docs/en/prompt-caching,
 * "Choose the TTL yourself"), after the mod's own `ttl` option:
 *
 *   FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl
 *   setting, ENABLE_PROMPT_CACHING_1H, then the default of the account: one
 *   hour on a Claude subscription within its plan usage, five minutes on usage
 *   credits, an API key or a cloud provider.
 */
export function decideTtl(option: unknown, env: CacheEnv, setting?: unknown, account?: Account): TtlChoice {
  const pinned = asTtl(option)
  if (pinned) return { ttl: pinned, source: 'the ttl option' }
  if (isOn(env.force5m)) return { ttl: '5m', source: 'FORCE_PROMPT_CACHING_5M' }
  const fromVar = asTtl(env.ttlVar)
  if (fromVar) return { ttl: fromVar, source: 'CLAUDE_CODE_PROMPT_CACHE_TTL' }
  const fromSetting = asTtl(setting)
  if (fromSetting) return { ttl: fromSetting, source: 'the promptCacheTtl setting' }
  if (isOn(env.enable1h)) return { ttl: '1h', source: 'ENABLE_PROMPT_CACHING_1H' }
  if (account === 'subscription') return { ttl: '1h', source: 'Claude subscription default' }
  if (account === 'credits') return { ttl: '5m', source: 'usage credits default' }
  return { ttl: '5m', source: 'default' }
}

export const resolveTtl = (option: unknown, env: CacheEnv, setting?: unknown, account?: Account): Ttl =>
  decideTtl(option, env, setting, account).ttl

/**
 * The account, from the rate-limit windows the last response reported: a
 * five-hour or seven-day window means a Claude subscription, and one that is
 * full means the next requests draw on usage credits. No window (an API key,
 * a cloud provider, or no response yet) says nothing.
 */
export function accountOf(windows: readonly { kind: string; percentUsed: number }[]): Account {
  const plan = windows.filter(w => w.kind === 'five_hour' || w.kind === 'seven_day')
  if (plan.length === 0) return 'other'
  return plan.some(w => w.percentUsed >= 100) ? 'credits' : 'subscription'
}

export function ttlMs(ttl: Ttl): number {
  return ttl === '1h' ? 3_600_000 : 300_000
}

/** Caching switched off for this model by the environment. */
export function isCachingDisabled(model: string, env: CacheEnv): boolean {
  if (isOn(env.disableAll)) return true
  const name = model.toLowerCase()
  if (name.includes('haiku')) return isOn(env.disableHaiku)
  if (name.includes('sonnet')) return isOn(env.disableSonnet)
  if (name.includes('opus')) return isOn(env.disableOpus)
  return false
}

export const promptTokens = (s: Sample) => s.read + s.write + s.fresh

/** Share of the prompt the cache served, 0 to 1; 0 for an empty prompt. */
export function hitRatio(s: Sample): number {
  const total = promptTokens(s)
  return total === 0 ? 0 : s.read / total
}

/** When the cache entry the sample touched lapses, ms since the epoch. */
export const expiresAt = (s: Sample, ttl: Ttl) => s.startedAt + ttlMs(ttl)

/** Zero for a request that read and wrote nothing: it created or refreshed no entry, so there is nothing to count down. */
export function remainingMs(s: Sample, ttl: Ttl, now: number): number {
  if (s.read + s.write === 0) return 0
  return Math.max(0, expiresAt(s, ttl) - now)
}

/**
 * Why a request that should have read the cache wrote it instead; undefined
 * when it did not miss. A prompt that shrank is a /compact or /clear, not a
 * miss, and the first request of a session has nothing to read.
 */
export function missReason(prev: Sample | undefined, cur: Sample, ttl: Ttl): string | undefined {
  if (!prev) return undefined
  const before = promptTokens(prev)
  if (before === 0 || promptTokens(cur) < before * 0.7) return undefined
  if (cur.read >= before * 0.5 || cur.write === 0) return undefined
  if (cur.model !== prev.model) return `model changed (${prev.model} to ${cur.model})`
  if (cur.effort !== prev.effort) return `effort changed (${prev.effort ?? 'none'} to ${cur.effort ?? 'none'})`
  if (cur.startedAt - prev.startedAt > ttlMs(ttl)) return `the ${ttl} cache had lapsed`
  const after = cur.after?.length ? ` after ${cur.after.map(c => `/${c}`).join(', ')}` : ''
  return `the prompt prefix changed${after} (tools, system prompt or CLAUDE.md)`
}

// the commands kept on a sample: the latest few, each once
const MAX_AFTER = 5

/** `seen` with `command` added last (moved there if already in), at most the latest five. */
export function noteCommand(seen: readonly string[], command: string): string[] {
  return [...seen.filter(c => c !== command), command].slice(-MAX_AFTER)
}

export function advise(last: Sample | undefined, prev: Sample | undefined, policy: Policy, now: number, disabled: boolean): Advice {
  if (disabled) return { kind: 'off', text: 'prompt caching is off for this model (DISABLE_PROMPT_CACHING*)' }
  if (!last) return { kind: 'cold', text: 'no request yet: the first one writes the cache' }
  if (last.read + last.write === 0) {
    return { kind: 'uncached', text: 'this request was not cached (prompt under the model minimum, or caching off)' }
  }
  const miss = missReason(prev, last, policy.ttl)
  const left = remainingMs(last, policy.ttl, now)
  const size = promptTokens(last)
  if (left <= 0) {
    const big = size >= policy.compactAtTokens
    return {
      kind: 'expired',
      text: big
        ? `expired: the next message rewrites ${fmtTokens(size)} tokens. /compact first, or /clear if the task is done`
        : `expired: only ${fmtTokens(size)} tokens to rebuild, just keep going`,
    }
  }
  if (left <= policy.warnMs) {
    return { kind: 'soon', text: 'expires soon: any message refreshes it for free' }
  }
  if (miss) return { kind: 'miss', text: `cache missed: ${miss}` }
  return { kind: 'warm', text: 'warm: keep going' }
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** m:ss, or h:mm:ss from an hour up. */
export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** A share as a percentage with one decimal, rounded down: anything short of all reads stays under 100%. */
export function fmtPct(ratio: number): string {
  return `${(Math.floor(ratio * 1000) / 10).toFixed(1)}%`
}

export function fit(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
}

export function positive(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
}

/** Seconds left at which a toast counts down after the one at the warning threshold. */
export const COUNTDOWN_MARKS = [10, 3, 2, 1]

/**
 * The toast mark to fire now, or undefined. `level` is the mark last fired for
 * this cache entry (Infinity before any); a late tick skips straight to the
 * newest mark crossed, so a stalled clock never replays old ones.
 */
export function nextToastMark(secsLeft: number, warnSecs: number, level: number): number | undefined {
  const marks = [warnSecs, ...COUNTDOWN_MARKS].filter(m => m <= warnSecs)
  const due = marks.filter(m => secsLeft <= m && m < level)
  return due.length ? Math.min(...due) : undefined
}

/** Where the clock stands with one cache entry, for its one native notification. */
export type Watch = {
  /** the entry: its request's startedAt */
  entry: number
  state: 'armed' | 'sent' | 'late' | 'small'
}

/** One clock tick, as notifyStep reads it. */
export type Moment = {
  entry: number
  /** ms to expiry, 0 once it lapsed */
  left: number
  /** the prompt's tokens */
  size: number
  /** a main-loop turn runs: a "send a message" now could not be acted on */
  busy: boolean
}

/**
 * The one native notification of a cache entry. It is due on the first idle
 * tick at or under `thresholdMs` with time left, if the clock saw the entry
 * above the threshold first. An entry first seen at or under it (a resume, a
 * reload, a threshold at or above the lifetime) or under `minTokens` gets none.
 */
export function notifyStep(w: Watch | undefined, m: Moment, p: { thresholdMs: number; minTokens: number }): { watch: Watch; due: boolean } {
  if (w?.entry !== m.entry) {
    const state = m.size < p.minTokens ? 'small' : m.left > p.thresholdMs ? 'armed' : 'late'
    return { watch: { entry: m.entry, state }, due: false }
  }
  if (w.state !== 'armed' || m.left > p.thresholdMs || m.left <= 0 || m.busy) return { watch: w, due: false }
  return { watch: { entry: m.entry, state: 'sent' }, due: true }
}

/**
 * The watch for a request this process saw (turn.step): armed at once, so a
 * reply that streams past the threshold still gets its notification on the
 * first idle tick. A small prompt gets none, and so does a threshold at or
 * above the lifetime, which would fire after every reply.
 */
export function watchFresh(entry: number, size: number, p: { thresholdMs: number; minTokens: number; lifetimeMs: number }): Watch {
  const state = size < p.minTokens ? 'small' : p.thresholdMs >= p.lifetimeMs ? 'late' : 'armed'
  return { entry, state }
}

/** The notification's words: the project first, as several sessions can run at once. */
export function noticeText(place: string, leftMs: number, tokens: number): string {
  return `${place}: prompt cache expires in ${fmtClock(leftMs)}. Send a message to keep ${fmtTokens(tokens)} tokens warm.`
}

/**
 * Whether the channel left the words out, so a macOS banner carries them: a
 * bell (terminal_bell), or no channel at all. A channel that shows text, a
 * remote client, or notifications the person turned off get none.
 */
export function wantsBanner(sent: { isSent: boolean; channel?: string; reason?: string }): boolean {
  return sent.isSent ? sent.channel === 'terminal_bell' : sent.reason === 'no-channel'
}

export type LifeColor = 'green' | 'yellow' | 'red'

/** Countdown colour: green while there is plenty, yellow below 40% of the lifetime, red from the warning threshold down. */
export function lifeColor(leftMs: number, ttl: Ttl, warnMs: number): LifeColor {
  if (leftMs <= warnMs) return 'red'
  return leftMs / ttlMs(ttl) <= 0.4 ? 'yellow' : 'green'
}

// requests are timed from their start, so a little slack keeps a hit that
// landed just inside the lifetime from reading as proof of the longer one
const SLACK_MS = 10_000

/**
 * What the traffic says about the cache lifetime, given the request before and
 * `known`, what earlier requests already showed.
 *
 *   - a hit (the cache served at least half of the previous prompt) more than
 *     5 minutes after the previous request began proves the 1-hour lifetime,
 *     and nothing later undoes it: a miss afterwards is more likely a changed
 *     prefix than a lapse
 *   - a miss with the same model and a prompt that did not shrink, 5 minutes to
 *     an hour after the previous request, says the entry lapsed: 5 minutes
 *     (weaker: a changed prefix looks the same, so a later hit overrules it);
 *     not across an effort change, which can rewrite the messages whatever
 *     the lifetime
 *
 * Needed because the API names the TTL of a write (`cache_creation.ephemeral_*`)
 * but Claude Code's mod API passes on only the four token counts.
 */
export function observeTtl(prev: Sample | undefined, cur: Sample, known: Ttl | undefined): Ttl | undefined {
  if (!prev || prev.read + prev.write === 0 || cur.model !== prev.model) return known
  const gap = cur.startedAt - prev.startedAt
  const before = promptTokens(prev)
  if (gap <= ttlMs('5m') + SLACK_MS) return known
  if (cur.read >= before * 0.5) return '1h'
  if (known === '1h' || cur.effort !== prev.effort) return known
  const lapsed = cur.write > 0 && promptTokens(cur) >= before * 0.7 && gap < ttlMs('1h') + SLACK_MS
  return lapsed ? '5m' : known
}

/** turnId prefix of the samples read back from a resumed transcript */
export const RESUMED = 'resumed'

type Entry = {
  type?: string
  isSidechain?: boolean
  promptId?: string
  requestId?: string
  timestamp?: string
  effort?: string | number
  message?: {
    model?: string
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
      cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number }
    }
  }
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * The main loop's requests in a transcript (Claude Code's JSONL), oldest first,
 * and the lifetime the last cache write asked for. Every content block of one
 * response is its own line with the same `requestId` and usage; the earliest
 * timestamp is the closest to when the request started. Lines that do not
 * parse (the cut first line of a tail) are skipped.
 */
export function fromTranscript(text: string): { samples: Sample[]; ttl?: Ttl } {
  const samples: Sample[] = []
  const byRequest = new Map<string, Sample>()
  let ttl: Ttl | undefined
  let turnId = RESUMED
  for (const line of text.split('\n')) {
    let d: Entry
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (!d || d.isSidechain) continue
    if (d.type === 'user' && d.promptId) turnId = `${RESUMED}:${d.promptId}`
    const usage = d.message?.usage
    const at = Date.parse(d.timestamp ?? '')
    if (d.type !== 'assistant' || !usage || !d.requestId || !Number.isFinite(at)) continue
    if (d.message?.model === '<synthetic>') continue
    const seen = byRequest.get(d.requestId)
    if (seen) {
      seen.startedAt = Math.min(seen.startedAt, at)
      continue
    }
    const s: Sample = {
      turnId,
      index: samples.filter(x => x.turnId === turnId).length,
      model: d.message?.model ?? '',
      startedAt: at,
      read: count(usage.cache_read_input_tokens),
      write: count(usage.cache_creation_input_tokens),
      fresh: count(usage.input_tokens),
      output: count(usage.output_tokens),
      ...(d.effort !== undefined && { effort: d.effort }),
    }
    byRequest.set(d.requestId, s)
    samples.push(s)
    const split = usage.cache_creation
    if (count(split?.ephemeral_1h_input_tokens) > 0) ttl = '1h'
    else if (count(split?.ephemeral_5m_input_tokens) > 0) ttl = '5m'
  }
  return { samples, ...(ttl && { ttl }) }
}

/**
 * Idle compaction (Claude Code 2.1.290+): a terminal conversation left idle is
 * compacted shortly before its one-hour cache lapses, so the next message reads
 * a summary instead of rewriting the whole prefix. Claude Code fires it at
 * `fraction` of the cache lifetime (0.9 of an hour: about 54 minutes) when all
 * of these hold, read from the 2.1.299 build:
 *
 *   - the rollout flag is on for the account (a server-side flag Claude Code
 *     caches in ~/.claude.json; `mode: "off"` there means it never runs, and
 *     `idleCompaction: true` does not turn it on)
 *   - auto-compact is on (no DISABLE_COMPACT / DISABLE_AUTO_COMPACT,
 *     autoCompactEnabled not false) and the idleCompaction setting is not false
 *   - the main conversation's cache lives one hour and is still warm
 *   - the prompt is at least minTokens: CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS,
 *     never below 100K, 200K when unset
 */
export const IDLE_MIN_FLOOR = 100_000
export const IDLE_MIN_DEFAULT = 200_000
export const IDLE_FRACTION = 0.9

export type IdleInputs = {
  /** CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS */
  minTokensVar?: string
  /** the idleCompaction setting */
  setting?: unknown
  /** the autoCompactEnabled setting */
  autoCompact?: unknown
  /** DISABLE_AUTO_COMPACT */
  disableAuto?: string
  /** DISABLE_COMPACT */
  disableAll?: string
  /** the cached rollout flag, `{ mode, minTokens?, fireAtFraction? }`; undefined when not found */
  flag?: unknown
}

export type IdleCompact = {
  /** whether Claude Code will compact this session while idle */
  on: boolean
  /** false when the rollout flag could not be read (then `on` is false) */
  known: boolean
  minTokens: number
  fraction: number
  /** one phrase: why it is off, or where the threshold came from */
  why: string
}

const finite = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

export function idlePolicy(i: IdleInputs): IdleCompact {
  const flag = i.flag && typeof i.flag === 'object' ? (i.flag as Record<string, unknown>) : undefined
  const fromVar = finite(i.minTokensVar)
  const raw = fromVar ?? finite(flag?.minTokens)
  const minTokens = raw === undefined ? IDLE_MIN_DEFAULT : Math.max(IDLE_MIN_FLOOR, raw)
  const f = finite(flag?.fireAtFraction)
  const fraction = f === undefined ? IDLE_FRACTION : Math.min(0.95, Math.max(0.5, f))
  const base = { minTokens, fraction, known: flag !== undefined }
  if (isOn(i.disableAll) || isOn(i.disableAuto)) return { ...base, on: false, why: 'auto-compact is off (DISABLE_*COMPACT)' }
  if (i.autoCompact === false) return { ...base, on: false, why: 'auto-compact is off (autoCompactEnabled)' }
  if (i.setting === false) return { ...base, on: false, why: 'turned off (idleCompaction: false)' }
  // without the cached flag there is no telling: a countdown to something that may never happen is worse than none
  if (!flag) return { ...base, on: false, why: 'rollout flag not found in ~/.claude.json' }
  const mode = flag.mode
  if (mode !== 'compact' && mode !== 'compact_on_return') {
    return { ...base, on: false, why: `not rolled out to this account (mode ${String(mode ?? 'off')})` }
  }
  const source = fromVar !== undefined ? 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS' : 'default'
  return { ...base, on: true, why: `from ${fmtTokens(minTokens)} tokens (${source})` }
}

/**
 * When Claude Code will compact this conversation if nobody types, ms since
 * the epoch; undefined when it will not (off, a 5-minute cache, a prompt under
 * the threshold, or a cache already lapsed).
 */
export function idleCompactAt(last: Sample | undefined, ttl: Ttl, idle: IdleCompact, now: number): number | undefined {
  if (!last || !idle.on || ttl !== '1h') return undefined
  if (promptTokens(last) < idle.minTokens || remainingMs(last, ttl, now) <= 0) return undefined
  return last.startedAt + ttlMs(ttl) * idle.fraction
}
