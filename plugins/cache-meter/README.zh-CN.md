# cache-meter

[English](README.md) | 中文

Claude Code 的 prompt cache 仪表。每次主循环请求都会报告缓存命中、写入和未缓存的 token 数；这个 mod 把它们显示在输入框上方，倒计时到缓存过期，并告诉你接下来该怎么做。

## 显示内容

- **输入框上方的状态条**，一行：
  ```
  ● cache · 98.3% reused (55.1k read + 812 wrote + 87 new) · expires in 59:52 (1h TTL) · warm: keep going
  ```
  命中率是上一次请求的，保留一位小数并向下取整，只要有写入或未缓存的部分就不会显示 100%；括号里三项相加就是整个 prompt。`new` 是缓存没覆盖到的部分：缓存正常时，最后一个断点之后只剩几个 token，所以 `new` 只在达到 10 个 token 时才显示，此时说明有内容落在了缓存之外。图标和倒计时绿色 → 临近过期变黄 → 已过期或未命中变红
- **说明未命中原因**：缓存未命中时，状态条会写明原因：缓存已过期、换了模型或 effort，或者 prompt 前缀变了（会点名之前刚执行的斜杠命令）
- **建议**：缓存已过期且上下文较大时，建议先 `/compact` 或 `/clear`，免得重新写入整个前缀
- **空闲压缩**（Claude Code 2.1.290+）：倒计时到 Claude Code 自动压缩空闲大会话的时刻，并在压缩后提示
- **缓存保活**：Claude 在等自己的活时，在缓存过期前重新读一次，subagent 或 workflow 跑得比缓存有效期还久，回来时也不用重写整个会话（见下文）
- **Toast 提醒**：缓存即将过期时弹出（仅对 2 万 token 以上的 prompt）
- **系统通知**：每个缓存条目最多一条，在倒计时到 `notifySeconds`、且 Claude 停在输入框等你时发出（仅对 2 万 token 以上的 prompt）。它走你自己的通知设置（`/config` 里的 `preferredNotifChannel`，以及匹配 `plugin_notification` 的 `Notification` hook）：
  - iTerm2、kitty、Ghostty 会显示通知文字
  - 终端响铃（`terminal_bell`）不带文字，所以在 macOS 上 cache-meter 会再用 `osascript` 弹一条带文字的横幅。横幅来自“脚本编辑器”，需要在 系统设置 › 通知 里允许它，否则 macOS 会直接丢弃
  - 在 Orca 里，响铃会给标签页打上铃铛标记；如果开启了 Orca 的终端响铃通知，Orca 在后台时还会弹出它自己的通知

## 缓存保活

缓存从最后一次读到它的请求算起，只活 5 分钟，最长 1 小时。主 agent 等后台 subagent 或 workflow 超过这个时间，报告回来时就要把整个会话重新写一遍：1 小时缓存按 2 倍输入价计费。在下一次请求一定会来的时候，cache-meter 让缓存保持有效：

- **什么时候**：一轮结束时还有 subagent、remote agent 或 workflow 在跑（Claude Code Stop hook 的 `background_tasks`）；或者在会话第一轮之后的某一轮里，主循环的工具调用还没返回（前台 subagent、长时间命令），而且不是在等人。后台 shell 和 monitor 可能一直跑下去（dev server、日志 tail），不保活；在等你回答的提问或权限确认不保活；2 万 token 以下的 prompt 也不保活
- **怎么做**：`$.model.complete({ from: {}, maxTokens: 1 })`，即主线程在上一轮结束时的样子，后面加一条短消息，只输出 1 个 token。从缓存读到会话就会刷新缓存有效期。在 2.1.346 上实测：
  - 轮次之间：读到上一次请求缓存的全部 30.15 万 token，输出 1 个 token，约 3 秒
  - 一轮进行中：读到的是上一轮结束时的会话，所以下一次请求只需写入本轮新增的部分。5 分钟缓存下，270 秒时发了一次 ping，336 秒后才开始的下一次请求仍从缓存读到了全部 2.95 万 token，只写入本轮新增的 2 千
  - 还没有任何一轮结束时没有可重读的内容：第一轮中途的 ping 只读到 system prompt，所以这时不发
- **时机**：5 分钟缓存在过期前 30 秒，1 小时缓存在过期前 10 分钟；都从前一个请求的开始时刻算（先是真实请求，之后是每次 ping）。倒计时跟着 ping 走，ping 还没发时，过期 toast 和系统通知先不发
- **停止**：会话的下一个请求到来（被它赶上的 ping 不计数）；同一请求已发 `keepaliveMaxPings` 次（6）；被拒绝或限流（401、402、429）；某次 ping 读到的不足上一次请求所缓存内容的 90%（读到的是别的 prompt，或缓存已经没了）；压缩；`/clear`。网络错误、超时、过载会重试。如果 Claude Code 拒绝这个调用（没有 `from` 的版本），本会话内不再保活
- **状态条**：等待时显示 `keep-alive in 49:12`，ping 过之后显示 `kept warm ×2 · next ping in 49:12`
- **成本**：每次 ping 是一次 prompt 的缓存读取，最多是输入价的十分之一（Opus 5.5 上是 0.05 倍）；重写是 1.25 倍（5 分钟）或 2 倍（1 小时）。所以 12 次以内的 ping 比它省下的那一次重写便宜；默认 6 次能让 5 分钟缓存撑大约半小时，1 小时缓存撑大约 6 小时
- **未验证**：
  - 1 小时缓存的续期没有实际等满一小时观察；用的是同一种读取，Anthropic 文档说明读取会刷新两种 TTL
  - `subagent` 和 `workflow` 是 Claude Code hook 文档里写的任务类型，实际会话里只见到过 `monitor`。一轮结束后若还有它们在跑，状态条会立即显示 `keep-alive in …`；如果没有显示，debug 日志会列出看到的类型
  - 对 20 万 token 以上的会话，ping 能不能推迟 Claude Code 自己的空闲压缩（空闲约 54 分钟时触发）。第一次 ping 在它之前发出；如果 Claude Code 还是压缩了，cache-meter 会说明，并告诉你怎样保留完整会话（在 settings 里设 `"idleCompaction": false`）

规则参照 magpie 的 Devin 保活（[magpie-community/plugins#592](https://github.com/magpie-community/plugins)）：从发出时刻计时、不 ping 已过期的缓存、有次数上限、未命中就停。

`/effort`、`/context` 这类本地斜杠命令不会重置仪表；`/clear` 会开启新的一轮计量。恢复的会话（`claude --resume`、`/resume`）会从 transcript 读回最后一次请求：状态条立即显示，倒计时从那次请求接着算，TTL 也取自那次写入。

## 选项

在 `/config` 中设置。

| 选项              | 默认值   | 含义                                                                  |
| ----------------- | -------- | --------------------------------------------------------------------- |
| `ttl`             | `auto`   | 缓存有效期：`auto` 按 Claude Code 的规则和请求间隔推断；`5m` / `1h` 固定 |
| `warnSeconds`     | `60`     | 剩余多少秒时状态条变黄并弹出提醒                                      |
| `compactAtTokens` | `100000` | prompt 达到这个大小后，缓存过期时建议 `/compact`                      |
| `band`            | `true`   | 在输入框上方显示状态条                                                |
| `status`          | `false`  | 同时在输入框下方显示命中率和倒计时                                    |
| `toast`           | `true`   | 临近过期时弹出提醒                                                    |
| `notify`          | `true`   | 临近过期时发一条系统通知                                              |
| `notifySeconds`   | `300`    | 剩余多少秒时发系统通知；达到整个有效期时不发（默认值下 5 分钟缓存不发） |
| `idleCompact`     | `true`   | 显示空闲压缩倒计时和提示                                              |
| `keepalive`       | `true`   | Claude 等 subagent、workflow 或长工具调用时保持缓存有效               |
| `keepaliveMaxPings` | `6`    | 同一请求最多 ping 几次（1 到 50）                                     |

## 环境要求

Claude Code 2.1.295+（已在 2.1.332 上验证）。缓存保活在 2.1.346 上验证；`$.model.complete({ from })` 被拒绝时自动关闭。

## 安装

```
/plugin install cache-meter@my-better-claude
```
