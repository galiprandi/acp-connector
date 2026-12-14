---
name: telegram-bot-api
description: Mandatory reading before touching any Telegram streaming/draft/typing/reaction/feedback/transport code in acp-connector — official Bot API docs, verified platform behavior, rate limits and pitfalls. Guessing here cost us full debugging sessions (2026-12-13); the docs had every answer. Consult BEFORE designing, not after failing.
---

# Telegram Bot API — authoritative sources

**Rule: before modifying or implementing anything in the Telegram feedback
path (`src/transport/telegram.ts`, draft/typing/reaction/queue-feedback logic
in `src/base-bot.ts`, `src/bot.ts`), read the relevant official doc first.
Never invent platform behavior — verify it in the docs, then empirically
against the live API. Design decisions must start from what the platform
officially supports, not from what we wish it supported.**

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
   persistent feedback during streaming. Official guidance: use it only when a
   response "will take a noticeable amount of time to arrive".
6. **AI features for bots (MTProto-level streaming docs)** — https://core.telegram.org/api/bots/ai
   The rate limits and draft lifecycle semantics live HERE, not in the Bot API
   method pages. Mandatory before touching frame pacing.
7. **Reference streaming-chatbot recipe** — https://telegram-bot-api.info/recipes/telegram-ai-chatbot.html
   Canonical end-to-end pattern (typing → empty draft → framed streaming →
   final sendMessage), including throttling rationale.
8. **Streaming replies (features doc)** — https://core.telegram.org/bots/features
   Official framing: drafts exist so the user doesn't wait for the complete
   message; Thinking…/thinking blocks are *presentation*, never a transcript of
   model reasoning; user-initiated Stop via `MessageGenerationStopped`.
9. **`setMessageReaction`** — https://core.telegram.org/bots/api/methods/setmessagereaction.md
   + **`ReactionTypeEmoji`** — https://core.telegram.org/bots/api/types/reactiontypeemoji.md
   The ONLY persistent feedback surface for messages that are not being
   actively processed. Strictly closed emoji set — read before choosing one.
10. **Bot guidelines** — https://core.telegram.org/bots/guidelines
    §1.1 Speed: Telegram's core design premise is fast bots. Long serialized
    processing (agent queues) is NOT a case the platform designs for — no
    official queue-UX pattern exists; we compose one from the surfaces above.
11. **Bot API index** — https://core.telegram.org/bots/api
    The full method/type catalog. Ephemeral Messages section, Paid Broadcasts,
    updating-message methods family.
12. **Formatting options** — https://core.telegram.org/bots/api/formatting.md
    MarkdownV2/HTML entity rules incl. date-time entities and expandable
    blockquotes. Read before hand-building any formatted output.
13. **Bots FAQ** — https://core.telegram.org/bots/faq.md
    The canonical rate-limit numbers (per-chat, per-group, broadcast),
    privacy-mode rules for groups, webhook vs polling.

## The three feedback surfaces — what each is officially FOR

This taxonomy is the foundation of every feedback decision. Do not fight it:

| Surface | Persistence | Official semantics | Use in the bridge |
|---|---|---|---|
| `sendChatAction` (typing) | ≤5s, auto-cleared by any bot message/draft activity | "something is happening right now" — pre-draft gap, short waits | transient states: pre-turn start, transcription, silent tool stretches |
| Draft (plain/rich) | ephemeral, ~30s after last update | active generation streaming; Thinking… placeholder for silence | the turn's primary feedback while the agent works |
| Reactions | persistent on the user's own message | no official semantics — compose freely within the closed emoji set | the ONLY way to mark queued/not-yet-processing items |

**Key consequence**: a queued message cannot have a draft (nothing is
generating) and typing for it would be a lie (nothing is processing). The
reaction slot on the user's own message is the only honest persistent
signal. Telegram prescribes nothing here — this composition is the correct
reading of the official surfaces.

## Reactions — verified facts (measured 2026-12-13)

- The allowed emoji set is CLOSED and enforced server-side: 73 emoji listed
  in `ReactionTypeEmoji`. Anything outside it → `400 REACTION_INVALID`.
- **Empirically rejected** (despite community frameworks using them in docs):
  ⏳ ⌛ ✅ ❌ ⚠️ 📥 🔄 ⏰. Frameworks like PraisonAI document status-reaction
  state machines with these — they are broken in production. Never copy
  emoji choices from third-party docs; test against the live API first.
- Useful valid ones: 👀 (seen/ack — community-standard acknowledge), 🤔
  (thinking/processing), ✍ (writing), 😴 (idle/waiting), 👍 👎 🔥 ⚡ 🤝 👨‍💻.
- One reaction per bot per message; re-setting REPLACES it — a state machine
  in a single slot is possible (ack → processing → done).
- Empty `reaction: []` clears the bot's reaction.
- Fails silently in channels where the bot can't react; reactions on service
  messages rejected. Always fire-and-forget with `.catch()` — reaction
  failure must never break a turn.
- Bot reactions do NOT generate `message_reaction` updates back to the bot.

## Verified platform facts — drafts & streaming (measured 2026-12-13)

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

## Typing indicator — measured behavior

- All 11 chat actions accepted (typing, upload_photo, record_video,
  upload_video, record_voice, upload_voice, upload_document, choose_sticker,
  find_location, record_video_note, upload_video_note) — clients render
  distinct labels per action; consider `upload_document`/`record_voice` when
  the agent produces files or processes voice, instead of generic typing.
- Expires ≤5s unless re-sent; the loop runs every 3s.
- **Draft updates and messages clear it server-side** — during active
  streaming it flickers uselessly. Don't fight this: yield typing to frames,
  let it own the silent stretches (design implemented 2026-12-13).
- Empirically inconsistent across clients when competing with drafts —
  it is best-effort redundancy, never the primary feedback. The bubble is.

## End-of-turn / lifecycle rules

- ALWAYS finalize: every exit path (done, error, cancel, timeout) persists a
  real message or deliberately drops — a turn ending on a draft leaves the
  user with nothing after 30s.
- Drafts are private-chat only; groups/channels reject them — degrade to
  classic send/edit streaming.
- `skip_entity_detection`, `is_rtl`, media embedding exist in InputRichMessage
  — check before reinventing formatting hacks.

## Queue/busy feedback — design space (officially unconstrained)

Telegram offers no queue-UX pattern; these are the honest options, in order
of alignment with platform semantics:

1. **Reaction on the queued user message** — the only persistent, honest,
   noiseless surface. DECISION (2026-12-13, validated visually with the
   user): **👀 = queued** ("seen, wait your turn" — single-purpose, the
   consistency itself teaches the meaning), **✍ = transcribing voice**
   (literally writing speech down), **no processing reaction** — the
   reaction clears exactly when the turn starts because draft+typing take
   over with far richer live feedback. 😴/⏳-style "waiting" emoji either
   don't exist in the valid set or read as "bot asleep/hung". Discord
   is free-form: keeps ⏳ for queued.
2. **Nothing else official exists** — no "position in queue" primitive, no
   progress API for non-active items. Extra text messages ("you are 2nd in
   line") are noise the guidelines implicitly discourage (§1.1 speed,
   minimal chatter) and they also consume the shared rate budget.
3. `/queue` command for operator inspection already exists — that's the
   escape hatch, not the primary UX.

## Deep-read facts (full API pass, 2026-12-13)

### Rate limits — the complete official picture
- **Per chat**: ~1 message/second sustained; short bursts tolerated, then 429
  (FAQ). Consistent with the streaming frame guidance (~0.8-1s/frame).
- **Per group**: max **20 messages/minute** — far stricter. Classic send/edit
  streaming in groups must throttle hard; long agent turns in groups are the
  stress case.
- **Broadcast**: 30 msg/s free across all users (1000/s paid) — irrelevant for
  single-operator bots, noted for completeness.

### Ephemeral messages (Bot API 10.2+) — spec constraints
- Non-admin bots can send ephemeral replies only within **15 seconds** of the
  triggering action, and only to the exact client app that triggered it.
  Chat-admin bots can send them anytime, to any non-bot member.
- Delivery is **never guaranteed** (user offline → may be silently lost) —
  ephemeral is best-effort UX sugar, never the only copy of anything important.
- Editing an ephemeral requires the dedicated `editEphemeralMessageText/Media/
  Caption/ReplyMarkup` family — regular `editMessageText` is a separate surface.
- `BotCommand.is_ephemeral` hides the user's own command message in groups.
  VERIFIED live (2026-12-13): accepted and persisted by setMyCommands.
  IMPLEMENTED: all 8 operator commands register ephemeral — no effect in
  private chats, invisible administration in groups.
- IMPLEMENTED (2026-12-13): the transport tracks ephemeral sends in a small
  FIFO registry (`chatId:messageId` → receiver) and routes edits through
  `editEphemeralMessageText` — verified against the spec, not yet probed in a
  live group (needs a test group; private-chat ephemeral sends are rejected
  with BOT_NOT_ADMIN, confirming the admin/15s-window rule empirically).
  The 15s window remains a design constraint, not code: ephemeral is only
  ever used for operator command output, never agent responses.

### Message lifecycle
- Updates are retained server-side max **24 hours** — a bridge down longer
  silently loses user messages. Operational fact: restarts are safe, long
  outages are not.
- `deleteMessageReaction(s)` removes OTHER users' reactions (admin) — own
  reactions are cleared with `setMessageReaction` + empty array.

### Formatting — underused official entities
- **Date-time entities**: `![text](tg://time?unix=TS&format=r)` (MarkdownV2) or
  `<tg-time unix="TS" format="r">` (HTML) render in the USER's locale and
  timezone — formats: `r` relative ("in 2 hours"), `w` weekday, `d/D` date,
  `t/T` time. VERIFIED live in rich markdown (2026-12-13): accepted and
  rendered by sendRichMessage. IMPLEMENTED for /jobs next-fire via
  `platformTimeRenderer` — telegram only, plain fallback elsewhere.
- `expandable_blockquote` (MarkdownV2/HTML): native collapsible quote — cheap
  alternative to rich blocks for long auxiliary output.
- Legacy `Markdown` parse mode has no underline/strike/spoiler/quotes — dead
  end, never extend it.
- tg://user?id= mention links work only inside inline links/keyboard buttons.

## How to verify new behavior

Empirical probes against the live API are cheap and definitive — drafts are
ephemeral, so testing leaves no residue in the chat:

```bash
curl -X POST "https://api.telegram.org/bot$TOKEN/sendRichMessageDraft" \
  -H 'content-type: application/json' \
  -d '{"chat_id":CHAT,"draft_id":99999,"rich_message":{...}}'

# reactions probe pattern:
curl -X POST "https://api.telegram.org/bot$TOKEN/setMessageReaction" \
  -H 'content-type: application/json' \
  -d '{"chat_id":CHAT,"message_id":MID,"reaction":[{"type":"emoji","emoji":"👀"}]}'
```

Measure first, then implement. Record new measured facts in this file.

## Rich-message widgets — live rendering validation (2026-12-14)

User-facing validation of every rich-message widget, sent via the live API
and visually confirmed on a real Android client. Veredict:

RENDER CORRECTLY in rich messages (all verified visually):
details (collapsible, tap-expands), expandable blockquote, spoiler (shows
as shimmering pixels — users may think it is broken, one tap reveals),
collage grid, slideshow carousel, embedded map, embedded buttons (url +
copy_text + success/danger/primary styles), checklists (- [x]), native
tables, pull quotes (aside+cite), media with caption/cite, inline documents
(tg-document), LaTeX math, footnotes, in-message anchor navigation,
custom emoji, inline user mentions, tel: links (native dialer options).

DO NOT RENDER / BROKEN today:
- tg-time in RICH messages: server parses the entity perfectly
  (date_time with unix+format confirmed in API response) but the client
  shows only the fallback text. In CLASSIC messages (parse_mode=HTML) it
  renders localized beautifully ("domingo, 13.12.26 a las 22:42").
  Rule: write the fallback as the nicely formatted date — readable today,
  auto-upgrades when clients catch up.
- tg-time without format= (or empty): REJECTED with
  RICH_MESSAGE_PHOTO_URL_INVALID despite the doc claiming empty is valid —
  the parameter is required de facto.
- mailto: links are inert on tap (at least some clients) — write emails
  as plain text.
- callback_data buttons render but nothing routes the tap back to the
  agent yet (bridge feature pending) — they spin forever if pressed.

STREAMING + WIDGET MARKUP interaction (critical, probed 2026-12-14):
- While the agent types a widget tag (<details>, <tg-collage>...), frames
  whose tail holds open tags with incomplete content are REJECTED with
  RICH_MESSAGE_CONTENT_REQUIRED. Frames with the tag further along pass.
- IMPLEMENTED: those frames are dropped as transient (streak-capped at 8,
  then degrade) — the next frame carries more text and passes, so the
  draft survives widget composition.
- The final message already falls back to classic plain text on parse
  errors — unbalanced terminal markup can never lose content.

AGENT-FACING: all of the above powers the telegram_ui MCP tool
(src/telegram-ui-guide.ts) — injected only when a Telegram platform is
configured. When validating new widgets, probe the same way: send via
live API, confirm visually, record the verdict here BEFORE teaching it.
