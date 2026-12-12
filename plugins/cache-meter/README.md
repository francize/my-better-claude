# cache-meter

English | [中文](README.zh-CN.md)

A prompt-cache meter for Claude Code. Every main-loop request reports how many prompt tokens the cache served, wrote and sent uncached; this mod shows them above the prompt, counts down to the moment the cache lapses, and says what to do about it.

## What you see

- **Band above the prompt**, one line:
  ```
  ● cache · 98.3% reused (55.1k read + 812 wrote + 87 new) · expires in 59:52 (1h TTL) · warm: keep going
  ```
  The hit rate is the last request's, to one decimal and rounded down, so anything written or sent uncached keeps it under 100%; the brackets add up to the prompt. `new` is what the cache did not cover: a sound cache leaves only a few tokens past its last breakpoint, so `new` shows only from 10 tokens on, when something sits outside the cache. The icon and countdown turn green → yellow near expiry → red once expired or missed
- **Named misses**: when the cache missed, the band says why — lifetime lapsed, model or effort changed, or the prompt prefix changed (naming any slash command run just before)
- **Advice**: on an expired cache with a large prompt, suggests `/compact` or `/clear` before you pay to write the whole prefix again
- **Idle compaction** (Claude Code 2.1.290+): counts down to the moment Claude Code compacts a large idle conversation by itself, and says when it did
- **Keep-alive**: while Claude waits on its own work, the cache is re-read shortly before it lapses, so a subagent or workflow that runs past the cache lifetime no longer costs a rewrite of the whole conversation when it reports back (see below)
- **Toasts** as the cache lapses (prompts of 20k tokens or more)
- **One native notification** per cache entry, when the countdown reaches `notifySeconds` and Claude is waiting for you at the prompt (prompts of 20k tokens or more). It goes through your own notification setting (`preferredNotifChannel` in `/config`, then any `Notification` hook matching `plugin_notification`):
  - iTerm2, kitty and Ghostty show its words
  - a terminal bell (`terminal_bell`) carries no words, so on macOS cache-meter also shows them as a banner with `osascript`. The banner comes from Script Editor: allow it in System Settings › Notifications, or macOS drops it silently
  - in Orca, the bell marks the tab; with Orca's terminal-bell notifications turned on, Orca also raises its own notification while it is in the background

## Keep-alive

The cache lives 5 minutes, or an hour at most, from the last request that read it. A main agent that waits longer than that on a background subagent or a workflow writes its whole conversation again when the report arrives: 2x the input price on a 1-hour cache. cache-meter keeps it warm while the next request is sure to come:

- **When**: a turn ended with a subagent, remote agent or workflow still running (`background_tasks` of Claude Code's Stop hook), or a main-loop tool call still runs (a foreground subagent, a long command) in a turn after the conversation's first, while it waits on nobody. A background shell or monitor can run for good (a dev server, a log tail), so it keeps nothing warm; neither does a question or permission prompt waiting on you, nor a prompt under 20k tokens
- **How**: `$.model.complete({ from: {}, maxTokens: 1 })`, the main thread as its last turn left it, with one short message after it and one token out. Reading the conversation from the cache renews its lifetime. Measured on 2.1.346:
  - between turns it read all 301.5k tokens the last request had cached, 1 token out, about 3 s
  - during a turn it reads the conversation as the turn before left it, so the next request writes only what this turn added. On a 5-minute cache, a request that started 336 s after the one before read 29.5k of its 29.5k and wrote 2k, after a ping at 270 s
  - before any turn has ended there is nothing to re-read: a ping in a first turn read the system prompt alone, so none is sent then
- **Timing**: 30 s before a 5-minute cache lapses, 10 minutes before a 1-hour one, each counted from the start of the request before it (the real one, then each ping). The countdown follows the pings, and the expiry toasts and notification wait while one is due
- **Stops**: at the next request of the conversation (a ping it overtakes is not counted), after `keepaliveMaxPings` pings for one request (6), on a refusal or rate limit (a 401, 402 or 429), after a ping that read less than 90% of what the last request had cached (it read some other prompt, or the entry was gone), on a compaction and on `/clear`. A network error, timeout or overload is tried again. Where Claude Code refuses the call (a build without `from`), the keep-alive stays off for the session
- **The band**: `keep-alive in 49:12` while one is due, `kept warm ×2 · next ping in 49:12` after
- **The cost**: each ping is a cache read of the prompt, at most a tenth of the input price (0.05x on Opus 5.5), against a write of 1.25x (5-minute) or 2x (1-hour). So up to 12 pings cost less than the one rewrite they save; the default 6 keep a 5-minute cache for about half an hour and a 1-hour one for about 6 hours
- **Not verified**:
  - renewal of a 1-hour cache was not watched for an hour; it is the same read, which Anthropic documents as renewing either TTL
  - `subagent` and `workflow` are the task types Claude Code's hook documentation names; a live session showed `monitor`. The band shows `keep-alive in …` right after a turn that leaves one running; if it does not, the debug log names the types it saw
  - whether a ping puts off Claude Code's own idle compaction of a conversation of 200k tokens or more (about 54 minutes into an idle hour). The first ping goes before it; if Claude Code compacts anyway, cache-meter says so and how to keep the whole conversation (`"idleCompaction": false` in settings)

The rules follow magpie's Devin keep-alive ([magpie-community/plugins#592](https://github.com/magpie-community/plugins)): timed from the send, never a lapsed entry, a cap, and a stop on misses.

Local slash commands like `/effort` or `/context` never reset the meter; `/clear` starts a new one. A resumed conversation (`claude --resume`, `/resume`) is read back from its transcript, so the band shows right away and the countdown goes on from the last request, with the TTL that request was written with.

## Options

Set in `/config`.

| Option            | Default  | Meaning                                                                       |
| ----------------- | -------- | ----------------------------------------------------------------------------- |
| `ttl`             | `auto`   | Cache lifetime: `auto` follows Claude Code's rules and request timing; `5m` / `1h` pins it |
| `warnSeconds`     | `60`     | Seconds left at which the band turns yellow and a toast fires                 |
| `compactAtTokens` | `100000` | Prompt size from which an expired cache suggests `/compact`                   |
| `band`            | `true`   | Show the band above the prompt                                                |
| `status`          | `false`  | Also pin hit rate and countdown under the prompt                              |
| `toast`           | `true`   | Toasts near expiry                                                            |
| `notify`          | `true`   | One native notification near expiry                                           |
| `notifySeconds`   | `300`    | Seconds left at which the native notification fires; none when it reaches the whole lifetime (a 5-minute cache by default) |
| `idleCompact`     | `true`   | Idle-compaction countdown and notice                                          |
| `keepalive`       | `true`   | Keep the cache warm while Claude waits on a subagent, a workflow or a long tool call |
| `keepaliveMaxPings` | `6`    | The most keep-alive pings for one request (1 to 50)                          |

## Requirements

Claude Code 2.1.295+ (checked against 2.1.332). The keep-alive was checked on 2.1.346; where `$.model.complete({ from })` is refused it stays off.

## Install

```
/plugin install cache-meter@my-better-claude
```
