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

- **When**: a turn ended with a subagent, remote agent or workflow still running (`background_tasks` of Claude Code's Stop hook), or a main-loop tool call still runs (a foreground subagent, a long command) while it waits on nobody, once a request came before the one that made the call (not the conversation's very first request, nor the first after a compaction). A background shell or monitor can run for good (a dev server, a log tail), so it keeps nothing warm; neither does a question or permission prompt waiting on you, nor a prompt under 20k tokens
- **How**: `$.model.complete({ from: {}, maxTokens: 1 })`, the main thread's transcript up to any tool call still out, with one short message after it and one token out. Reading the conversation from the cache renews its lifetime. Measured on 2.1.346 and 2.1.351:
  - between turns it read all 301.5k tokens the last request had cached, 1 token out, about 3 s
  - during a tool call it reads everything up to that call, this turn's requests included. On a 5-minute cache, after 13 requests in a turn and one ping, the request that started 335 s after the one before read 33,668 tokens and wrote 164
  - on a turn's first request only the turn's opening message is left out. On a conversation's first request nothing comes before the call: a ping read the system prompt alone, so none is sent then
- **Timing**: 60 s before a 5-minute cache lapses (pings took 2 to 20 s), 10 minutes before a 1-hour one, each counted from the start of the request before it (the real one, then each ping). The wait for a ping's answer ends when the entry lapses, so a call still held back then is given up: sent late it would find no entry and pay for the whole prompt again. The countdown follows the pings, and the expiry toasts and notification wait while one is due
- **Stops**: at the next request of the conversation (a ping it overtakes is not counted), after the most pings one request gets (see the cost below), on a refusal or rate limit (a 401, 402 or 429), after a ping that read less than 90% of what the last request had cached (it read some other prompt, or the entry was gone), on a compaction and on `/clear`. A network error, timeout or overload is tried again. Where Claude Code refuses the call (a build without `from`), the keep-alive stays off for the session
- **The band**: `keep-alive in 49:12` while one is due, `kept warm ×2 · next ping in 49:12` after. The first request after the pings says what they came to: `after 2 keep-alive pings the next request read 301k and wrote 2.1k tokens`
- **The cost, and how many pings**: one request gets as many pings as cost half of the rewrite they save, so the pings never cost more than half a rewrite however long the wait turns out to be. What a ping costs against a rewrite depends on who is billed:

  | Account | Cache | Model | Pings | Holds for about |
  | --- | --- | --- | --- | --- |
  | Subscription, plan usage | 1-hour | Opus 5.5, Fable 5.2 (measured, below) | 20 | 17½ hours |
  | Subscription, plan usage | 1-hour | any other (not measured: the usual tenth) | 10 | 9 hours |
  | API key, usage credits | 5-minute | read at a tenth of the input price | 6 | half an hour |
  | API key, usage credits | 5-minute | Opus 5.5, Sonnet 5.5 (0.05x) | 12 | 53 minutes |
  | API key, usage credits | 5-minute | Fable 5.2 (0.025x) | 25 | 1¾ hours |
  | API key | 1-hour | a tenth, 0.05x, 0.025x | 10, 20, 40 | 9, 17½, 34 hours |

  On an API key a ping is a cache read at the price list's rate and a rewrite costs 1.25x the input price (5-minute) or 2x (1-hour).
- **Measured on a subscription** (one account, December 2026, Claude Code 2.1.352): the plan's usage windows do not follow the price list. The five-hour window Claude Code reports, in whole percents, was read after each block of requests while nothing else drew on the account:

  | Model | Tokens read per 1% | Tokens written for an hour per 1% | A read against a write | The price list says |
  | --- | --- | --- | --- | --- |
  | Opus 5.5 | 13.4M (over six whole percents) | 264k (over two) | 1/51 (1/45 to 1/58) | 1/40 |
  | Fable 5.2 | 3.5M (over four) | 66k (over three) | 1/53 (1/44 to 1/65) | 1/80 |

  - a ping weighs about a fiftieth of a rewrite on either model: Fable's lower read price does not show on the plan, so 40 pings there would cost about three quarters of a rewrite, and 20 stay under half on both
  - a Fable token weighs about four Opus tokens, read or written (the price list: the same for a read, twice for a write)
  - on Opus 5.5 with a 250k prompt a ping is about 0.02% of the five-hour window and a rewrite about 1%; on Fable 5.2 with 150k, about 0.04% and 2.3%. The seven-day window moved 1% for every 7 to 8% of the five-hour one
  - not measured: any other model, a 5-minute write, plain input and output, and whether a request weighs something beside its tokens (one prompt size per model: 215k and 123k)

  `keepaliveMaxPings` names another number (1 to 50; 50 hold a 1-hour cache for about 42 hours), and a number saved in your settings stays as it is: `0` goes back to this table. Up to 0.0.3 the number was 6 for every cache, which held a 1-hour cache for six hours and no longer. The new numbers have run under test and in a replay of the two waits below, not yet in a live session
- **On a subscription** (a 1-hour cache within the plan's usage), in one account's sessions that ran 0.0.3:
  - eight waits of 56 to 310 minutes that a background task's notification ended (workflows, mostly) were each followed by a request that read the whole prompt, 227k to 480k tokens, and wrote about 6k. The pings' own lines were not kept, so this is read from the hits: nothing else re-reads the main thread's prompt during such a wait
  - two longer waits stopped at the sixth ping, 350 minutes in (`keep-alive stopped: sent 6 pings for one request`). After the one that has ended, the next request wrote all 252k tokens again
  - what no ping can help: the computer asleep (nothing runs, the workflow included), a model switch (the cache is per model, as when a model's usage limit is reached), and a turn that ended on an API error and then waited on you
- **Not verified**:
  - no ping on a 1-hour cache or between turns was logged while it ran: both are read from the hits above. `subagent` and `workflow` are the task types Claude Code's hook documentation names; the band shows `keep-alive in …` right after a turn that leaves one running, and if it does not, the debug log names the types it saw
  - whether a ping puts off Claude Code's own idle compaction of a conversation of 200k tokens or more (about 54 minutes into an idle hour). The first ping goes before it; if Claude Code compacts anyway, cache-meter says so and how to keep the whole conversation (`"idleCompaction": false` in settings)

The rules follow magpie's Devin keep-alive ([magpie-community/plugins#592](https://github.com/magpie-community/plugins)): timed from the send, never a lapsed entry, a cap, and a stop on misses.

Local slash commands like `/effort` or `/context` never reset the meter; `/clear` starts a new one. A resumed conversation (`claude --resume`, `/resume`) is read back from its transcript, so the band shows right away and the countdown goes on from the last request, with the TTL that request was written with.

## Options

Set in `/config`.

| Option            | Default  | Meaning                                                                       |
| ----------------- | -------- | ----------------------------------------------------------------------------- |
| `ttl`             | `auto`   | Cache lifetime: `auto` takes the lifetime each response names for its write, else Claude Code's rules and request timing; `5m` / `1h` pins it |
| `warnSeconds`     | `60`     | Seconds left at which the band turns yellow and a toast fires                 |
| `compactAtTokens` | `100000` | Prompt size from which an expired cache suggests `/compact`                   |
| `band`            | `true`   | Show the band above the prompt                                                |
| `status`          | `false`  | Also pin hit rate and countdown under the prompt                              |
| `toast`           | `true`   | Toasts near expiry                                                            |
| `notify`          | `true`   | One native notification near expiry                                           |
| `notifySeconds`   | `300`    | Seconds left at which the native notification fires; none when it reaches the whole lifetime (a 5-minute cache by default) |
| `idleCompact`     | `true`   | Idle-compaction countdown and notice                                          |
| `keepalive`       | `true`   | Keep the cache warm while Claude waits on a subagent, a workflow or a long tool call |
| `keepaliveMaxPings` | `0`    | The most keep-alive pings for one request (1 to 50); `0` sets it: half of what the rewrite costs, by the table above |

## Requirements

Claude Code 2.1.295+ (checked against 2.1.332). The keep-alive was checked on 2.1.346 and 2.1.351; where `$.model.complete({ from })` is refused it stays off.

## Install

```
/plugin install cache-meter@my-better-claude
```
