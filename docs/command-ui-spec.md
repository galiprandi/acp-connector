# Command UI spec · Telegram rendering

Design contract for the slash-command surface, mobile-first. Validated
iteratively in the real Telegram client against live `devin acp` data (122
models, 5 modes, 5 thinking levels) through multiple rounds of operator
feedback. Nothing here is implemented yet.

---

## 1. Design principles

1. **One thumb, one glance.** Scannable without scrolling on a 360px screen.
2. **One line per item.** No indentation, no leading markers. Numbers
   already align rows; anything before the number is redundant width.
3. **Lists are never capped.** The user finds the row, remembers the
   number, types it (operator decision). Long lists chunk across multiple
   Telegram messages at the 4096-char limit, continuations threaded as
   replies. Filtering exists to shorten, not to page.
4. **No truncation of selection data.** Names render in full · truncated
   Fusion rows are indistinguishable from each other, which defeats the
   list. Wrapping is the lesser evil. Exception: prompts, see 4b.

4b. **Prompts always truncate** (operator decision) · in UI and in logs,
   at a fixed length. Three reasons: prompts are usually long, the first
   part is enough to recognize which one it is, and not exposing the full
   content is a security property (a chat row or a log line should never
   leak the whole prompt). **Length: 60 chars**, one standard everywhere
   (operator decision). Applies to /queue rows, job detail, job
   confirmations, error previews, and log lines.
5. **Teach once, not every time.** Footers carry usage, one action per
   line, italic label + plain command. Syntax lives in `/help` and in
   error messages, not in every response.
6. **Confirmations are one line.**
7. **Icons are a controlled vocabulary** (§2). No decorative emoji.
8. **Blank line after the title**, before the list (operator decision).
9. **No em-dashes anywhere.** Separator is ` · `, sentence end is a period.
10. **Interactive when small, textual when big.** Buttons for ≤ 6 options,
    numbered text for everything else. Text always coexists as the
    universal fallback.

## 2. Icon system

### Domain icons

| Icon | Domain |
|---|---|
| ⏹ | task control (`/stop`) |
| 💬 | sessions |
| ⚙️ | config (the `/settings` list itself) |
| 📥 | queue |
| ⏰ | jobs |
| 🕐 | time |
| 📊 | status |
| 🌐 | a2a network |
| 👋 | meta (`/help`, `/start`) |

### Semantic option icons (consistent in /settings, pickers and /status)

| Icon | Concept |
|---|---|
| 🧠 | model |
| 🧭 | mode |
| 💭 | thinking / reasoning effort |
| ⚡ | speed |

### State icons

| Icon | Meaning |
|---|---|
| ✓ | **current value in any picker/list** · trailing position, plain checkmark. Operator decision: ✅ was too heavy, color-free ✓ must never dominate the row |
| ❌ | error, always followed by the fix |
| ⚠️ | warning, non-fatal |
| ⏸ | paused/disabled (trailing in rows) |
| 🟢 | idle/healthy in `/status` |
| 🔴 | busy/unhealthy in `/status` |
| 🗑 | deleted |
| 🔄 | switched/reconnected |

### Ownership icons (jobs)

| Icon | Meaning |
|---|---|
| 👤 | operator-managed job |
| 🤖 | agent-managed job (same 🤖 as the agent line in `/status`) |

Leading position in numbered text rows, before the name (operator
decision): `1. 👤 backup · daily 03:00`. Exception: button labels carry no
ownership icon (operator decision) · buttons have limited width, the emoji
eats space the schedule needs, and ownership is visible in the detail
where it matters for operating.

### Action buttons (standard set, emoji + label)

| Button | Meaning |
|---|---|
| ⚡ Run now | fire the job immediately · exceptional action, not state |
| ⏸️ Pause | disable the schedule (shown when enabled) |
| ▶️ Resume | re-enable the schedule (shown when paused) |
| 🗑 Delete | destructive · requires a second tap to confirm |
| ◀ Back | return to the parent list · drill-down must never be a dead end |

`⏸️ Pause` / `▶️ Resume` are a media-control pair and mutually exclusive.
`⚡ Run now` is always present regardless of state.

## 3. Response anatomy

```
<icon> <Title>[ "<filter>"] (<count>)
                                ← blank line, mandatory
<1-based numbered rows>         ← all of them, never capped
                                ← blank line
_footer: action_                ← one action per line, italic label,
_footer: action_                  plain command, only when non-obvious
```

- **Rows:** `<n>. <name>` plain. The row holding the current value gets a
  trailing ` ✓`. Nothing else: no bullets, no bold, no leading markers.
- **Empty state:** `<icon> <noun> empty · <how to add>` one line.

### Footer format (Telegram-verified)

`_label:_ command` · italic label, plain command, one action per line
(operator decision: multi-line footers read better on mobile than packed
single lines). Identifiers with underscores always in backticks, never
inside italics: `_set:_ /settings `thought_level` 3`

## 4. Confirmations and errors

```
<semantic icon> <what> → <new value>     ← set confirmations
🧠 model → Claude Opus 5.5

<domain icon> <what> · <state>           ← lifecycle confirmations
💬 New session · prairie-pear
⏰ backup · paused

❌ <what went wrong> · <the fix>          ← errors, one line
❌ No match "xyzzy" · 122 options, try another filter
```

Bare ✅ is never a confirmation · ✓ stays unambiguous as "current value".

## 5. The picker rule

Every list renders all its rows, always · even 122 models (chunks into
multiple Telegram messages). The user scans, finds the row, types the
number.

**Filtering is bridge-local** (implementation item, does not exist today):
the connector already holds the full `configOptions` list in memory.
`/settings <id> <text>` matches substring case-insensitive against `name`
and `value`. Semantics (operator decision):

- **exactly 1 match · applies directly** (sets the value, no listing)
- **multiple matches · lists results** (buttons if ≤ 6, text if > 6 · the
  count of what is being shown decides, not the option's total size)
- **`/settings <id> <n>` always applies** against the last shown list
- **tap always applies**
- Exact `value` always sets directly. No agent or protocol support needed.

`/settings <id>` with no args is not a special view · it is the unfiltered
list, same format as a filtered one.

## 6. The interactive layer (validated in the live client)

Buttons are a progressive enhancement, never the only path:

- **≤ 6 options · buttons.** One button per row, current value marked with
  a trailing ✓ inside the label (always right, same rule as text rows).
  Tap selects, the message edits into the confirmation and the buttons
  disappear.
- **> 6 options · text only.** Buttons are inviable: one-per-row scrolls
  too much, two columns truncate long names illegibly (both validated with
  live demos). The numbered text list + filtering is the whole UX.
- **The count of what is being shown decides, not the option's total.**
  `/settings model` is text (122 rows), but `/settings model swe-` with 5
  matches renders as buttons. The rule is uniform across the whole UI
  (operator decision).
- Numbered text always coexists as fallback: platforms without components
  (loopback, future transports) and headless operation.

### Drill-down navigation

Menus nest, validated with `/settings` and applied to `/jobs`:

1. `/settings` renders the menu itself as buttons · one per option, label
   carries semantic icon + name + current value: `🧠 Model · SWE-2.1`.
   The label already tells the state without entering.
2. Tapping an option drills into its picker: buttons if ≤ 6 values
   (Thinking, Mode, Speed in devin), text list + filter if more (Model).
3. `/jobs` works the same way: tap a job, get its detail with the action
   button set (§2) and `◀ Back` to return.

## 7. Commands, rendered

### `/settings` (interactive menu)

> ⚙️ Config · tap to edit
>
> `[ 🧠 Model · SWE-2.1 ]`
> `[ 🧭 Mode · Code ]`
> `[ 💭 Thinking · Medium ]`
> `[ ⚡ Speed · Standard ]`

Text fallback:

> ⚙️ Config
>
> 🧠 `model` · SWE-2.1
> 🧭 `mode` · Code
> 💭 `thought_level` · Medium
> ⚡ `speed` · Standard
>
> _values:_ /settings model
> _set:_ /settings model 2

### `/settings model` (unfiltered, 122 options · text, never capped)

> 🧠 Models (122)
>
> 1. Adaptive
> 2. SWE-2.1 ✓
> 3. SWE-2
> 4. SWE-2 Flash
> 5. Claude Fable 5.2
> … (all 122 rows, full names, chunks into 2 messages)
>
> _filter:_ /settings model gpt
> _set:_ /settings model 2

### `/settings model swe` (filtered)

> 🧠 Models "swe" (29)
>
> 1. SWE-2.1 ✓
> 2. SWE-2
> 3. SWE-2 Flash
> 4. SWE-1.7
> 5. Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)
> … (all 29 rows)
>
> _filter:_ /settings model gpt
> _set:_ /settings model 2

### `/settings thought_level` (small picker, interactive)

> 💭 Thinking · tap to select
>
> `[ Low ]`
> `[ Medium ✓ ]`
> `[ High ]`
> `[ XHigh ]`
> `[ Max ]`

Text fallback:

> 💭 Thinking (5)
>
> 1. Low
> 2. Medium ✓
> 3. High
> 4. XHigh
> 5. Max
>
> _set:_ /settings `thought_level` 3

### Set confirmation + errors

> 🧠 model → Claude Opus 5.5

> ❌ No match "xyzzy" · 122 options, try another filter

> ❌ No option #7 · 5 in the last list

> ❌ Unknown option "foo" · try /settings

### `/jobs`

Interactive menu (≤ 6 jobs):

> ⏰ Jobs · tap to manage
>
> `[ backup · daily 03:00 ]`
> `[ night-watch · Sat 09:00 ⏸ ]`
> `[ standup · weekdays 09:00 ]`

Text fallback (also > 6 jobs):

> ⏰ Jobs (3)
>
> 1. 👤 backup · daily 03:00
> 2. 🤖 night-watch · Sat 09:00 ⏸
> 3. 👤 standup · weekdays 09:00
>
> _open:_ /jobs 1
> _add:_ /jobs add in 20m …

Drill-down detail (tap or `/jobs <n>`):

> ⏰ backup
> ⚙️ daily 03:00
> ▶️ enabled
> 📅 next Sat 03:00
> 📄 "dump postgres and upload to drive"
>
> `[ ⚡ Run now ] [ ⏸️ Pause ]`
> `[ 🗑 Delete ] [ ◀ Back ]`

Job detail is a property sheet (operator decision): one property per line,
each led by its icon · ⚙️ schedule, ▶️/⏸️ state, 📅 next fire, 📄 prompt.
The text fallback keeps the full 3-action footer (operator decision):
buttons are the normal view in Telegram/Discord, so text-mode verbosity is
the rare case and self-documenting wins there.

Paused variant shows `▶️ Resume` instead of `⏸️ Pause`.

Key behavior decisions:

- **`/jobs <n>` opens the detail, it no longer runs the job.** Running is
  always explicit (`⚡ Run now` button or `/jobs run <n>`). A bare number
  that executes work is an accident waiting to happen.
- **The prompt leaves the list and lives in the detail** · truncated like
  every prompt everywhere (rule 4b), never in the list rows.
- **Cron-to-human**: `daily 03:00`, `weekdays 09:00` for simple
  expressions; complex crons fall back to the raw expr.
- **Delete asks for a second tap** · destructive actions never fire on one.

Add confirmation:

> ⏰ Job a1b2c3 · today 22:41
> "check the oven"

Empty state:

> ⏰ No jobs · /jobs add in 20m check the oven

### `/sessions`

> 💬 Sessions (3)
>
> 1. Auditoría de comandos y res… ✓ · now
> 2. Análisis crítico y plan de… · 3h ago
> 3. Saludo de Germán por Telegr… · 6d ago
>
> _new:_ /sessions new
> _switch:_ /sessions 2

(session titles truncate at 32 chars · they are display noise, not
selection data, unlike model names)

> 💬 New session · prairie-pear

> 💬 Switched · magenta-noise

> ❌ No session #9 · 3 in the last list

### `/status`

> 📊 acp-connector v0.12.0 · up 3h 42m
> 🟢 idle · queue 0 · last turn 5m ago
> 🧠 SWE-2.1 · 🧭 Code · 💭 medium
> 🤖 Devin Agent 3000.16.16 · ACP v1
> 💾 heap 84MB / rss 210MB · restarts 0
> 💬 Auditoría de comandos y resp… · active now
> 📡 telegram ok
> ⏰ 3 jobs · 🌐 2 peers

Display names resolve everywhere (`SWE-2.1`, not `swe-2-1-medium`). The
raw session id line is gone · the title is the session on a phone.

### `/queue`

> 📥 Queue (2)
>
> 1. revisa el deploy de coolify y…
> 2. mirá el log del pod y decime…
>
> _rm:_ /queue rm 1
> _clear:_ /queue clear

### `/time`

> 🕐 Fri Dec 4, 10:16 AM (UTC-3)
> Host · `America/Argentina/Buenos_Aires`
> Config · `America/Argentina/Buenos_Aires`
> UTC · 1:16 PM

### `/stop`

Transient states use Telegram's native draft/thinking UI, not messages
(operator decision: async transitions ride the thinking surface). The
resolution is always a real message:

draft: `⏳ Stop requested…` · then the message:

> ⏹ Stopped

Idle: `⏹ Nothing to stop` · escalation: `⚠️ Agent not stopping, restarting…`

### `/help`

> 👋 acp-connector
> Send any message to your agent
>
> ⏹ /stop · cancel current task
> 💬 /sessions · list, new, switch, delete
> ⚙️ /settings · model, mode, thinking
> 📥 /queue · pending prompts
> ⏰ /jobs · scheduled prompts
> 🕐 /time · clocks
> 📊 /status · agent state
> 🌐 /a2a · peer network

/help stays plain text (operator decision): it fits one phone screen
(~11 lines), it is a rarely-used reference, and Telegram's native
`setMyCommands` `/` menu already covers interactive discovery · that menu
IS the interactive help layer.

### `/a2a`

> 🌐 A2A · donna
>
> approved (2)
> 1. lenovo-bot · seen 2h ago
> 2. fedora-bot · seen 5m ago
> pending (1)
> 3. random-peer
>
> _approve:_ /a2a approve random-peer

## 8. Telegram Markdown constraints (verified against live Bot API)

- Legacy `Markdown` parse mode rejects the whole message on unpaired
  `*`/`_` or entities inside identifiers. Rule: identifiers with
  underscores always in backticks, never inside italics.
- No nested entities.
- Text has no color; emoji are the only colored elements. The current-value
  marker is the plain ✓ (no color) · deliberate, it must never dominate
  the row.
- Em-dashes banned everywhere in bot copy (operator decision).
- Inline keyboards: one button per row for anything with long labels;
  two columns proven illegible for names like Fusions.

## 9. Implementation items

Status: 1-10 implemented (branch feat/command-ui) · 9b is standing
practice, not a feature. Remaining nuances live in §10.

1. **Bridge-local filtering** for `/settings <id> <text>`.
2. **Uncapped list rendering** with correct chunking at row boundaries.
3. **Semantic icons** per config option id/category (`model`→🧠,
   `mode`→🧭, `thought_level`/`effort`/`reasoning_*`→💭, `speed`→⚡),
   shared with `/status`.
4. **Cron-to-human** rendering for simple cron expressions in `/jobs`.
5. **Display-name resolution** in `/status` and all confirmations.
6. **Unified list format**: blank line after title, no bullets, ✓
   trailing, never capped, no truncation of names.
6b. **Global prompt truncation**: 60 chars, applied in UI rows, job
   detail, confirmations, errors and logs.
7. **Interactive layer**: extend the PlatformTransport contract with
   components (send/edit), implement in telegram.ts and discord.ts, reuse
   the permissions callback plumbing (operator auth, pending-state
   expiry). Drill-down navigation for `/settings` and `/jobs` with `◀ Back`.
8. **`/jobs <n>` semantics change**: opens detail instead of running.
9. **Two-tap delete confirmation** for destructive buttons.
9b. **setMyCommands registration** kept in sync with the final command
   surface · the native `/` menu is the interactive help layer.
10. **Transient states as native drafts** (/stop flow and similar async
    transitions) · resolution always lands as a real message.

## 10. Open questions

1. Mode option descriptions ("Write and edit code") · show in the picker
   or not?
2. Discord select menus (native dropdown, 25-option cap) as an
   alternative to button rows in the ≤ 6 range?
3. Session titles truncate at 32 chars but model names never truncate ·
   is that asymmetry right, or do titles get full length too?
