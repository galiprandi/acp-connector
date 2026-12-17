# Changelog

All notable changes to acp-connector will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.34.1] - 2026-12-17

### Fixed
- **Headless prompts without a `chatId` are no longer silently discarded** — `POST /prompt` and A2A `message/send`/`stream` answered `200 ok` but never executed the prompt nor called the callback when no chat was addressable, contradicting the documented contract and leaking pending promises. They now execute end-to-end without delivery. With multiple platforms configured, HTTP/A2A prompts also routed through every bot: foreign bots answered `chat not in allowlist` into the wrong callback — routing now picks exactly one owning bot, and `onChunk` finally propagates to the A2A stream instead of being dropped
- **`/stop`, `/queue clear` and `/queue rm` settle the callbacks they cancel** — queued items were discarded without invoking their `onComplete`, hanging every pending A2A/HTTP promise. All queue-discard paths now resolve callbacks with the cancellation reason
- **A failed `/sessions new` or `/sessions <id>` no longer bricks the bridge** — the active session was disposed *before* the replacement existed, so any failure (missing session id, agent error) left the bridge with no usable session until restart. The new session is fully established first and only then is the old one disposed
- **Two bots sharing one ACP session can no longer interleave prompts** — the per-bot queue serialized each bot independently, but both drove the same `session/prompt`, risking interleaved updates and permission prompts routed to the wrong chat. A FIFO turn lock in the ACP client now serializes the shared session across bots, and permissions go to the bot that owns the active turn
- **`callbackUrl` SSRF guard is actually a guard** — only `localhost`/`127.*`/`::1` were blocked, so `169.254.169.254` (cloud metadata), RFC1918, CGNAT, `0.0.0.0`, IPv4-mapped and other private targets were happily accepted, redirects were followed and there was no timeout. Delivery now validates IP literals and DNS resolution against private/loopback/link-local/reserved ranges, rejects redirects (`redirect: manual`), enforces a 10s timeout and revalidates immediately before delivery to close the DNS-rebinding window
- **Unauthenticated requests no longer burn the rate-limit budget** — the global rate limiter ran before authentication, so a single unauthenticated client could lock out legitimate operators (401 first, then 429 for everyone). Auth is checked first and `/health` has its own bucket
- **`every 3d`-style intervals no longer drift at month end** — N-day intervals compiled to cron day-of-month patterns (`0 0 */3 * *`), which fire early or on consecutive days across month boundaries. Multi-day intervals are now rejected with a clear error (use cron `expr` for exact control); `every 1d` compiles to `0 0 * * *` as expected

## [0.34.0] - 2026-12-14

### Added
- **`telegram_ui` MCP tool — agents stop writing blind** — agents did not know their output renders as a Telegram rich message, so they produced terminal markdown instead of authoring for the native widget surface (tables, collapsible details, expandable quotes, checklists, embedded buttons, collages, slideshows, maps, math, footnotes). The tool uses pull-knowledge: a trigger-rich description visible from session start drives consultation before composing non-trivial output; responses return copy-pasteable markup plus verified platform gotchas per widget — all validated live against real clients, including what does NOT work today (tg-time unpainted in rich messages, mailto inert, callback buttons unrouted). Registered only when a Telegram platform is configured

### Fixed
- **Streaming survives widget composition** — while the agent types a widget tag (`<details>`, `<tg-collage>`…), frames whose tail holds open tags with incomplete content are rejected by the API with `RICH_MESSAGE_CONTENT_REQUIRED` (verified by live probe) and were killing the draft for the whole turn. Those frames are now dropped as transient — the next frame carries more text and passes — streak-capped at 8 consecutive drops before degrading, so terminally unbalanced markup still falls back instead of freezing the bubble

## [0.33.0] - 2026-12-13

### Breaking
- **`/config` renamed to `/settings`** — Telegram's global-command guidance lists `/settings` as a required surface with UI shortcuts in the bot profile; the platform-native name wins over the documented divergence. `/config` disappears entirely with no alias: typing it returns unknown command. Every surface renamed — command dispatch, `/help`, picker footers, drill-downs, `/start` copy, `setMyCommands` registration. Verified against the real-agent matrix (devin/opencode/dsh/agy, 60/60)

## [0.32.0] - 2026-12-13

### Added
- **Native localized time rendering in `/jobs`** — fire times now render as Telegram date-time entities (`tg://time`), displayed in each user's own locale and timezone instead of a fixed operator-configured zone. Verified live against the Bot API in rich-markdown payloads before shipping; other platforms keep plain text — no `tg://` URIs leak outside Telegram
- **Operator commands are ephemeral in groups** — all eight commands register with `is_ephemeral` (verified accepted and persisted by the live API): the user's own command message is invisible to other group members and bots, so neither side of an operator interaction clutters or exposes the group. No effect in private chats

### Fixed
- **Ephemeral messages can actually be edited now** — Telegram routes ephemeral edits through a separate method family (`editEphemeralMessageText` with `receiver_user_id` + `ephemeral_message_id`); plain `editMessageText` cannot touch them, which silently broke the interactive `/config` and `/jobs` drill-downs in groups. The transport now tracks ephemeral sends (FIFO, cap 200) and routes their edits correctly. Verified empirically that direct ephemerals in private chats are rejected with `BOT_NOT_ADMIN` per spec — real group behavior validation documented as pending in the telegram-bot-api skill

### Changed
- **`/start` redesigned as an actual introduction** — per Telegram's global-command guidance, `/start` is a three-line neutral intro (the connector assumes nothing about what's behind it) and `/help` carries the full command list. Deep-link parameters (`/start ref_x`, `@botname` suffixes) are tolerated and logged, never forwarded to the agent. The `/settings` divergence is documented as a conscious decision — `/config` is the settings surface

## [0.31.2] - 2026-12-13

### Fixed
- **The cut-and-repeat streaming bug: rich drafts no longer die mass-degraded** — Telegram rejects a rich draft whose `blocks` key is present but empty (`400 RICH_MESSAGE_EMPTY`), even when the markdown body has real text; the key must be absent, not empty. Configs with `showThoughts`/`showTools`/`showPlan` off produced exactly that payload on every content flush, so the very first frame of essentially every turn degraded the draft to classic streaming: the native bubble froze mid-turn (the "cut") and classic streaming restarted the full text from scratch in a new message (the "repeat"). One production fleet logged 327 degradations in two days. Whitespace-only markdown is now treated as absent too — also rejected by the API. Payload contract verified empirically against the live Bot API
- **Typing and draft frames no longer starve each other** — the per-chat rate budget (20 calls/5s, 40 calls/30s) is shared between draft updates and `sendChatAction` per the official MTProto docs, and unconditional typing + re-arms pushed active turns to ~85 calls/30s, making ALL feedback inconsistent under flood-waits. Typing now owns the pre-draft gap and silent tool stretches but yields while draft frames flowed in the last 3 seconds — during active streaming the bubble is the feedback, per platform design
- **Rate-limited draft frames are dropped, not retried** — retrying a 429'd frame deepens the flood and steals budget from future frames; the next frame supersedes anyway. Transport errors now classify transient (network/rate_limited — drop the frame, keep the draft alive) vs permanent (api/fatal — degrade), and the heartbeat interval tightened 20s → 15s for margin against the 30s draft expiry

### Added
- **Reaction lifecycle for queued and transcribing states** — a message arriving while the bot is busy gets 👀 (received, waiting its turn), voice notes get ✍ while transcribing, and the reaction clears exactly when processing starts, where draft+typing take over with live feedback. Both emoji are inside Telegram's closed reaction set — verified live that ⏳/✅/❌ and most status-style emoji are rejected with `REACTION_INVALID` despite community frameworks documenting them. Discord keeps ⏳ (free-form reactions)

## [0.31.1] - 2026-12-12

### Fixed
- **Editor-host env markers no longer leak into the agent subprocess** — process supervisors like pm2 freeze the whole launching shell environment into their dump file; when that shell lives inside an editor terminal (Windsurf/VSCode/Devin Desktop), a stale `WINDSURF_EXT_HOST_PID` is resurrected on every boot and editor-aware agent CLIs watchdog a long-dead PID, exiting seconds after start. The agent is always spawned by the bridge, never by an editor, so `WINDSURF_EXT_HOST_PID`, `VSCODE_PID` and `ELECTRON_RUN_AS_NODE` are now stripped from its environment (`AI_AGENT` is deliberately preserved — agent CLIs legitimately use it to detect they are driven programmatically). No-op where they are absent — posix behavior unchanged
- **Windows: agent spawns and restarts actually work** — `detached` process groups are posix-only semantics: on win32 the combination with `shell: true` and piped stdio could mute the agent's stdio entirely, and the negative-pid group signalling in `terminateProc` does not exist, so every restart killed only the cmd wrapper and orphaned the real agent. Spawning now drops `detached` on win32 and tree termination uses `taskkill /T` with a `/F` escalation. Posix spawn/kill paths are byte-identical to before
- **Windows: media uploads default to the real temp dir** — `/tmp/acp-connector-uploads` resolved to a stray `\tmp` at the drive root; win32 now uses `os.tmpdir()`, posix keeps `/tmp` unchanged
- **Windows: `send_file` no longer rejects legitimate files over path casing** — realpath containment now compares case-insensitively on win32, where both spellings are literally the same file. Posix comparison stays byte-exact

## [0.31.0] - 2026-12-11

### Added
- **Interactive drill-down for `/config` and `/jobs`** — operator commands are now pickers with inline buttons: tap a config row to see its values, tap a value to set it, drill into a job for run/toggle/delete actions. No more retyping `/config model 2` by hand on a phone
- **`lastUserMessageAt` in `/health` and `/status`** — the fleet-monitoring question "is anyone actually talking to this bot?" finally has a machine-readable answer. Stamped on every inbound user message (allowed chats — text, media, commands), persisted in `state.json` so it survives restarts, aggregated bridge-wide in `/health`. `/status` renders it as a relative line — reported as of *before the command itself*, so checking never reads a meaningless "just now"
- **Full-turn live harness** (`test/e2e/turn-harness`, opt-in) — permanent pre-release smoke reproducing a production turn with real agent + real transport + real Telegram API: streaming must stream mid-turn, drafts must not error, the final message must land
- **Transient `/stop` states ride the native draft surface** — "Stop requested…" appears in the ephemeral draft where the turn already lives instead of spamming a real message; the resolution (⏹ Stopped.) is always a real message

### Changed
- **Command anatomy rework, mobile-first** — every operator list/confirmation follows one anatomy: icon + title + count, blank, numbered rows never capped nor truncated, blank, one action per footer line. No em-dashes, no leading bullets, current value marked ✓. `/help` compresses to what fits a phone screen
- **The interactive layer sends rich too** — drill-down sends and edits use the rich-message engine with the same degrade-to-plain + warn-log chain as everything else. With this, the legacy Markdown dialect is gone from the entire bridge: there is no code path left that can render raw `##` or `**` to a user
- **Readable command descriptions in the Telegram `/` menu**

### Fixed
- **Cron expressions now mean wall-clock in `config.timezone`** — `0 9 * * 1-5` is 9am for the operator, not 9am in whatever zone the host happens to run. Both the node-cron schedule and the next-fire matcher resolve in that zone, so the schedule label and the actual firing always agree. ⚠️ **Operator migration**: expressions written as UTC workarounds on hosts that since gained correct timezones (or vice versa) need revisiting — the expr is data, the meaning is interpretation, no automatic migration is possible
- **Telegram contract e2e skips when unconfigured** instead of crashing the whole suite — `/tmp` credentials do not survive reboots

## [0.30.0] - 2026-12-09

### Changed
- **Rich-message engine across the whole outbound Telegram surface** — verified empirically against the live Bot API: the modern rich engine parses everything agents emit (headings, `**bold**`, italic, underline, strikethrough, spoiler, blockquotes, code, links, lists) and, pivotally, `editMessageText` accepts `rich_message` too. Streaming sends/edits, overflow chunks, command responses and the reconnect confirmation all ride it now; previously only the final message did, and everything else went through the legacy Markdown dialect which knows neither CommonMark nor headings/quotes — users saw raw `##` and `**` in normal use. The degradation chain simplifies to rich → plain
- **Rich degradation is no longer silent** — when the engine rejects content and the bridge falls back to plain text, a throttled warn log records where and why, so production deployments can finally tell it apart from healthy traffic

### Fixed
- **e2e flake under machine load** — the suites spawn real bridge processes and asserted their HTTP endpoint within 15s; under full-core vitest parallelism on a busy dev machine the boots starved and flaked (pre-existing, confirmed on main). Parallelism is now capped at half the cores, bridge startup budget raised to 60s, global test timeout to 60s

## [0.29.0] - 2026-12-07

### Fixed
- **Voice-note transcription no longer inflates the bridge permanently** — the parakeet model + onnx runtime (~2GB resident) loaded inside the bridge process on the first voice note and, the `audio-transcription` singleton having no unload path, never left: in memory-capped deployments a single voice note pinned the host at its limit and turned routine kernel reclaim into OOM kills and full-stack restarts. Transcription now runs in a **dedicated worker process** speaking newline-delimited JSON over stdio: the bridge RSS stays flat no matter how much voice traffic it serves, crashes in native code kill only the worker, and no orphaned processes survive a bridge restart (stdin close is the orphan detector)

### Added
- `transcription.idleTimeoutMs` (default **10 minutes**) — the worker stays warm after the last transcription so conversation bursts transcribe hot (<1s), then exits and the OS reclaims the entire model footprint. Lower values trade ~5s cold starts for less idle memory. Validated end-to-end: bridge flat at ~50MB across transcriptions while the worker peaks at ~1.5GB and fully disappears after idle

## [0.28.4] - 2026-12-04

### Changed
- `showThoughts` now defaults to **true** (with `showTools` and `showPlan` already on) — ephemeral draft sections make reasoning visible during the turn without ever polluting the final message, so the richer interface is the right default. Setup wizard default updated to match

## [0.28.3] - 2026-12-04

### Fixed
- **Streaming actually streams now** — the root bug behind drafts showing nothing until the end of the turn: `session/prompt` was awaited before the update loop started, but the prompt promise only resolves when the turn ends, so every update (thoughts, tool activity, content) was consumed in one burst after the fact. The prompt now runs concurrently while updates drain from the first millisecond. Verified end-to-end with a real-agent + real-Telegram local harness: mid-turn thought/tool/content flushes fire live for the first time
- Same concurrency fix applied to the loopback bot

### Added
- `test/e2e/telegram-contract/` — opt-in live-API contract smoke (drafts are ephemeral, no chat residue)

## [0.28.1] - 2026-12-04

### Fixed
- **Draft disappearing mid-turn during silent stretches**: the heartbeat was sending an empty-blocks rich message when nothing was composed yet, which the API rejects — every heartbeat failed silently and Telegram discarded the draft ~30s in. Empty compositions now refresh with the plain empty draft (native Thinking…), which is valid
- **Draft failure observability**: mid-turn degradation, activation failures and heartbeat errors are now warn-logged (throttled) instead of swallowed — a dying draft is diagnosable from logs instead of user reports

## [0.28.0] - 2026-12-03

### Added
- **Rich-block streaming drafts** (`sendRichMessageDraft`, Bot API 10.2+): the ephemeral draft now composes in structured blocks instead of flat text — model reasoning rides Telegram's **native collapsible thinking block**, tool activity and plan collapse into `details` sections the user can expand, and the streaming response body is markdown parsed by the rich engine (proper formatting instead of raw asterisks). Platforms/chats without rich support keep the plain-text draft automatically
- **Rich final messages**: the persisted end-of-turn response renders through `sendRichMessage` — the modern markdown engine (headings, tables, code blocks) rather than the legacy Telegram dialect. Parse/engine errors degrade to the classic send, so delivery never depends on the new path
- **Ephemeral command output in groups** (Bot API 10.2+): operator commands (`/status`, `/sessions`, `/config`, `/queue`, `/jobs`, `/time`, `/help`) answer visible-only-to-the-invoker inside groups — no more status spam for everyone else. Private chats are unaffected (everything is already private there)
- **Private-chat topics** (`privateTopics` config flag, default false): enables Telegram's topic sidebar in private chats with the bot (Bot API 10.5 `setMySettings`), so users can organize a personal bot into forum-style topics
- **Ephemeral primitives in the transport contract** (`SendOpts.ephemeral` with receiver/callback variants) — the plumbing for future ephemeral interactions is in place platform-wide

## [0.27.0] - 2026-12-03

### Added
- **Telegram native streaming drafts in private chats** (`nativeDrafts`, default true): the turn now lives in an ephemeral native draft bubble — empty draft renders Telegram's own `Thinking…` instantly, then thoughts (🧠), tool activity, plan and the response itself stream in with native animation. When the turn ends only the **clean final response** is persisted as a real message: process output (thoughts/tools/plan) was visible live but never pollutes chat history. Groups and Discord keep the classic send/edit streaming automatically — drafts are private-chat-only by Bot API design
- **Tool activity lines with action icons by ACP `kind`**: `search` 🔍, `fetch` 🌐, `execute` 💻, `read` 📄, `edit` ✍️, `think` 🧠, generic 🔧 — harness-independent because kinds come from the protocol, not tool names. Status renders as `✓` completed / `▸` running / `◦` pending / `✗` failed
- **Native Stop button** (`nativeStopButton`, default true): drafts are sent with `can_stop`, so Telegram renders a native stop control while generating; pressing it fires `stopped_message_generation`, wired into the same cancellation state machine as `/stop` (which keeps working regardless)
- **Draft heartbeat**: a 20s refresh keeps the draft alive through long silent tool stretches — Telegram discards drafts ~30s after the last update
- **Stale-update drop on startup**: polling starts after `deleteWebhook({drop_pending_updates: true})` so messages queued while the bridge was down are never replayed after a restart

### Changed
- **Thoughts, tools and plan no longer persist in final messages on any platform**: they render ephemerally in the streaming view during the turn, and the terminal message is re-edited (or sent, for drafts) to the clean response only. This is what `showThoughts` was always meant to be — process visibility without confusing process output with the answer
- **Thinking collapses once content flows**: the 🧠 section is visible while the model reasons and yields to the response when it starts streaming
- **Typing indicator on Telegram only when no draft covers the turn**: the native draft supersedes it (same purpose, no 5s expiry dance); Discord and non-streaming fallback turns keep typing as before
- **`node-telegram-bot-api` 2.4.0 → 2.5.0**: Bot API 10.5 support including typed `can_stop`/`keep_on_stop` draft params, plus the polling shutdown fix

## [0.26.0] - 2026-12-03

### Changed
- **Typing is the single working feedback again**, permanent in every mode from turn start to turn end (4s refresh) — the draft-carried rotating `Working.` line and turn-start placeholder are removed after user feedback; the streaming draft goes back to pure content, created at the first chunk. Typing keeps the 0.24 resilience improvements (withRetry + warn-level error tracking)

## [0.25.0] - 2026-12-03

### Changed
- **The streaming draft is now the working indicator**: every active draft ends with a rotating `Working.`/`Working..`/`Working...` line, and a heartbeat rotates it in place when no new content arrives for ~4s — visible proof of life during long silent tool stretches, immune to Telegram's typing semantics. Turn end strips the line with a final clean edit
- **Typing indicator only in non-streaming mode**: Telegram clears typing on every bot message/edit, so during streaming (draft edits every ~800ms) the indicator flickered by design — it no longer fights the draft. Non-streaming turns keep it (stable there, nothing competes)

## [0.24.1] - 2026-12-03

### Fixed
- **`/sessions` listing footer** now shows the full subcommand surface (`new`, `<n|id>`, `rm <id>`) — switching was the only documented action, so creating a fresh session was undiscoverable from the listing itself

## [0.24.0] - 2026-12-03

### Added
- **Immediate working-draft**: the streaming draft is created at turn start with a `⏳` placeholder instead of waiting for the first model chunk. Telegram clears the typing indicator the moment the bot sends anything, so turns that open with minutes of silent tool execution (browser jobs, transcriptions — especially with `showThoughts`/`showTools`/`showPlan` off) previously showed no sign of life. Feedback is now visible from second zero; content flushes edit the placeholder, and if a turn ends with no content at all the bare placeholder is deleted instead of rotting in the chat as a false "still working"
- **`deleteMessage` in the transport contract** (optional), implemented for Telegram and Discord

### Fixed
- **Typing indicator resilience**: `typing` was the only platform call without retry — a single 429 or network blip silently killed a refresh. It now uses `withRetry` like every other transport call, and failures are tracked at warn level through the transport error dedup instead of invisible debug logs, so future incidents leave evidence in production logs

## [0.23.0] - 2026-12-01

### Added
- **Telegram polling never gives up**: a dead getUpdates pump used to be terminal — the process stayed alive and `/health` green while the bot was permanently deaf (a 30s restart race once cost 7h of downtime, unnoticed). The pump is now supervised: `409` conflicts retry forever with capped exponential backoff + jitter (10s/30s/1m/2m/5m), network/429/5xx use a faster lane (5s→2m ceiling), and `401`/`404` retry at most every 5 minutes while reporting error immediately. Any successful poll fully resets backoff and error state. Every retry logs attempt and next delay (`telegram poll failed (…), retry N in Xs`)
- **Polling state in `/health`**: each platform entry now carries `pollingState` (`ok`/`degraded`/`error`), `lastSuccessfulPollAt`, `consecutiveFailures` and a short `lastError` classifier (no secrets). The overall `status` is the worst of agent liveness and polling supervision — `degraded` while retrying inside the 5-minute self-healing window, `error` when unlatched longer or auth-fatal

### Changed
- **`/health` HTTP semantics**: 503 now means intervention plausibly needed (`error` status or dead agent); self-healing polling degradation stays 200 — restarting a pod mid-backoff is what causes 409 races in the first place, and the supervisor recovers on its own. Fleet checks parsing the JSON body see the degraded status either way
- **Telegram library-internal retry disabled** (`retry: false`): the silent 1s internal retry hid failures from logs and health, and its bounded 409 budget (~10×5s) layered a second policy under ours — the supervisor is now the single owner of retry behavior, so every failure surfaces

## [0.22.0] - 2026-11-28

### Added
- **Monitoring-oriented `/status`**: one emoji per line — bridge version + uptime, state (`🔴 busy 12m · cancel pending 45s · queue 2` makes hung turns visible at a glance), model + mode + thought level from session config options, agent name/version captured from the ACP handshake + protocol version + child pid, heap/rss memory + agent restart count, session id + title + last-activity age, bridge-wide transport health across all platforms, jobs + a2a summary
- **Honest `/health`**: agent liveness now comes from the child process (`exitCode`), not the surviving session object — and the probe returns **HTTP 503 when the agent is dead**, so Docker/watchdogs restart broken pods instead of reporting them healthy. Adds `agentPid`, `restartCount`, `busy`/`busySince`, `queueLen`, `lastTurnEndAt`, `cancelPending`, per-platform detail and `memory.heapUsed`/`rss` per probe — the data to distinguish a real leak from one-off peak retention
- **Structured logging**: every line carries an ISO timestamp; turn lifecycle events (`turn started`/`ended` with stopReason + duration/`failed`/`cancel requested`) log with platform, masked chat and source context — production timelines can finally be reconstructed
- **`permissionTimeoutMinutes` config** (default 10): unanswered permission requests auto-cancel. Permissions block the agent on the bridge's RPC response — a prompt nobody clicked used to hang the turn (and the busy flag) forever, the most likely cause of the observed production deadlock
- **`cancelTimeoutSeconds` config** (default 30): `/stop` now reports `⏳ Stop requested…` immediately and `⏹ Stopped.` only when the turn actually settles — escalating to an agent process restart when the agent ignores cancellation

### Fixed
- **Agent processes orphaned on restart**: the child is now spawned in its own process group and termination signals the whole group (SIGTERM → SIGKILL escalation, verified by group emptiness — the shell wrapper dying instantly said nothing about the agent). `restart()` waits for real death before respawning; two agents can no longer run side by side
- **`/stop` deadlock**: pending permission requests are resolved as `cancelled` when stopping — the bridge was simultaneously the cause and the victim of the hang (the agent blocked waiting for the bridge's RPC answer while the bridge waited for the agent)
- **Cross-platform job delivery**: jobs capture their origin platform and chatId uncoerced; delivery routes to exactly one owning bot (explicit platform → allowlist inference → first-bot legacy fallback) instead of broadcasting a Telegram chatId to Discord. `enqueuePrompt`/`sendMessage` drop foreign chatIds as defense in depth, injected-prompt echo is best-effort (a broken transport no longer blocks the enqueue), and fanout rejections are contained per bot — no more `Unhandled rejection (kept alive): Channel not found`
- **Transport error floods**: repeated identical errors (the typing loop firing every 4s on a dead network, ~900 lines/hour) collapse within a 60s window with a suppression count; typing indicators stop refreshing as soon as a cancel is pending
- **Unbounded discord.js caches**: cached messages older than 30min are swept every 5min — long-running bots no longer grow without bound (streaming edits are unaffected)

## [0.21.1] - 2026-11-20

### Fixed
- **Typing indicator gaps**: `sendChatAction`/`sendTyping` now also runs during the pre-processing window — media download and voice transcription happened before the prompt was enqueued, leaving chats with zero feedback for seconds to minutes. A transient pinger covers the gap; the main loop takes over when processing starts. Typing failures are now logged (debug) and feed transport `/status` health instead of being silently discarded

## [0.21.0] - 2026-11-20

### Changed
- **Transport layer**: platform I/O now goes through an explicit `PlatformTransport` contract (`src/transport/`) shared by Telegram, Discord and a loopback reference implementation. Expected platform failures return error-first `Result<T>` tuples classified as `network`/`rate_limited`/`api`/`fatal` — the caller decides retry/propagate — while bugs still throw. Transient failures get bounded exponential-backoff retries that honor `retry_after`
- **`node-telegram-bot-api` 0.66 → 2.4**: migrated to the rewritten v2 client (typed `Bot.api`, `Bot.catch()` error boundary, typed `NetworkError`/`TimeoutError`/`TelegramApiError`, no deprecated request-promise deps). New connectors only implement the transport contract
- **Transport health in `/status`**: shows `✅ transport: ok` or `⚠️ transport: degraded` with the last error kind/message and age

### Fixed
- **Crash on Telegram network blips**: a floating `callback_query` handler plus fire-and-forget `answerCallbackQuery` calls could reject during connectivity failures and kill the process via `unhandledRejection`. Callback errors are now caught and logged, and a top-level `unhandledRejection` handler keeps the bridge alive (logs the stack instead of crashing)
- **AggregateError storms on broken IPv6**: DNS resolution now prefers IPv4 (`setDefaultResultOrder('ipv4first')`) — on hosts with half-configured IPv6 the default order produced repeated `EFATAL: AggregateError` polling failures against `api.telegram.org`

## [0.20.0] - 2026-11-18

### Added
- **Event webhooks**: `webhooks[]` config replays bridge/agent events as JSON `POST`s to user endpoints — `bridge.*`, `session.changed`, `agent.exited`, `prompt.*` (received/started/completed/error/cancelled), `permission.*` and `job.*`. Allowlist subscription (`"*"`, `"prefix.*"`, exact names), optional HMAC-SHA256 signature (`x-acp-signature`, GitHub-style), custom headers, fire-and-forget delivery that never blocks the prompt queue. See `docs/webhooks.md`

### Changed
- `/help` now lists only bridge commands — the *Agent commands* section (slash commands advertised via `available_commands_update`, e.g. Devin's ~47 built-ins + skills) is no longer rendered, which previously overflowed the platform message limit and arrived as many separate skill messages. Agent commands still forward to the agent when typed

## [0.19.0] - 2026-11-18

### Added
- **Richer `/status`**: bridge version + uptime header, agent state/mode, agent command, session id enriched with the session title (when the agent's session list exposes one), queue count merged with a jobs summary (counts by trigger + soonest one-shot), last prompt-processing error with age, and A2A approved/pending peer counts when `a2a.enabled`
- **Unified runtime state**: `.acp-connector/state.json` (versioned, atomic writes, `0600`) now holds ALL runtime state — `sessionId`, chat aliases, jobs and A2A network peers. Legacy `aliases.json`/`reminders.json`/`network.json` and config fields `cron[]`/`routines[]`/`sessionId` migrate automatically on first boot (legacy files renamed `*.migrated`, config fields stripped)
- **`/jobs` unified command**: one namespace for one-shot reminders, recurring schedules and manual jobs — `/jobs` lists all (numbered, with type/owner/fire time), `/jobs add [as <name>] <when> <prompt>`, `/jobs run|toggle|rm <n|name>`; bare `/jobs <n>` also runs. `<when>` accepts `in 20m`, `every 1h`, natural dates (`friday 9am`, `tomorrow 18hs` — needs `timezone` or explicit offset), raw 5-field cron, and `manual` (requires `as <name>`)
- **`/time` command**: shows host system zone, configured `timezone`, and UTC clocks — the authoritative reference for scheduling across timezones
- **`/sessions` namespace**: `/sessions` lists, `/sessions new` starts fresh, `/sessions <n|id>` switches, `/sessions rm <n|id>` deletes — replaces `/new`, `/session`, `/delete`
- **`/config` absorbs `/mode` and `/model`**: one settings surface for all session options; agents exposing modes only via `session/set_mode` get a synthetic `mode` option (a real `mode` config option always wins)
- **`jobs` MCP tool**: single agent-facing tool (`create`/`list`/`update`/`delete`/`run`/`toggle`) replacing `reminder`+`cron`; supports `manual:true`+`name` for operator-triggered jobs; responses include `firesAtLocal` and `now` for timezone-safe scheduling
- **Telegram command menu**: `setMyCommands` registers `/stop /sessions /config /queue /jobs /time /status /help` so typing `/` shows descriptions
- **Real-agent test matrix** (`pnpm test:matrix`): e2e suite that boots `devin acp`, `opencode acp`, `dsh acp` and `npx agy-acp` and exercises the real command surface — sessions, config/mode resolution, queue, jobs lifecycle, clocks, help, prompt round-trips and session resume — with per-agent capability assertions. Opt-in via `ACP_MATRIX=1`; mandatory before releases (see `.devin/skills/release-testing`)

### Removed
- **Breaking**: `/new`, `/session`, `/delete`, `/mode`, `/model`, `/run`, `/cron`, `/routine`, `/reminder` chat commands — use `/sessions`, `/config`, `/jobs` (see migration notes above)
- **Breaking (agent-facing)**: `reminder` and `cron` MCP tools on `acp-tools` — replaced by the unified `jobs` tool

### Changed
- `config.sessionId` is deprecated — the active session id now lives in `state.json` (`restoreLastSession` still auto-manages it); legacy value migrates on first boot
- `config.cron[]`/`config.routines[]` are deprecated — migrated into `state.json` jobs on first boot
- Prompt source labels: injected prompts now echo as `⏰ [job]`/`[agent-job]`, `🌐 [http]`, `🔁 [a2a]` (previously `[cron]`/`[routine]`/`[reminder]` variants)
- `sessionId` persistence no longer rewrites `acp-connector.jsonc` — `persistSessionId`/`persistCronAndRoutines` removed; all writes go through `StateStore`
- Agent matrix: `dsh acp` prompts run through its OpenRouter-routed `acp` profile (stock `deepseek-official` route still needs `DEEPSEEK_API_KEY`); session-restore check now simulates a real restart (old process killed before resume, prompt seeded so the session is persistable, retries while the agent flushes)

## [0.18.0] - 2026-11-16

### Added
- **Numbered pickers for sessions and config options**: `/sessions` now lists sessions as `1. Title — 2h ago` and `/session <n>` switches by number (literal ids still work; the list is cached for 10min). `/config <id>` and `/model` show option values numbered, and `/config <id> <n>` / `/model <n>` set by index — much easier on mobile
- **`restoreLastSession`** (default `true`): the bridge now auto-resumes your last ACP session across restarts — the active `sessionId` is written back to `acp-connector.jsonc` on every session change (`/new`, `/session`, restart) and restored via `session/resume`/`session/load`. Resume failures and agents without resume/load support fall back to a fresh session with a warning instead of failing to boot

## [0.17.1] - 2026-11-16

### Added
- `acp-connector -v` / `--version` / `version` prints the installed version

## [0.17.0] - 2026-11-16

### Added
- **`acp-tools` unified MCP server** (replaces `agent-reminders`): one MCP injected into `session/new` with four tools — `send_file` (deliver files to chats via Telegram/Discord transports), `list_aliases`, and consolidated `reminder`/`cron` action tools
- **Sender identity in prompts**: every user message reaches the agent prefixed `[Platform/Chat] SenderName:` (e.g. `[Telegram] Germán: …`, `[Discord/Familia] Santi: …`) so it knows who is talking and which alias to reply to
- **Chat alias directory** (`.acp-connector/aliases.json`): maps `Platform/Name` aliases to real chat ids, refreshed on every inbound message; `send_file`'s `to` accepts these aliases, defaulting to the current chat
- **`send_file` path allowlist**: only agent cwd, media uploads dir, OS tmpdir and `tools.allowedPaths` are sendable (realpath-contained, 45MB cap, `tools.maxFileSizeMb` configurable)
- Loopback API renamed `reminders-api` → `bridge-api` (`BRIDGE_API_URL` env; `REMINDERS_API_URL` still accepted)

### Changed
- **Breaking (agent-facing)**: `agent-reminders` MCP removed — tools are now `send_file`, `list_aliases`, `reminder({action})`, `cron({action})` on the `acp-tools` server. Agents pick up the new tools on next `session/new`/`session/load`

## [0.16.1] - 2026-11-14

### Fixed
- Telegram transcription indicator now uses 🤔 instead of 👀 — clearer "processing" affordance for voice notes (Discord keeps 🎧)
- Added `transcription-updates` agent skill documenting how to evaluate `audio-transcription` releases and whether the bridge needs a new release

## [0.16.0] - 2026-11-14

### Added
- **Voice note transcription** (on by default): Telegram `voice` messages and Discord voice messages (`IsVoiceMessage`) are transcribed to plain text on the bridge machine via the `audio-transcription` package (sherpa-onnx Parakeet TDT v3, fully local — no audio leaves the host). The agent receives the transcript as regular text. First use lazily installs the ~150MB runtime and downloads ~490MB of model weights into a shared per-user cache (`~/.cache/audio-transcription`), serialized across processes with lock files.
- `transcription` config block: `enabled` (default true), `deleteAfterTranscribe` (default true — audio deleted after transcription, success and failure), `cacheDir`, `numThreads`, `lockTimeoutMs`.
- Transcribing indicator: 👀 reaction on Telegram (🎧/🎙 are not in Telegram's allowed reaction set), 🎧 on Discord; cleared when done.
- On transcription failure the user is notified (`🎙️ Transcription failed — please resend the voice note.`) and nothing is sent to the agent.
- Machine-wide decode mutex inside `audio-transcription`: only one transcription runs at a time per host regardless of how many bridges are installed.

## [0.15.2] - 2026-11-12

### Added
- `/help` now lists the `/reminder` commands (`list`/`add`/`remove`) on Telegram and Discord

### Changed
- The static `/help` command list moved to `BaseBot._bridgeCommandHelpLines()` — shared by both platforms; adding a command no longer requires editing `bot.ts` and `discord.ts` separately

## [0.15.1] - 2026-11-12

### Fixed
- Operator reminders (`/reminder add`) now deliver their prompt **verbatim** at fire time — same rule as operator cron jobs — so a prompt starting with `/` can run bridge commands. Agent reminders keep the `[Reminder <id>]` prefix + `agent-reminder` remote-content source. (0.15.0 prefixed every reminder, which silently stripped operator command authority.)

## [0.15.0] - 2026-11-12

**Breaking change** — naive absolute reminder times now require `timezone`. See migration below.

| Area | Migration |
|---|---|
| Reminders | Absolute times without an explicit zone (`"mañana 18hs"`, `"tomorrow 10am"`, `at` values) are **rejected** unless `timezone` is set in `acp-connector.jsonc` — previously they were silently resolved against the host's system zone (often UTC). `acp-connector setup` writes `timezone` automatically; add it manually to existing configs. Pure durations (`"30m"`, `"in 45 minutes"`) and explicit zones (`Z`, `±HH:MM`) are unaffected. |

### Security
- Agent-created reminders are now remote content (source `agent-reminder`): a fired reminder prompt can **never run `/` bridge commands** (`/a2a`, `/mode`, `/cron`…) even if it starts with one — closes the same hole agent-cron had
- `reminder_cancel`/`reminder_update` only touch `managed: "agent"` reminders; operator reminders are read-only for the agent (same rule as cron)
- `LoopbackBot` applies the same remote-content gate to `agent-cron`/`agent-reminder` sources

### Added
- `/reminder` operator chat command: `list` (owner badge `👤`/`🤖`, local time + zone), `add <when> <prompt>`, `remove <id>` (`rm`/`cancel` aliases) — symmetric to `/cron`
- `firesAtLocal` in `reminder_create`/`reminder_update`/`reminder_list` responses: fire time rendered in `timezone` with GMT offset **and** IANA zone name, so the agent can confirm the schedule and a wrong-zone setup is visible at a glance
- `managed: "agent" | "operator"` attribution on reminders, persisted in `.acp-connector/reminders.json` (pre-field entries migrate to `"agent"` on load)

### Changed
- `in`-mode non-duration strings (`"mañana 18hs"`, `"tomorrow 10am"`) resolve in `config.timezone` like `at` mode — previously they fell back to the host system zone
- `echoInjectedPrompts` labels now distinguish `[agent-reminder]` from operator `[reminder]`

## [0.14.0] - 2026-11-11

**Breaking change** — `a2a.secure` now defaults to `true`. See migration below.

| Area | Migration |
|---|---|
| A2A | Peers must complete **double opt-in pairing on both bridges** (`/a2a approve` each side) so both hold the same pairing secret; unsigned `message/send`/`message/stream` requests are now rejected. Mixed-version meshes can set `"a2a.secure": false` temporarily — unsigned requests are accepted but audited as `legacy-peer`. Local bridges without configured A2A peers are unaffected. |

### Security
- `a2a.secure` defaults to `true`: HMAC peer signatures are mandatory on inbound A2A requests
- `assistant-setup` wizard: template tarball pinned to an exact commit with SHA-256 verification (mismatched downloads refused); bot tokens are read without terminal echo; `loginctl` no longer interpolates a raw `USER` env var; the `~/.local/bin/node` bun shim never overwrites a foreign file
- `pnpm setup` reads Telegram/Discord bot tokens without terminal echo
- Media uploads: file extensions are sanitized to a safe charset and files are created with `O_EXCL` (a pre-planted symlink is never followed)

### Added
- `logPreviewLength` config (default `150`, min `20`): length of the `👤`/`🤖` conversation previews in stdout logs; truncated previews end with `…`

### Changed
- Wizard binaries build to `dist-wizard/` instead of `dist/wizard/` — the npm tarball no longer embeds the ~200 MB of bun-compiled binaries (they remain GitHub release assets); `npm pack` drops from ~211 MB to ~148 KB
- E2E suite performs full double opt-in A2A pairing with real HMAC signatures

## [0.13.1] - 2026-11-09

Non-breaking security hardening (audit findings #8–#15). No config or behavior changes required.

### Security
- State files with secrets (`acp-connector.jsonc`, `.acp-connector/network.json`, `reminders.json`, `audit.log`, `instances.json`) and media uploads are now written `0600` inside `0700` directories; pre-existing loose permissions are tightened on the next write
- Prompt queue capped at 100 items (chat + injected sources); excess is dropped with a warning instead of growing memory unbounded
- A2A request bodies capped at 1 MiB (`413 Payload Too Large`); pending join requests capped at 100 (extras dropped and audited, no owner notification)
- Permission buttons (`perm_*`) are bound to the message that carried the request — stale buttons from older prompts can no longer resolve the current permission request
- Internal failures return a generic `internal error` to HTTP `/prompt`, A2A and reminders-api clients (details remain in logs and the audit trail); oversized bodies now correctly return `413` instead of a dropped connection
- A2A delegation chains propagate across agent-initiated delegations, so multi-hop loops are rejected by the existing loop/depth checks instead of resetting to `[selfId]` each hop

## [0.13.0] - 2026-11-09

Security release. **Breaking changes** — migrate before upgrading:

| Area | Migration |
|---|---|
| A2A | Upgrade all bridges in the mesh to ≥0.13.0. No config change; legacy unsigned peers accepted with warnings, `a2a.secure: true` hardens both sides. |
| HTTP | Non-loopback bind without `http.auth.token` → **bridge does not start** (add a token or bind loopback); commands over `/prompt` now need `http.commands: true`; internal `callbackUrl` hosts need `http.callbackAllow: ["host"]`. |
| Agent-cron | Agent-created jobs with `/`-prompts no longer run bridge commands (recreate as operator `/cron add` if intended). |
| `/a2a/confirm` | No longer auto-approves; run `/a2a approve` to complete both sides. |
| Registry `announce` | Requires a signed peer session or loopback origin to change `cardUrl`/`card`. |
| Group permissions | In group chats / guild channels, only users in `platforms.telegram.allowedUserIds` / `platforms.discord.allowedUserIds` can approve agent permissions or use the reconnect button — empty list = nobody. Private chats and DMs are unaffected. |

### Security
- A2A peer transport is now authenticated: each pairing gets a random shared secret and requests are HMAC-signed (`a2a.secure: true`); legacy unsigned peers still accepted during transition
- `/a2a/confirm` no longer self-approves — operator `/a2a approve` is required on both sides
- Registry `announce` binds peer identity to the authenticated session (no more `cardUrl`/`card` hijack by unsigned callers)
- `POST /prompt` fails closed: non-loopback bind requires `http.auth.token`; bridge commands over HTTP require `http.commands: true`; `callbackUrl` restricted by `http.callbackAllow`; `chatId` must be in the platform allowlist
- Agent-managed cron jobs fire as remote content (`source: 'agent-cron'`): `/`-prompts never run bridge commands, capped at 50 jobs, delivered with an `[Agent cron]` prefix
- Permission and reconnect buttons now require an operator user identity in groups (`allowedUserIds`)

### Changed
- Dependencies: `pnpm.overrides` pin patched transitives — resolves 1 critical + 6 high advisories (`form-data` GHSA-fjxv-7rqg-78g4 / GHSA-hmw2-7cc7-3qxx, `body-parser` GHSA-27r3-jxmh-p828, `undici` GHSA-2m5v-pch6-74hx / GHSA-qrxm-fqhp-jwvm / GHSA-xjj6-f33q-929c, `zod` GHSA-mrhx-c7xc-m3w5) plus moderate `qs`, `fast-uri`, `ip-address`. Remaining moderate advisories in the abandoned `@cypress/request` chain (`request` GHSA-p8p7-x288-28g6, `tough-cookie` GHSA-72xf-g2v4-qvf3, `uuid` GHSA-w5hq-g745-h8pq) have no compatible patch.

## [0.12.3] - 2026-11-08

### Fixed
- Long outbound messages (e.g. `/model`, `/help`, large command replies) no longer crash the bridge or get rejected by Telegram/Discord message limits — they are split into platform-sized chunks
- Unhandled message-handler errors are caught and reported as a short warning instead of crashing the process
- Permission prompts, `/start`, and `/help` now respect platform message limits (oversized permission descriptions are truncated)

### Added
- Smart message splitting: chunks break at paragraph → line → word boundaries (hard cut only as last resort) instead of mid-word fixed-length slices
- Continuation chunks are sent as replies to the first chunk (Telegram `reply_to_message_id`, Discord `messageReference`) so long replies read as a single message
- Outbound chunking centralized in `BaseBot.sendMessage` via a `_sendPlatformMessage` platform primitive — platform limits live in one place per bot

## [0.12.2] - 2026-11-07

### Fixed
- Media downloads (Telegram/Discord) no longer fail on transient network errors: `fetchBuffer` retries up to 3 times with linear backoff on network failures and HTTP 5xx, fails fast on 4xx, and validates `res.ok` so HTTP errors are not saved to disk as files
- Media download errors now show the underlying cause (e.g. `fetch failed: connect ECONNRESET [ECONNRESET]`) instead of undici's generic `fetch failed`

## [0.12.1] - 2026-10-26

### Added
- Startup log now shows how many MCP servers are injected into the agent session (e.g. `MCP: 2 server(s) [a2a-network, agent-reminders]`)

## [0.12.0] - 2026-10-26

### Added
- **Agent reminders**: one-shot self-reminders via injected MCP tools (`reminder_create/list/cancel/update`). Persisted to `.acp-connector/reminders.json`, delivered through the prompt queue with `[Reminder <id>]` prefix, deleted on delivery, retried when the agent is offline (late delivery beats lost), boot flush for past-due entries, cap 50, 7-day TTL. Human time strings via chrono-node ("30m", "2 hours", "tomorrow 10am", "mañana 10:00") plus `timezone` config for `at` parsing
- **Agent-managed cron**: `cron_create/list/update/delete` MCP tools; agent-owned jobs marked `managed: "agent"`, operator crons are read-only
- `timezone` config option (default: system timezone) used by reminder `at` parsing
- `every` shorthand for cron schedules ("30m", "2h", "1d", "1w")

## [0.11.1] - 2026-10-07

### Fixed
- `session/load` regression: `mcpServers` was omitted from session params when no A2A MCP servers were configured — `devin acp` validates it as required and rejected the session resume with `Invalid params`

## [0.11.0] - 2026-10-06

### Added
- **A2A agent network (ADR-004)**: the bridge can join an A2A mesh — serves `/.well-known/agent-card.json`, accepts `message/send` and `message/stream` (SSE) from approved peers, and injects `list_remote_agents` + `send_message` MCP tools into the agent session so it can discover and delegate to peers
- Peer discovery: shared instances file (same host), mDNS broadcast (LAN, optional `bonjour-service`), static `a2a.registry`/`a2a.trustedPeers`
- Double opt-in pairing: join requests require explicit approval from both owners; `/a2a` command family for peer management; notifications via all configured channels (first response wins)
- Optional discovery-only registry role (`a2a.registryMode`)
- Headless mode: no messaging platform required — `LoopbackBot` drives the queue and auto-approves permissions for container/test deployments
- Periodic peer card refresh, registry announce, and append-only `.acp-connector/audit.log`
- `contextId` support and echo on `message/send`/`message/stream`
- Protocol support matrix in README; verified compatibility with `devin acp`, `opencode acp`, `pi-acp`, `agy-acp`
- E2E suite (`test/e2e`) spawning real bridges with deterministic fake ACP agents — runs in CI without real sessions
- 88 new tests (484 total)

### Security
- Remote A2A content can never trigger bridge commands (`/a2a`, `/cron`, ...) — only operator entry points run commands
- Inbound tasks rejected before processing unless the peer is `approved`; dedup by taskId; delegation-chain depth + loop prevention

### Fixed
- Peer rediscovery no longer downgrades `approved` peers to `pending`
- Corrupt `network.json` is backed up to `.corrupt` instead of crashing at boot

## [0.10.0] - 2026-10-04

### Added
- Reply-to context: replying to a message (Telegram `reply_to_message`, Discord `msg.reference`) injects the quoted text as context — the prompt is forwarded as `[in reply to @user: "quoted text"] your prompt`, truncated at 300 chars. Works on both text and media captions.
- `/queue` command — lists pending prompts in the serialized queue
- `/queue cancel <n>` — removes the pending prompt at position `n` (clears its queued reaction)
- `/queue clear` — removes all pending prompts
- `/status` command — reports agent state (busy/idle), session ID, current mode, queue length and bridge uptime
- `/help` now lists the new `/queue` and `/status` commands
- 10 new tests (376 total)

## [0.9.0] - 2026-10-04

### Added
- Queued-message reaction: when a prompt arrives while the bot is busy, the bridge reacts to the user's message with a queued indicator — 😴 on Telegram (⏳ is not in Telegram's reaction whitelist), ⏳ on Discord — and clears it once the prompt starts processing. Applies to both text and media messages.
- 3 new tests (366 total)

## [0.8.0] - 2026-10-04

### Added
- `echoInjectedPrompts` config option (default: `true`) — prompts injected via cron, HTTP, or routines are now echoed into the chat with a source label (`⏰ [cron]`, `🌐 [http]`, `🔁 [routine]`) before the agent processes them. This makes it clear what triggered the agent's response when the prompt didn't come from a direct user message. Set to `false` to suppress the echo.
- 38 new tests (363 total)

## [0.7.1] - 2026-09-25

### Fixed
- `logLevel` config now actually filters bridge logs (was parsed but never applied); added `warn` level. Agent subprocess stderr is unaffected

## [0.7.0] - 2026-09-25

### Added
- Typing indicator: `typing` chat action sent every ~4s while the agent processes a prompt (Telegram `sendChatAction`, Discord `sendTyping`), visible even when `showThoughts`/`showTools` are off
- Agent crash detection: unexpected agent process exit notifies all allowed chats with a 🔄 Reconnect button
- `AcpClient.restart()`: re-spawns `agentCmd` and resumes the previous session via `session/resume`/`session/load`, falling back to a fresh session when resume fails
- `AcpClient.onExit` callback for agent process exit events

## [0.6.0] - 2026-09-25

### Added
- `/config` command: lists session config options reported by the agent, shows selectable values per option, and sets values via `session/set_config_option` (supports select, grouped select and boolean option types)
- `/model` command: shortcut for `/config model` — e.g. `/model swe-2-high`
- Dynamic `/help`: lists slash commands advertised by the agent via `available_commands_update` under an "Agent commands" section; omitted when the agent reports none
- `config_option_update` and `available_commands_update` now sync client state

## [0.5.1] - 2026-09-07

### Fixed
- ESM module resolution: published `dist/` now uses `.js` extensions on relative imports, fixing `ERR_MODULE_NOT_FOUND` when running via `npx acp-connector` (or any plain Node.js invocation). `tsconfig.json` switched to `module`/`moduleResolution: node16`, which is the correct setting for ESM packages published to npm.

## [0.5.0] - 2026-09-07

### Added
- Tool call progress: `tool_call` and `tool_call_update` updates now render tool name and status in chat (gated by `showTools` config, default: true)
- Agent plan rendering: `plan` updates show a checklist of steps with status icons (gated by `showPlan` config, default: true)
- `current_mode_update` handling: agent-driven mode changes now sync the bridge's mode state
- `available_commands_update` and `config_option_update` handling: parsed without crashing (future: surface in UI)
- `session_info_update` handling: parsed without crashing
- `showTools` config option — set to `false` to hide tool call messages when the agent is not used for programming and only the final answer matters
- `showPlan` config option — set to `false` to hide plan/checklist entries
- `AcpClient.closeSession()` — calls `session/close` on the active session (best-effort, non-fatal if agent doesn't support it)
- `AcpClient.deleteSession(id)` — calls `session/delete` to remove a session from the agent's list
- `/delete <id>` command — delete a session (rejects deleting the active session)
- `newSession()` now calls `closeSession()` before creating a new session
- 16 new tests (325 total)

### Changed
- `ADR.md` and `DESIGN.md` translated to English
- Initial session mode application is non-fatal: if the agent rejects `session/set_mode` (e.g. OpenCode), the bridge logs a warning and continues instead of crashing
- AGENTS.md now requires testing ACP features against both Devin and OpenCode before committing

## [0.4.0] - 2026-09-06

### Added
- Webhook callback support for `POST /prompt` — include `callback_url` (or `callbackUrl`) in the request body to receive the agent's final response asynchronously. The bridge POSTs `{response, error}` to the callback URL after the prompt completes. Fire-and-forget: callback failures are logged but not retried.
- Session management commands:
  - `/new` — close the current session and start a fresh one (clears accumulated context)
  - `/sessions` — list available sessions from the agent (requires `sessionCapabilities.list`)
  - `/session <id>` — switch to an existing session (uses `session/resume` or `session/load`)
- `AcpClient.newSession()` — dispose current session and create a new one
- `AcpClient.listSessions()` — list sessions (graceful error if unsupported)
- `AcpClient.loadSession(id)` — switch to an existing session by ID
- `AcpClient.agentCapabilities` stored from init response
- `EnqueueFn` accepts optional `onComplete` callback (4th parameter)
- `PlatformBot.enqueuePrompt` accepts optional `onComplete` callback
- `/new` and `/session` refuse while busy with a message to use `/stop` first
- 27 new tests (297 total)

### Changed
- `QueueItem` stores optional `onComplete` callback
- `_processQueue` invokes `onComplete` with `(response, error)` after prompt completion or failure
- `/help` updated in Telegram and Discord to document session commands

## [0.3.0] - 2026-09-06

### Added
- `/stop` command — cancels the current task via ACP `session/cancel`, clears the queue
- Media handling — photos, documents, stickers, videos, files from Telegram and Discord
  - Images: if agent supports `image` capability → base64 `ImageContent`
  - Other files: `ResourceLink` with `file://` URI (all agents MUST support)
  - Files saved to configurable `media.uploadsDir` (default `/tmp/acp-connector-uploads`)
  - Log: `📄 file saved: /path/to/file.ext`
  - Captions included as text blocks
- HTTP `/prompt` now accepts `files` array with base64-encoded content
  - Images → `ImageContent` blocks
  - Other files → `ResourceLink` with data URI
  - Multiple files supported, backward compatible
- `AcpClient.prompt()` accepts `string | ContentBlock | ContentBlock[]`
- `AcpClient.promptCapabilities` stored from agent init response
- MCP server transports documented (stdio, HTTP, SSE, ACP)

## [0.2.0] - 2026-09-06

### Added
- Discord platform support (`discord.js`)
- Shared `PlatformBot` abstraction for Telegram and Discord
- Setup wizard supports Discord configuration
- Discord Snowflake IDs stored as strings throughout

## [0.1.0] - 2026-09-06

### Added
- ACP client (`src/acp-client.js`) — spawns any ACP agent, handles session lifecycle
- Telegram bot (`src/bot.js`) — allowlist, serialized queue, stream batching, markdown fallback, permission buttons
- Cron scheduler (`src/cron.js`) — scheduled prompts with add/remove/toggle/run
- Routine manager (`src/routines.js`) — named prompts with `/cron`, `/routine`, `/run` commands
- HTTP server (`src/http.js`) — optional `/health` and `/prompt` endpoints
  - Query params as context: `POST /prompt?origin=outlook&from=boss` → `[origin=outlook, from=boss] <body>`
  - Raw body support: if no `text` field, entire body is used as prompt
  - Bearer token auth (optional)
  - Body size limit (default 1MB, 413 on exceed)
  - Rate limiting (default 60 req/min, 429 on exceed)
  - `forwardHeaders` option (Authorization always stripped)
  - Defaults to `127.0.0.1` (localhost only)
- Bridge wiring (`src/bridge.js`) — orchestrates all components with graceful shutdown
- Setup wizard with step-by-step guidance, agent examples, and next steps
- `/start` and `/help` built-in commands with full command reference
- Bridge commands (`/run`, `/cron`, `/routine`) work from Telegram, cron, and HTTP
- Config validation with clear field-specific errors
- 189 tests across 13 test files (108 edge-case tests included)
- Professional README with architecture diagram, full config reference, and troubleshooting
- Biome lint + format, commitlint, husky pre-commit hooks

### Changed
- All modules are agent-agnostic (no hardcoded agent references)
- Config is the single source of truth (`acp-connector.jsonc`)
- Config loader/saver accepts optional path parameter (testable)
- Cron parser takes 5-token schedule (was 1-token, broke multi-field cron)
- HTTP `/prompt` accepts raw body when no `text` field (backward compatible)

### Fixed
- ACP client: spawn failure (ENOENT) never rejected `start()`
- ACP client: double `start()`/`kill()` not idempotent
- Bot: empty text forwarded to agent instead of ignored
- Bot: permission with no options hung forever
- Cron: empty prompt not validated
- Config: empty/comment-only files crashed with `SyntaxError`
- Config: no validation of required fields (`agentCmd`, `telegramToken`, `allowedChatIds`)
- Config: `saveConfig(null)` wrote `"null"` to file
- HTTP: whitespace-only text accepted as valid prompt
- HTTP: non-string text accepted as valid prompt
- HTTP: empty body returned cryptic JSON parse error
- Bridge: invalid config crashed with stack trace instead of clean error

## [0.0.4] - 2026-09-06

### Fixed
- Use Node 22 in CI (npm 12 requires Node 22+)

## [0.0.3] - 2026-09-06

### Fixed
- Remove registry-url from setup-node (interferes with OIDC)
- Upgrade npm to latest in CI for trusted publishing support

## [0.0.2] - 2026-09-06

### Fixed
- Trusted publishing now allows direct publish

## [0.0.1] - 2026-09-06

### Changed
- Switched CI/CD from NPM_TOKEN secret to npm Trusted Publishing (OIDC)
- Renamed package from acpbridge to acp-connector (npm name collision)

## [0.0.0] - 2026-09-06

### Added
- Project scaffold: package.json, bin entry, ES modules
- Config loader for `acp-connector.jsonc` (JSONC parser with comment/trailing comma stripping)
- Interactive setup wizard (`acp-connector setup`) — prompts for Telegram token, agent command, chat ID
- Bridge entrypoint with startup banner and placeholder modules
- Example config (`.config.example.jsonc`) with documented options
- AGENTS.md and README.md

### Notes
- This is an initial scaffold. No functionality is wired yet — ACP client, Telegram bot, cron, and HTTP are placeholders.
- Designed to be agent-agnostic: any ACP-compatible agent can be configured via `agentCmd`.
