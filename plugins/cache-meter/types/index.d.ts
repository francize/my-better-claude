// The contract must be self-contained: these mirror Sample, KeepAlive and Ttl in ../hooks/cache.ts.
export type KeptSample = {
  turnId: string
  index: number
  model: string
  startedAt: number
  read: number
  write: number
  fresh: number
  output: number
  effort?: string | number
  after?: readonly string[]
  /** when a keep-alive ping last got an answer for this request's entry; absent in a snapshot from before 0.0.4 */
  pingedAt?: number
}

export type KeptPings = {
  of: number
  at: number
  n: number
  retryAt?: number
  stopped?: string
}

/** What the meter knows about the conversation, kept in $.state so a reload of the module (an option changed in /config, /reload-plugins, a respawned hooks worker) picks up where it was. */
export type Snapshot = {
  samples: KeptSample[]
  observed: '5m' | '1h' | null
  compacted: { at: number; trigger: string; before?: number; after?: number } | null
  /** slash commands run since the last request */
  pending: string[]
  /** the keep-alive's pings for the last request; absent in a snapshot from before 0.0.3 */
  kept?: KeptPings | null
  /** the background subagents and workflows the last main turn left running */
  waiting?: number
}

declare module 'claude-code' {
  interface PluginState {
    'cache-meter': { snapshot: Snapshot | null }
  }
}
