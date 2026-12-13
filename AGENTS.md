# AGENTS.md — acp-connector

Thin bridge connecting messaging platforms to any ACP-compatible coding agent via ACP.

## Stack

- TypeScript (ES modules)
- pnpm
- @agentclientprotocol/sdk, node-telegram-bot-api, discord.js, node-cron
- Biome (lint + format)
- Vitest (tests + coverage)
- commitlint + husky (conventional commits enforcement)

## Commands

- `pnpm start` — run the bridge (via tsx)
- `pnpm build` — compile TS to dist/
- `pnpm setup` — interactive setup wizard
- `pnpm test` — run tests
- `pnpm test:coverage` — run tests with coverage
- `pnpm typecheck` — type-check without emitting
- `pnpm lint` — check lint + format
- `pnpm lint:fix` — auto-fix lint + format issues

## Commit conventions

All commits MUST follow [Conventional Commits](https://www.conventionalcommits.org/):

**All test text MUST be in English** — test descriptions (`describe`/`it`), string literals, assertions, and comments. User-facing bot messages must also be in English so tests can match them cleanly.

```
<type>(<scope>): <description>
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `revert`

Enforced by:
- **commitlint** — commit-msg hook blocks non-conventional commits
- **husky pre-commit** — runs Biome lint + Vitest tests before commit
- **CI** — runs lint + tests + commitlint on every PR

## Release process

Releases are manual. There is no auto-release CI.

To release a new version:

1. Ensure `main` is clean and tests pass: `pnpm test && pnpm lint`
2. Bump version in `package.json` (follow semver):
   - `patch` (0.0.x): bug fixes, docs
   - `minor` (0.x.0): new features, backward-compatible
   - `major` (x.0.0): breaking changes
3. Update `CHANGELOG.md` with the new version and changes
4. Commit: `chore(release): vX.Y.Z`
5. Tag: `git tag vX.Y.Z`
6. Push: `git push && git push --tags`
7. Create GitHub release from the tag (triggers publish workflow with OIDC trusted publishing)
8. Verify the package appears on npm: `npm view acp-connector version`

## CI/CD

- **CI workflow** (`.github/workflows/ci.yml`): lint + tests on push to main and PRs
- **Publish workflow** (`.github/workflows/publish.yml`): npm publish via OIDC trusted publishing on GitHub release

## Config

Single `acp-connector.jsonc` file in cwd. See `acp-connector.example.jsonc` for all options.

User-facing docs live in `docs/` (configuration, commands, architecture,
acp-tools, a2a, webhooks, protocol, deployment, testing, troubleshooting) —
README.md is the index; keep it lean and link out.

## Architecture

```
src/
├── index.ts       — CLI entrypoint (setup or run)
├── bridge.ts      — orchestrates all components
├── acp-client.ts  — spawns ACP agent, handles protocol + sessions
├── base-bot.ts    — BaseBot: shared queue, streaming, commands, sendMessage chunking
│                    (paragraph/line/word boundaries) + reply threading via
│                    _sendPlatformMessage primitive implemented per platform
├── bot.ts         — Telegram bot, PlatformBot interface, delegates to PlatformTransport
│                    (Markdown + plain fallback on parse errors)
├── discord.ts     — Discord bot, implements PlatformBot over PlatformTransport
├── transport/     — connector contract + implementations
│   ├── types.ts   — PlatformTransport interface, Result<T> error-first tuples,
│   │                TransportError kinds (network/rate_limited/api/fatal),
│   │                InboundMessage/InboundCallback normalized payloads
│   ├── retry.ts   — withRetry (exponential backoff+jitter, honors retryAfter,
│   │                no retry on api/fatal) + tryC (throws → Result)
│   ├── telegram.ts— TelegramTransport over node-telegram-bot-api v2 (bot.api,
│   │                Bot.catch error boundary, error classification, health)
│   ├── discord.ts — DiscordTransport: thin adapter over discord.js (which owns
│   │                gateway reconnect + rate-limit queues), error mapping, health
│   └── loopback.ts— reference transport (always succeeds) for tests/examples
├── media.ts       — MediaHandler: download (fetchBuffer w/ retry), save, convert to ACP ContentBlocks,
│                    voice-note transcription via processVoiceNote
├── transcriber.ts — voice transcription seam: wraps the audio-transcription package (sherpa-onnx
│                    Parakeet, lazy runtime+model install into shared user cache)
├── state.ts       — StateStore: .acp-connector/state.json (versioned, atomic, 0600)
│                    + one-shot migration from legacy per-feature files/settings fields
├── jobs.ts        — JobManager: unified once/cron/manual jobs + /jobs command,
│                    human-time parsing (chrono), every→cron compiler
├── bridge-api.ts   — loopback HTTP API backing the acp-tools MCP server
├── acp-tools.ts    — unified MCP stdio server: send_file, list_aliases, jobs tools
├── aliases.ts      — chat alias directory (Platform/Name → chatId), persisted in state.json
├── identity.ts     — sender identity: [Platform/Chat] Name: prompt prefix + alias naming
├── http.ts        — optional HTTP API (/health, /prompt)
├── a2a.ts         — A2A server: agent card, JSON-RPC message/send, join/confirm, registry
├── a2a-manager.ts — pairing flow + /a2a commands (bridge-level, never reaches agent)
├── a2a-mcp.ts     — MCP stdio server: list_remote_agents + send_message tools for the agent
├── agent-card.ts  — AgentCard builder from a2a.card config
├── discovery.ts   — peer discovery: shared instances file, mDNS, static registry
├── network.ts     — A2A peers/statuses/task dedup, persisted in state.json
├── loopback.ts    — headless PlatformBot (no TG/Discord): drives queue + auto-approves
├── config.ts      — JSONC config loader/saver, platforms support
├── webhooks.ts    — WebhookEmitter: outbound event fan-out to user HTTP
│                    endpoints (allowlist `*`/`prefix.*`/exact, HMAC signature,
│                    fire-and-forget). Emit sites: bridge lifecycle/permission/
│                    exit, BaseBot+LoopbackBot prompt pipeline, JobManager
└── setup.ts       — interactive setup wizard (Telegram + Discord)
```

### Data flow

1. Input sources (Telegram, Discord, jobs, HTTP) enqueue prompts via `bot.enqueuePrompt()`
2. Queue is processed one at a time (ACP `session/prompt` is blocking)
3. Agent responses stream back via `session.nextUpdate()`
4. `bot._handleUpdate()` batches chunks and edits a single Telegram message
5. Permissions are forwarded as inline buttons (or auto-approved)

### A2A network (optional)

When `a2a.enabled`, the bridge doubles as an A2A peer: serves the agent card,
accepts `message/send` from approved peers into the prompt queue, and gives the
agent `list_remote_agents`/`send_message` MCP tools (injected via `session/new`
`mcpServers` — agents without MCP support don't see them). Invariant: **remote
A2A content never triggers bridge commands** — only operator entry points
(Telegram/Discord chats, /prompt, operator jobs) can run `/a2a`. Delegation
chains (`a2a.delegationChain`) propagate across agent-initiated delegations;
loops and chains ≥ maxDepth (3) are rejected. Hardening caps: prompt queue 100,
A2A bodies 1 MiB, pending joins 100.

### acp-tools MCP + sender identity (always on)

The bridge always injects a single `acp-tools` MCP server in `session/new`
`mcpServers` (not gated on a2a.enabled). Its tools hit a loopback HTTP API
(`src/bridge-api.ts`, 127.0.0.1, ephemeral port passed via `BRIDGE_API_URL`;
`REMINDERS_API_URL` still accepted for compat):

- `send_file({path, caption?, to?})` — delivers a file through the platform
  transport (TG `sendDocument`/`sendPhoto`, Discord `channel.send` files).
  `to` is a chat alias (`Telegram/Familia`) or omitted for the current
  chat. Paths are allowlist-validated (agent cwd + uploads dir + tmpdir +
  `tools.allowedPaths`), realpath-contained, capped at 45MB.
- `list_aliases()` — safe alias listing, never raw platform ids.
- `jobs({action,...})` — one tool for all scheduled work: `create`
  (`in`/`at`/`every`/`expr`/`manual`+`name`), `list`, `update`, `delete`,
  `run`, `toggle`. Replaces the old `reminder`/`cron` tools.

Every inbound user message is prefixed `[Platform/Chat] SenderName:`
(DM: `[Telegram] Name:`; group: `[Telegram/Familia] Santi:`) via
`src/identity.ts` — injected sources (job/http/a2a) get no
prefix. `src/aliases.ts` maps `Platform/Name` → chatId, fed on every user
message and persisted to `state.json` (`state.aliases`).

All scheduled work is a **job** in `state.json` (`state.jobs`): trigger
`{kind:"once",at}` | `{kind:"cron",expr}` | `{kind:"manual"}`, plus
`managed: "agent" | "operator"`. Once jobs are deleted on delivery —
undeliverable ones (no agent session/chat id) are kept and retried.
Agent jobs deliver with source `'agent-job'` — remote content that never
runs bridge commands; operator jobs (`/jobs` chat commands) deliver with
source `'job'` and keep operator authority. `jobs` tool mutations can
only touch `managed: "agent"` entries; operator jobs are listed
read-only. Agent-created jobs are capped (50) and manual jobs require a
`name` (that's how the operator triggers them). Absolute times without an
explicit zone require `config.timezone` — unset rejects them rather than
guessing the host zone. Job responses include `firesAtLocal` and `now`
rendered in `timezone` so the agent can resolve naive datetimes.
Agents without MCP capabilities get a
one-line warning at startup and no tools.

### Unified state + command surface

`.acp-connector/state.json` (versioned, atomic writes, `0600`) holds ALL
runtime state: `sessionId`, `aliases`, `jobs`, `network`. Legacy files
(`aliases.json`, `reminders.json`, `network.json`) and config fields
(`cron[]`, `routines[]`, `sessionId`) migrate on first boot — legacy
files become `*.migrated`, config fields are stripped. No new
per-feature state files.

Operator commands are noun-first namespaces: `/sessions`, `/settings`,
`/queue`, `/jobs`, `/time`, `/status`, `/stop` (sole alias), `/help`.
`/mode`+`/model` merged into `/settings` (synthetic `mode` option when the
agent exposes modes via `session/set_mode` only); `/cron`+`/routine`+
`/reminder`+`/run` merged into `/jobs`; `/new`+`/session`+`/delete`
merged into `/sessions`. Telegram registers `setMyCommands` for the `/`
menu.

### Session restore (default on)

`restoreLastSession` (default `true`) keeps `state.sessionId` in
`state.json` in sync with the active session: `AcpClient.onSessionIdChange`
fires on every session assignment (start, `/sessions new`,
`/sessions <n|id>`, `restart()`) and the bridge persists it via
`store.set('sessionId', id)`. Next startup resumes via
`session/resume`/`session/load`; agents without either capability, or a
resume that fails, fall back to `session/new` with a warning — never a
boot failure. `restoreLastSession: false` leaves session persistence off
entirely. Legacy `config.sessionId` migrates into state on first boot.

### Skills

Repo skills live in `.agents/skills/` — read the relevant one BEFORE working
in its area:

- `telegram-bot-api` — **mandatory** before touching Telegram streaming,
  drafts, typing, reactions, queue feedback or transport code. Official docs
  + measured platform facts + the feedback-surface taxonomy. Consult BEFORE
  designing, never after failing.
- `release-testing` — mandatory pre-release checklist.
- `transcription-updates` — evaluating audio-transcription releases.

### Key principles

- **Thin bridge**: no agent loop, no model provider, no tool ecosystem
- **Agent-agnostic**: no hardcoded agent references anywhere
- **Config is truth**: user config in `acp-connector.jsonc`; runtime state in `.acp-connector/state.json`
- **Serialized queue**: one prompt at a time, no concurrent prompts (cap 100)
- **Transport boundary**: all platform I/O goes through `PlatformTransport`
  (`src/transport/`) — expected failures return `Result<T>` tuples
  (classified `network`/`rate_limited`/`api`/`fatal`); bugs still throw.
  New connectors (Slack, …) implement ~6 methods against the same contract.

## Testing

- `pnpm test` — unit + fake-agent e2e (always on, must stay green)
- `pnpm test:matrix` — **real-agent matrix** (`test/e2e/agent-matrix/`):
  boots `devin acp`, `opencode acp`, `dsh acp`, `npx agy-acp` and runs the
  real command surface (`/sessions`, `/settings`, `/queue`, `/jobs`,
  `/time`, `/status`, `/help`, prompts, resume). Opt-in via `ACP_MATRIX=1`;
  agents without credentials run everything except prompt round-trips.
  **Mandatory before every release** — see
  `.agents/skills/release-testing/SKILL.md` for the full pre-release
  checklist (unit + e2e + matrix + targeted smoke).

## BEHAVIOR.md (auto-generated)

`BEHAVIOR.md` is generated from test results — never edit it by hand.

```bash
pnpm behavior   # runs tests with JSON reporter, then compiles BEHAVIOR.md
```

The pre-commit hook runs `pnpm behavior` automatically, so BEHAVIOR.md stays in sync with tests.

- Script: `scripts/compile-behavior.mjs`
- Test results: `.context/test-results.json` (gitignored)
- Trigger: any test change → BEHAVIOR.md regenerated on commit

## Testing with real agents

When implementing or modifying ACP protocol features, **always test against both Devin and OpenCode before implementing** — not after. This lets you learn what each agent actually supports, how it responds, and design the feature accordingly.

- **Devin** (`devin acp`): supports session modes (`bypass`, `accept-edits`, `smart`, `ask`, `plan`), session config options (`mode` + `model` via `session/set_config_option`), session list, session resume, session load, image content
- **OpenCode** (`opencode acp`): does NOT support `session/set_mode` (rejects it), but DOES expose `configOptions` (mode + model) and supports `session/set_config_option` — prefers the generic config-option path over set_mode; also supports session list, session resume, session close, session fork, image content, HTTP/SSE MCP
- **dsh** (`dsh acp`, DeepSeek Harness): no session modes; `configOptions` (`model`, `reasoning_effort`); session/list works; NO `session/resume`/`load` — resume attempts fall back to `session/new`; prompts route via the `acp` profile's configured provider — locally patched to OpenRouter (`~/.dsh/profiles/acp/cordis.patch.yml`), stock default `deepseek-official` needs `DEEPSEEK_API_KEY`
- **agy** (`npx agy-acp`, Antigravity): session modes (`default`, `accept-edits`, `plan`) + `configOptions` (`mode`, `model`, `reasoningEffort`); session list/resume; also advertises agent-level `/mode`, `/model`, `/plan`, `/effort`, `/skills` commands
- **Available commands**: Devin (~47: built-ins + skills) and OpenCode (~20) advertise `available_commands_update`; pi does not advertise commands. `/help` shows only bridge commands — agent commands are never listed there

This ensures features degrade gracefully when an agent doesn't support them. Non-fatal errors (e.g. unsupported session mode) should log a warning and continue, not crash the bridge.

**Regression policy (critical):** this is a published npm package consumed by real deployments (Telegram/Discord bots). Never ship a regression. Before every release, run the full checklist in `.agents/skills/release-testing/SKILL.md`:

1. Full suite green (`pnpm test`) + lint + typecheck — zero tolerance, no skipped tests
2. `pnpm test:matrix` — the real-agent matrix (devin/opencode/dsh/agy) covering the command surface, prompts and resume
2.5. `ACP_TURN_HARNESS=1 pnpm vitest run test/e2e/turn-harness` — the full-turn live harness (real agent + real Telegram API): mandatory when touching anything in the streaming/draft/update-consumption path
3. Targeted `AcpClient` smoke for surface the matrix doesn't cover (MCP tools, A2A, media, permissions) — mandatory flows: `session/new` (fresh), `session/load`/`session/resume` (existing sessionId — this is where 0.11.0 regressed: missing `mcpServers` rejected by devin acp), `session/prompt`, and any touched feature
4. Only then bump version, tag, and release

Available local ACP agents for validation: `devin acp`, `opencode acp`,
`dsh acp` (DeepSeek Harness — prompts need a working provider route: local OpenRouter patch or `DEEPSEEK_API_KEY`),
`npx agy-acp` (antigravity has no native ACP mode in agy 1.3.x — the adapter
wraps the binary), `npx pi-acp` (pi needs the adapter — plain `pi acp` doesn't
exist in pi ≥1.0; not currently installed). Verified with live A2A delegation: devin orchestrating
opencode, pi-acp and agy-acp peers.

### Procedure

1. Probe both agents with raw JSON-RPC to understand their capabilities and responses
2. Note what each agent supports vs rejects
3. Design the feature to handle both cases (supported and unsupported)
4. Implement with tests covering both paths
5. Validate the implementation against both agents again
