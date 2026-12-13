# Testing

← Back to [README](../README.md)

- **Unit + fake-agent e2e**: `pnpm test` ([Vitest](https://vitest.dev/)) — always on, must stay green.
- **Coverage**: `pnpm test:coverage`.
- **Telegram live-API contract**: `TG_CONTRACT_TOKEN=<bot token> TG_CONTRACT_CHAT=<chat id> npx vitest run test/e2e/telegram-contract` exercises the real production transport against the real Telegram API (empty drafts, rich draft composition). Drafts are ephemeral — the test leaves no residue in the chat. Opt-in, never in CI.
- **Real-agent matrix**: `ACP_MATRIX=1 pnpm test:matrix` boots `devin acp`, `opencode acp`, `dsh acp` and `npx agy-acp` and runs the actual `/sessions`, `/settings`, `/jobs`, `/time`, `/status`, `/help` command surface plus prompt round-trips and session resume against each — capability differences are asserted per agent. Filter with `ACP_MATRIX_AGENTS=devin,opencode`.
- **Pre-release checklist**: see `.agents/skills/release-testing/SKILL.md` for the mandatory checklist (unit + e2e + matrix + targeted `AcpClient` smoke).

## BEHAVIOR.md

`BEHAVIOR.md` is generated from test results — never edit it by hand:

```bash
pnpm behavior   # runs tests with JSON reporter, then compiles BEHAVIOR.md
```

The pre-commit hook runs `pnpm behavior` automatically, so BEHAVIOR.md stays in sync with tests.

## Full-turn live harness (`test/e2e/turn-harness/`)

The definitive pre-release smoke: a whole production turn with **real everything** — real agent process (`devin acp` by default), real `BridgeBot`, real Telegram transport, real Telegram API. It exists because unit tests mock the transport and the matrix mocks Telegram; the v0.28.x streaming regression (updates consumed in a terminal burst, drafts never showing content) lived exactly in that untested seam.

Opt-in, never in CI:

```bash
ACP_TURN_HARNESS=1 pnpm vitest run test/e2e/turn-harness
```

Credentials resolve like the contract smoke (`TG_CONTRACT_TOKEN`/`TG_CONTRACT_CHAT` or `/tmp/tg-token` + `/tmp/tg-chat`); override the agent with `TURN_AGENT_CMD`. Use a dedicated test bot token. The harness never polls, so a production bot sharing the token is not disturbed; the only chat residue is the final answer message.

It asserts the exact regressions it was born from:

1. session updates flow **before** the turn ends — first content update must lead turn end by >2s (the terminal-burst bug measures ~0ms)
2. rich draft content reaches Telegram mid-turn
3. zero draft API errors during the whole turn
4. the final message is delivered

The run prints a full timestamped timeline of updates, draft sends and API outcomes — keep it as evidence when validating a release.
