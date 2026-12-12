# Chat commands

← Back to [README](../README.md)

Both Telegram and Discord support these commands. The bridge intercepts them before forwarding to the agent.

## Task control

| Command | Description |
|---|---|
| `/stop` | Cancel the current task (sends `session/cancel` to the agent) |
| `/queue` | List pending prompts waiting in the queue |
| `/queue rm <n>` | Remove the pending prompt at position `n` |
| `/queue clear` | Remove all pending prompts |
| `/status` | Bridge version + uptime, agent state/mode, agent command, session ID (with title when the agent lists it), queue + jobs summary (next fire), last prompt error, and A2A peer counts when enabled |
| `/time` | Show the three clocks: host system zone, configured `timezone`, and UTC |

## Sessions

| Command | Description |
|---|---|
| `/sessions` | List available sessions as a numbered list — title + age (requires agent `session/list` capability) |
| `/sessions new` | Start a fresh session (clears accumulated context) |
| `/sessions <n>` | Switch to a session by its number in the last `/sessions` list |
| `/sessions <id>` | Switch to a session by literal id (full or unique prefix) |
| `/sessions rm <n\|id>` | Delete a session (requires agent `session/delete` capability) |

## Config

| Command | Description |
|---|---|
| `/settings` | List session config options reported by the agent (model, mode, thought level, etc.) |
| `/settings <id>` | Show the selectable values for an option, numbered |
| `/settings <id> <n>` | Set an option by picking a number from its list |
| `/settings <id> <value>` | Set an option via `session/set_config_option` (value ID, or `true`/`false` for boolean options) |

On Telegram, job fire times render as native **date-time entities** — each
user sees them localized in their own locale and timezone (tap to reveal the
exact instant), with the compact operator-timezone text as fallback where
entities can't render. Other platforms keep the plain operator-timezone text.

`/settings` is the single settings surface: agents that expose session modes only via `session/set_mode` (not as a config option) get a synthetic `mode` option automatically — a real `mode` config option always wins. There are no separate `/mode` or `/model` commands.

`/sessions new` and `/sessions <n|id>` are refused while the agent is busy — use `/stop` first. `/sessions` gracefully degrades with an error message if the agent doesn't support `session/list`. `/sessions rm` cannot delete the active session (use `/sessions new` first). `/settings` reports "No config options reported by the agent" if the agent exposes neither `configOptions` nor modes.

`/help` lists only the built-in bridge commands. Slash commands the agent advertises via `available_commands_update` are not shown in `/help`, but typing one forwards it to the agent verbatim (without the sender prefix) so the agent can parse it as a command. On Telegram they are also added to the `/` menu under the `acp_` namespace (`/acp_compact`), which is rewritten to `/compact` before it reaches the agent — the namespace keeps agent commands from colliding with bridge commands, and Telegram command names cannot carry a colon. Names Telegram cannot express (hyphens or other punctuation) are skipped for the menu; typing them still works. Commands the agent does not advertise travel as ordinary prompt text.

### Initial session mode

Set `sessionMode` in the config to apply a mode automatically when a session is created or loaded:

```jsonc
{
  "agentCmd": "devin acp",
  "sessionMode": "bypass"
}
```

This calls `session/set_mode` after `session/new`, `session/load`, or `session/resume`. The mode ID is agent-specific — Devin supports `accept-edits`, `smart`, `ask`, `plan`, and `bypass`. Other agents may expose different modes.

## Jobs

All scheduled and manual prompts — one namespace for what used to be cron, routines and reminders:

| Command | Description |
|---|---|
| `/jobs` | List all jobs — numbered, with type (⏰ once / 🔁 cron / ⚡ manual), owner (🤖 agent) and fire time |
| `/jobs add [as <name>] <when> <prompt>` | Create a job |
| `/jobs run <n\|name>` | Run a job now (manual jobs require this) |
| `/jobs <n\|name>` | Bare reference also runs the job (picker UX) |
| `/jobs toggle <n\|name>` | Pause/resume a job |
| `/jobs rm <n\|name>` | Delete a job (`delete`/`remove` aliases) |

`<when>` accepts:

| Form | Example | Creates |
|---|---|---|
| `in <dur>` / `in <n> <unit>` | `in 20m`, `in 2 hours` | once job |
| `every <dur>` | `every 1h`, `every 30m`, `every 1d` | recurring (compiled to cron; multi-day intervals like `3d` are rejected — cron day-of-month steps drift across months, use a raw cron expr) |
| natural/absolute | `friday 9am`, `2026-11-20 18:00`, `tomorrow 18hs` | once job (needs `timezone` or explicit offset) |
| 5-field cron | `0 9 * * 1-5` | recurring |
| `manual` | `as briefing manual summarize my day` | manual job — **requires `as <name>`** |

`as <name>` optionally prefixes any job type so you can reference it by name later. Numeric refs (`/jobs run 2`) resolve against the last `/jobs` listing (10-minute cache); names work anytime. Absolute times without an explicit zone resolve in `config.timezone` — check `/time` if you're unsure which clock you're on.

Operator jobs fire verbatim with operator authority. Agent-created jobs (🤖) are capped at 50 and fire as remote content — their prompts never run bridge commands.

## Execution

| Command | Description |
|---|---|
| `/start` | Introductory message — what the bridge does and where to go next. Tolerates deep-link parameters (`/start <param>`) and the `@botname` suffix; unused params are logged, never forwarded to the agent |
| `/help` | Full operator command list |

All operator commands are registered as **ephemeral** (`is_ephemeral`) — in
groups, the user's own command message is invisible to other members and
other bots. Combined with ephemeral output, neither side of an operator
interaction clutters the group. No effect in private chats.

Per Telegram's global-command guidance `/start` is an introduction,
`/help` carries the command list and `/settings` is the configuration
surface — all three global commands are supported as recommended.
`/settings` is the single settings surface; there is no `/config`
command (renamed in v0.32.x, no alias kept).

Any other message (including unknown `/commands`) is forwarded directly to the agent.

`/stop` cancels the in-progress prompt turn and clears the pending queue. The agent receives a `session/cancel` notification and should respond with a `cancelled` stop reason.
