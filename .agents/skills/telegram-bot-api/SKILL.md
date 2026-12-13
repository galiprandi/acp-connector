---
name: telegram-bot-api
description: Mandatory reading before touching any Telegram streaming/draft/typing/transport code in acp-connector — official Bot API docs, verified platform behavior, rate limits and pitfalls. Guessing here cost us a full debugging session (2026-12-13); the docs had every answer.
---

# Telegram Bot API — authoritative sources

**Rule: before modifying or implementing anything in the Telegram streaming
path (`src/transport/telegram.ts`, draft/typing logic in `src/base-bot.ts`,
`src/bot.ts`), read the relevant official doc first. Never invent platform
behavior — verify it in the docs, then empirically against the live API.**

The Telegram Bot API evolves fast (drafts arrived in Bot API 10.x, late
2026). Training-data knowledge of it is stale or nonexistent. Every hour
spent guessing at platform behavior is wasted; the docs are precise.

## Required reading (in order of relevance)

1. **`sendMessageDraft`** — https://core.telegram.org/bots/api/methods/sendmessagedraft.md
   Plain-text streaming draft. Ephemeral 30-second preview; empty text renders
   the native "Thinking…" placeholder; `can_stop` gives the user a Stop button
   (update `stopped_message_generation`).
2. **`sendRichMessageDraft`** — https://core.telegram.org/bots/api/methods/sendrichmessagedraft.md
   Rich-block variant (thinking/details sections + markdown body).
3. **`InputRichMessage`** — https://core.telegram.org/bots/api/types/inputrichmessage.md
   Content model. NOTE: spec says exactly one of html/markdown/blocks, but
   empirically `blocks` + `markdown` together are accepted and both render —
   verified live 2026-12-13. Trust measurements over the doc when they conflict,
   but measure first.
4. **Rich message formatting + limits** — https://core.telegram.org/bots/api/rich-messages.md
   Headings/tables/collapsible blocks; limits: 32768 chars, 500 blocks, 16
   nesting levels, 50 media, 20 table columns.
5. **`sendChatAction`** — https://core.telegram.org/bots/api/methods/sendchataction.md
   Typing indicator: lasts ≤5s, cleared when a message arrives. By platform
   design it covers only the pre-draft gap — it is NOT meant to run as
   persistent feedback during streaming.
6. **AI features for bots (MTProto-level streaming docs)** — https://core.telegram.org/api/bots/ai
   The rate limits and draft lifecycle semantics live HERE, not in the Bot API
   method pages. Mandatory before touching frame pacing.
7. **Reference streaming-chatbot recipe** — https://telegram-bot-api.info/recipes/telegram-ai-chatbot.html
   Canonical end-to-end pattern (typing → empty draft → framed streaming →
   final sendMessage), including throttling rationale.

## Verified platform facts (measured against the live API, 2026-12-13)

- **Rate budget is SHARED**: max 20 calls/5s and 40 calls/30s per chat, and
  `sendChatAction` counts against the same budget as draft updates (MTProto
  docs). Sustained streaming is ~1.3 frames/s — one frame every ~0.8-1s max.
  Typing must never compete with frames; the bridge skips typing while draft
  frames flowed in the last 3s.
- **On 429 drop frames, don't queue/retry them** — the next frame supersedes.
  Retrying deepens the flood. Transport uses `dropOnRateLimited`; transient
  frame failures (network/rate_limited) never degrade the draft.
- **Draft expiry**: 30s after the LAST update. Heartbeat every 15s
  (`_startDraftHeartbeat`) keeps it alive through silent tool stretches.
- **`RICH_MESSAGE_EMPTY` triggers**: empty `blocks: []` array is rejected even
  with valid markdown (the key must be absent, not empty); whitespace-only
  markdown is rejected; `blocks` with real content needs no markdown.
- **A real message from the bot kills the draft instantly** — the end-of-turn
  transition is seamless by design IF the final message sends fast.
- **`text` in plain drafts is the whole text so far** (0-4096 chars), never a
  delta. Rich markdown goes up to 32768.
- **One `draft_id` per answer** — same id animates in place; new id replaces.
- Plain empty draft (`text: ''`) is valid and shows "Thinking…".

## End-of-turn / lifecycle rules

- ALWAYS finalize: every exit path (done, error, cancel, timeout) persists a
  real message or deliberately drops — a turn ending on a draft leaves the
  user with nothing after 30s.
- Drafts are private-chat only; groups/channels reject them — degrade to
  classic send/edit streaming.
- `skip_entity_detection`, `is_rtl`, media embedding exist in InputRichMessage
  — check before reinventing formatting hacks.

## How to verify new behavior

Empirical probes against the live API are cheap and definitive — drafts are
ephemeral, so testing leaves no residue in the chat:

```bash
curl -X POST "https://api.telegram.org/bot$TOKEN/sendRichMessageDraft" \
  -H 'content-type: application/json' \
  -d '{"chat_id":CHAT,"draft_id":99999,"rich_message":{...}}'
```

Measure first, then implement. Record new measured facts in this file.
