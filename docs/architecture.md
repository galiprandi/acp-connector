# Architecture

← Back to [README](../README.md)

## How it works

```
┌──────────┐     ┌─────────────────┐     ┌─────────────┐
│ Telegram │────▶│                 │     │             │
│          │     │  acp-connector  │────▶│  ACP Agent  │
│  (you)   │◀────│   (bridge)      │     │ (any agent) │
│          │     │                 │◀────│             │
└──────────┘     └─────────────────┘     └─────────────┘
                          ▲
                          │
                 ┌────────┴────────┐
                 │                 │
            ┌────┴────┐      ┌─────┴───┐
            │  Cron   │      │  HTTP   │
            │ (jobs)  │      │  (API)  │
            └─────────┘      └─────────┘
```

1. **Telegram** messages are validated against an allowlist and enqueued
2. **Cron** jobs inject prompts on a schedule into the same queue
3. **HTTP** `POST /prompt` injects prompts programmatically into the same queue
4. The bridge processes the queue **one prompt at a time** (ACP is blocking)
5. Agent responses **stream back live**: Telegram private chats use native ephemeral drafts (`sendMessageDraft`/`sendRichMessageDraft` — instant "Thinking…", collapsible thought/tool/plan sections, clean final message), while groups and Discord stream via message edits. The update stream is drained concurrently with the in-flight `session/prompt` (which only resolves at turn end), so mid-turn content reaches the chat in real time
6. **Permissions** are forwarded as inline buttons (or auto-approved)

Note: ephemeral output (group command replies) is a separate editing
surface in the Bot API — the transport tracks ephemeral sends and edits
them through `editEphemeralMessageText` with the receiver's user id;
regular `editMessageText` cannot touch them. Ephemeral delivery is
best-effort by spec (15s window for non-admin bots, no delivery guarantee
when offline), so it is only ever used for operator command output, never
for agent responses.

When a prompt arrives while the bot is busy, the bridge reacts to the user's message with a queued indicator (👀 on Telegram, ⏳ on Discord) and clears it once the prompt starts processing.

Replying to a message (Telegram `reply_to_message`, Discord `msg.reference`) injects the quoted text as context: the prompt is forwarded as `[in reply to @user: "quoted text"] your prompt`, truncated at 300 chars. Works on both text and media captions.

## Permissions

ACP agents may request permission before executing certain actions (file writes, shell commands, etc.). The bridge handles this in two ways:

1. **Auto-approve**: If your `agentCmd` includes `dangerous`, `bypass`, or `yolo`, all permissions are auto-approved silently.
2. **Inline buttons**: Otherwise, the permission request is forwarded to Telegram/Discord with "Allow" / "Deny" buttons. Tap to approve or deny.

**Who can tap the buttons:** private chats and DMs always work — they have a single human member. Inside group chats / guild channels, only users listed in `platforms.telegram.allowedUserIds` / `platforms.discord.allowedUserIds` can approve permissions or use the reconnect button; everyone else gets a "Not authorized" notice. If the list is empty, **nobody** in a group can approve permissions — configure it if you use groups:

```jsonc
{
  "platforms": {
    "telegram": { "token": "...", "allowedChatIds": [123], "allowedUserIds": [456] }
  }
}
```

Find your Telegram user ID via [@userinfobot](https://t.me/userinfobot); Discord user IDs are under *User Settings → Advanced → Developer Mode* (right-click a user → Copy User ID).

## Session persistence

By default (`restoreLastSession: true`) the bridge **automatically resumes your last session across restarts**: every time the active session changes — startup, `/sessions new`, `/sessions <n|id>`, agent restart — the bridge writes the session id to `state.sessionId` in `.acp-connector/state.json`, and on the next start it calls `session/resume` or `session/load` (depending on agent capabilities).

If the stored session can't be resumed (deleted, expired, or the agent doesn't support resume/load — or doesn't support resume at all), the bridge logs a warning and starts a fresh session — it never fails to boot because of this.

Set `"restoreLastSession": false` to opt out: nothing is persisted and every start creates a fresh session. (The deprecated `sessionId` config field is honored once during migration, then stripped.)

```jsonc
{
  "restoreLastSession": false // default: true
}
```

## Status feedback

- **Typing indicator**: while the agent works on a prompt, the bridge sends a `typing` chat action every ~4s (Telegram `sendChatAction`, Discord `sendTyping`) — visible even when `showThoughts`/`showTools` are off.
- **Long messages**: replies that exceed the platform limit (4096 chars on Telegram, 2000 on Discord) are split into multiple messages at paragraph → line → word boundaries (hard cuts only when no boundary fits). Continuation parts are sent as replies to the first part so they read as a single message.
- **Agent crash detection**: if the agent process exits unexpectedly, all allowed chats get a notification with a **🔄 Reconnect** inline button. Tapping it re-spawns `agentCmd` and resumes the previous session when possible (via `session/resume`/`session/load`), falling back to a fresh session if resume fails.

## Runtime files

- `.acp-connector/state.json` — **all** runtime state (gitignored, `0600`):
  active session id, chat aliases, jobs, A2A peers/statuses, seen task ids.
  Config is intent; this file is reality. On first boot after upgrading,
  legacy `aliases.json`/`reminders.json`/`network.json` and the config's
  `cron`/`routines`/`sessionId` fields migrate into it automatically
  (legacy files become `*.migrated`).

### Agent-facing UI guide (`telegram_ui`)

When a Telegram platform is configured, the acp-tools MCP server registers
`telegram_ui` — a pull-knowledge tool whose trigger-rich description
teaches the agent to author for Telegram's native rich-message widgets
(tables, collapsible details, expandable quotes, collages, slideshows,
embedded buttons, localized dates, maps). Call pattern: no topic → widget
index; with topic → copy-pasteable syntax + verified platform gotchas.
Content lives in `src/telegram-ui-guide.ts`; platform availability is
injected via `BRIDGE_PLATFORMS` in the MCP env. Partial widget markup
mid-stream (open tags with incomplete content) is rejected by the API
with `RICH_MESSAGE_CONTENT_REQUIRED` — those frames are dropped as
transient (streak-capped at 8, then degrade) instead of killing the draft,
since the next frame carries more text and passes.

