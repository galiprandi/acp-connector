# Troubleshooting

← Back to [README](../README.md)

## `Conflict: terminated by other getUpdates request`

Another bot instance is running with the same token. Kill it:

```bash
pkill -f acp-connector
```

## Agent doesn't respond

1. Check that `agentCmd` launches your agent correctly: run it manually
2. Check the bridge console for errors
3. Ensure your chat ID is in `allowedChatIds`

## The draft disappears mid-turn (Telegram private chats)

Drafts are ephemeral by design: Telegram discards them if the bot stops
updating them. The bridge heartbeats the draft every 20s, so a disappearing
draft means draft updates are failing. Since v0.28.1 these failures are
logged — check the bridge console for `draft … failed` warnings. Known causes:

- **`RICH_MESSAGE_EMPTY`** — fixed in v0.28.1 (upgrade); the heartbeat was
  sending empty rich blocks during silent stretches
- Long agent silence with no updates at all is normal on hard tasks — the
  "Thinking…" placeholder should persist through it

## No thinking/tools visible during the turn

1. Drafts require a **private** chat — groups and Discord stream via message
   edits and only show a compact preview
2. The agent must actually emit those updates; not every agent/model reasons
   visibly or reports tool calls the same way. Check
   [docs/protocol.md](protocol.md) for per-agent capabilities
3. `showThoughts`/`showTools`/`showPlan`/`nativeDrafts` must not be disabled
   in config (all default to `true`)

## `Session not found` after switching agents

Sessions belong to the agent that created them. When you change `agentCmd`
(or the agent implementation underneath), the previous session cannot resume
— the bridge logs a warning and starts a fresh session automatically. This is
expected, not an error.

## pm2/npx deployments: `ERR_MODULE_NOT_FOUND` after upgrade

Never delete the npx cache (`~/.npm/_npx/`) while bots are running: concurrent
npx processes regenerate it into a corrupted partial state and every bot
crash-loops. Correct procedure:

1. Stop the bots (`pm2 stop …`)
2. Delete the cache
3. Pre-populate once with the exact invocation the bots use
   (`npx --yes acp-connector --version`) and verify it completes
4. Start one bot, confirm it stays up, then start the rest

## MCP servers not loading

If you configured `sessionConfigPath`, verify the file exists and is valid JSONC. The bridge logs errors reading it but doesn't crash.

## Telegram rate limits

The bridge batches stream updates (800ms) to stay well under rate limits. If
you still hit them on Discord/groups, disable streaming (`"streaming": false`)
to send one message per response instead — private Telegram chats are
unaffected because drafts don't create messages.
