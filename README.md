# acp-connector

> Talk to your coding agent from Telegram or Discord — from your phone, tablet, or laptop, wherever you are.

<div align="center">
  <p>
    <a href="https://www.npmjs.com/package/acp-connector">
      <img src="https://img.shields.io/npm/v/acp-connector?style=for-the-badge&logo=npm&color=CB3837" alt="NPM Version"/>
    </a>
    <a href="https://github.com/galiprandi/acp-connector/actions">
      <img src="https://img.shields.io/github/actions/workflow/status/galiprandi/acp-connector/ci.yml?style=for-the-badge&logo=githubactions&color=2088FF" alt="CI Status"/>
    </a>
    <a href="https://github.com/galiprandi/acp-connector/blob/main/LICENSE">
      <img src="https://img.shields.io/npm/l/acp-connector?style=for-the-badge&color=blue" alt="License"/>
    </a>
  </p>
</div>

**acp-connector** is a thin, self-hosted bridge: it launches any [ACP](https://agentclientprotocol.com/) coding agent (Devin, Claude Code, Codex, OpenCode, pi, Antigravity) on your machine and connects it to a Telegram or Discord bot you control. Your messages go in, the agent's work streams back live — and when the answer is ready, all the process noise disappears, leaving one clean message.

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/assets/streaming-thinking.jpg" alt="Telegram draft showing the typing placeholder while the agent works"/></td>
    <td width="50%" align="center"><img src="docs/assets/streaming-live.jpg" alt="Telegram draft streaming the agent's live reasoning mid-task"/></td>
  </tr>
  <tr>
    <td align="center"><sub>Instant feedback while the agent starts working</sub></td>
    <td align="center"><sub>Live reasoning streaming into the same ephemeral draft</sub></td>
  </tr>
</table>

## ✨ Why acp-connector

- 🤖 **Any ACP agent** — Devin, Claude Code, Codex, OpenCode, pi, Antigravity: if it speaks [ACP](https://agentclientprotocol.com/), it works. Swap agents by editing one config line; sessions, commands and capabilities adapt automatically
- 🌊 **Native streaming drafts** — in Telegram private chats, responses stream into an ephemeral draft: instant feedback, live reasoning (🧠), tool activity and plan as they happen, a native Stop button — and a clean final message. The process never pollutes your chat history
- 💬 **Telegram + Discord** — one config, both platforms; media and voice-note transcription included; headless mode for containers and test rigs
- 🛠 **Agent-facing tools** — the bridge injects an `acp-tools` MCP server into every session: your agent can deliver files to chats, resolve chat aliases, and schedule its own work
- ⏰ **Unified jobs** — one-shot reminders, recurring schedules and named manual jobs, persisted and late-delivery safe
- 🤝 **A2A agent network** *(optional)* — your agent discovers and delegates to other agents on your LAN or beyond
- 🔐 **Self-hosted and private** — runs on your hardware; tokens and chats never leave your control

## 🚀 Quick start

```bash
# 1. Create a Telegram bot via @BotFather and copy the token
# 2. Run the setup wizard
npx acp-connector setup

# 3. Start the bridge
npx acp-connector
```

Send a message to your bot on Telegram. Your agent answers. That's it.

The wizard writes a minimal `acp-connector.jsonc`:

```jsonc
{
  "agentCmd": "devin acp",
  "platforms": {
    "telegram": { "token": "123:abc", "allowedChatIds": [123456789] }
  }
}
```

Prefer a global install (`npm install -g acp-connector`), a container image, systemd/pm2 units, or the single-file `assistant-setup` wizard? See [docs/deployment.md](docs/deployment.md). Every config field is documented in [docs/configuration.md](docs/configuration.md) and [`acp-connector.example.jsonc`](acp-connector.example.jsonc).

## 💬 Commands

Control everything from the chat itself — no need to SSH into the host:

| Command | Description |
|---|---|
| `/stop` | Cancel the current task and clear the pending queue |
| `/queue` | List pending prompts (`/queue rm <n>`, `/queue clear`) |
| `/status` | Bridge/agent/session/queue/jobs status summary |
| `/sessions` | List/switch/delete agent sessions (`new`, `<n\|id>`, `rm`) |
| `/settings` | List/set agent config options (model, mode, thought level) |
| `/jobs` | List/add/run/toggle/remove scheduled and manual jobs |
| `/time` | Show host zone, configured `timezone`, and UTC |
| `/a2a` | A2A network status, pairing and peer management |
| `/start`, `/help` | Welcome message with command list |

Anything else — including unknown `/commands` — goes straight to the agent. Full syntax in [docs/commands.md](docs/commands.md).

## 📚 Documentation

- [Configuration reference](docs/configuration.md) — every `acp-connector.jsonc` field, HTTP API, media, voice transcription, MCP servers, jobs model, security knobs and deprecated fields.
- [Chat commands](docs/commands.md) — full `/sessions`, `/settings`, `/queue`, `/jobs`, `/time`, `/status`, `/stop`, `/help` syntax, `<when>` forms and timezone rules.
- [Architecture](docs/architecture.md) — data flow, serialized queue, native streaming drafts, permissions, session persistence, `state.json` migration.
- [acp-tools MCP](docs/acp-tools.md) — `send_file`, `list_aliases`, `jobs` agent tools, sender-identity prefixes and chat aliases.
- [A2A agent network](docs/a2a.md) — peer discovery, double opt-in pairing, HMAC peer auth, registry role, headless mode.
- [Protocol support matrix](docs/protocol.md) — supported agents and the ACP/A2A feature matrices.
- [Deployment](docs/deployment.md) — `assistant-setup` wizard, container image, systemd/pm2, headless mode.
- [Testing](docs/testing.md) — unit + fake-agent e2e, `BEHAVIOR.md`, the real-agent matrix (`ACP_MATRIX=1`), live Telegram API contract smoke.
- [Event webhooks](docs/webhooks.md) — outbound `webhooks[]` config, event catalog, payload shape and HMAC signature.
- [Troubleshooting](docs/troubleshooting.md) — common errors, MCP loading, Telegram rate limits.

## 🤝 Contributing

Contributions welcome. See [AGENTS.md](AGENTS.md) for development setup, commit conventions, and the release process — and `pnpm test` / `pnpm lint` before opening a PR.

## 📄 License

[MIT](LICENSE) — use it, fork it, ship your own agent bot.
