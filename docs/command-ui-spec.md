# Command UI spec — Telegram rendering

Design draft for the slash-command surface, mobile-first. Every example below
simulates what the operator sees on a phone: user messages as plain lines,
bot responses inside quote blocks rendering the exact Telegram markdown the
bridge would send. Data is real, captured from `devin acp` (122 models, 5
modes, 5 thinking levels, real session titles).

Nothing here is implemented yet — this is the contract we iterate on before
touching code.

---

## 1. Design principles

1. **One thumb, one glance.** Every response must be scannable without
   scrolling on a 360px-wide screen. If it needs scrolling, the design is wrong.
2. **One line per item.** No multi-line entries, no indentation — indent is
   wasted width on mobile. Long values truncate with `…`, never wrap.
3. **Lists are for picking, not reading.** A list longer than ~10 items is
   not a list, it's a search problem. Filter first, page never.
4. **Teach once, not every time.** Usage syntax does not ride along in every
   response. Errors carry the one-line fix; discovery lives in `/help`.
5. **Confirmations are one line.** An action either succeeded or failed —
   both fit in a single line with the right icon.
6. **Icons are a controlled vocabulary.** One icon per domain, one per state,
   used consistently across every command (see §2). No decorative emoji.
7. **Same grammar everywhere.** Every response is: header line → body → at
   most one italic footer line (see §3).

## 2. Icon system

### Domain icons (who owns the response)

| Icon | Domain | Used in |
|---|---|---|
| ⏹ | task control | `/stop`, cancel flow |
| 💬 | sessions | `/sessions` |
| ⚙️ | config | `/config` |
| 📥 | queue | `/queue` |
| ⏰ | jobs | `/jobs` |
| 🕐 | time | `/time` |
| 📊 | status | `/status` |
| 🌐 | a2a network | `/a2a` |
| 👋 | meta | `/help`, `/start` |

### State icons (what happened)

| Icon | Meaning |
|---|---|
| ✅ | success / created / done |
| ❌ | error — always followed by the fix |
| ⚠️ | warning, degraded, non-fatal |
| ▶ | current/active item in a list · running now |
| ⏸ | paused/disabled item |
| 🟢 | idle/healthy |
| 🔴 | busy/unhealthy |
| 🗑 | deleted |
| 🔄 | switched/reconnected |

Rules: domain icon opens the header line; state icons mark items or
outcomes. Never both at the start of the same line. An action confirmation
uses the domain icon, not ✅ — e.g. `⚙️ model → SWE-2.1` reads as "config
did this". ✅/❌ are reserved for outcomes with no domain (job fired,
transcription, media errors).

## 3. Response anatomy

```
<domain icon> <noun>[ — qualifier]     ← header, plain text, no bold needed
<body: one line per item>              ← 0..10 lines
_<one-line footer, italic, optional>_  ← next action, only if non-obvious
```

- **No Markdown bold headers.** The icon already carries the visual weight;
  `*Sessions:*` + emoji + bold is triple emphasis. Bold is reserved for the
  one thing that matters inside a line (usually nothing).
- **No leading indentation** on list items (the current `  1.` two-space
  indent wastes 5% of screen width per line).
- **Footer is italic, single line, ≤ 60 chars**, and only when the user
  plausibly doesn't know the next step. Lists that are pure information
  (`/status`, `/time`) have no footer.

## 4. The adaptive picker rule

The core scaling problem: `/config model` on devin exposes **122 options**,
`/config thought_level` exposes 5. Same command, same UX required.

| Options | Rendering |
|---|---|
| 1–8 | full numbered picker, current marked with ▶ |
| 9+ | current value + match count + filter hint; `/config <id> <text>` filters, `/config <id> <n>` picks from the last shown list |

Setting by exact value always works, no listing needed. Bare numbers always
mean "pick from the last list I showed you" — never a filter. Text always
means filter-or-value, never an index.

---

## 5. Commands, rendered

### `/help`

Discovery, not reference. One line per command, no syntax. Syntax belongs
in the error path of each command.

**👤** `/help`

> 👋 acp-connector — send any message to your agent
>
> ⏹ /stop — cancel current task
> 💬 /sessions — list, new, switch, delete
> ⚙️ /config — model, mode, thinking…
> 📥 /queue — pending prompts
> ⏰ /jobs — scheduled prompts
> 🕐 /time — host/config/UTC clocks
> 📊 /status — agent and bridge state
> 🌐 /a2a — peer network

Notes: fits a phone screen without scrolling even with `/a2a` enabled.
Current version is 11 multi-clause lines with inline syntax — unreadable.

---

### `/status`

Already the best-designed command. Changes: resolve machine ids to display
names (`SWE-2.1`, not `swe-2-1-medium`), session line leads with the title
not the raw id, transport/jobs/a2a icons align with the domain table.

**👤** `/status`

> 📊 acp-connector v0.12.0 — up 3h 42m
> 🟢 idle · queue 0 · last turn 5m ago
> 🧠 SWE-2.1 · Code · thinking medium
> 🤖 Devin Agent 3000.16.16 · ACP v1 · pid 1019876
> 💾 heap 84MB / rss 210MB · restarts 0
> 💬 Auditoría de comandos y respuestas… — active now
> 📡 telegram ok
> ⏰ 3 jobs · 🌐 2 peers

Busy state:

> 📊 acp-connector v0.12.0 — up 3h 42m
> 🔴 busy 4m · queue 2
> 🧠 SWE-2.1 · Code · thinking medium
> …

Notes: the `🆔` raw session id line disappears — the id is useless on a
phone, the title is the session. When no title exists, fall back to the
first 8 chars of the id.

---

### `/sessions`

**👤** `/sessions`

> 💬 Sessions
> ▶ 1. Auditoría de comandos y res… — now
> • 2. Análisis crítico y plan de… — 3h ago
> • 3. Saludo de Germán por Telegr… — 6d ago
>
> _/sessions new · /sessions 2 · /sessions rm 2_

Empty:

> 💬 No sessions — /sessions new starts one

**👤** `/sessions new`

> 💬 New session — prairie-pear

**👤** `/sessions 2`

> 💬 Switched to session — magenta-noise

Errors:

**👤** `/sessions rm 9` (out of range)

> ❌ No session #9 — 3 in the last list

**👤** `/sessions 2` (list expired)

> ❌ List expired — run /sessions first

Notes: session ids in confirmations stay short because devin ids are
slugified (`prairie-pear`); for agents with uuid ids, truncate to 8 chars.
Titles truncate at 32 chars. The footer is the one place the three verbs
are taught; it disappears once we know the operator has used them (future
refinement, not v1).

---

### `/config` — the centerpiece

**👤** `/config`

> ⚙️ Config
> • `mode` — Code
> • `model` — SWE-2.1
> • `thought_level` — Medium
> • `speed` — Standard
>
> _/config model — values · /config model 2 — set_

Notes: current implementation prints `  \`model\` (Model) — \`swe-2-1-medium\` (SWE-2.1)` —
the option name in parentheses and the machine value are noise. The display
name is the value; the id in backticks is the key you type. One line per
option, nothing else.

#### Small picker (≤ 8 options) — `/config thought_level`

**👤** `/config thought_level`

> ⚙️ thought_level — Thinking
> • 1. Low
> ▶ 2. Medium
> • 3. High
> • 4. XHigh
> • 5. Max
>
> _/config thought_level 3_

Same for `/config mode`:

> ⚙️ mode — Session Mode
> ▶ 1. Code
> • 2. Smart
> • 3. Ask
> • 4. Plan
> • 5. Bypass Permissions
>
> _/config mode 4_

#### Large picker (122 options) — `/config model`

**👤** `/config model`

> ⚙️ model — AI model to use
> Current: SWE-2.1
> 122 options — filter to narrow:
> _/config model claude_

**👤** `/config model swe`

> ⚙️ model — 5 matches · swe
> ▶ 1. SWE-2.1
> • 2. SWE-2
> • 3. SWE-2 Flash
> • 4. SWE-1.7
> • 5. SWE-1.6
>
> _/config model 2_

**👤** `/config model claude` — 53 matches, capped display:

> ⚙️ model — 53 matches · claude
> • 1. Claude Fable 5.2
> ▶ 2. Claude Opus 5.5
> • 3. Claude Sonnet 5.5
> • 4. Claude Opus 4.7
> • 5. Claude Opus 4.8
> • 6. Claude Opus 5
> • 7. Claude Fable 5
> • 8. Claude Fable 5.1
> • 9. Claude Sonnet 5
> • 10. Claude Haiku 5.5
> … +43 — refine the filter
>
> _/config model 2_

**👤** `/config model 2` (or `/config model claude-opus-5-5-medium`)

> ⚙️ model → Claude Opus 5.5

Errors:

**👤** `/config model xyzzy`

> ❌ No match for "xyzzy" — 122 options, try another filter

**👤** `/config model 7` (only 5 shown)

> ❌ No option #7 — 5 in the last list

**👤** `/config foo`

> ❌ Unknown option "foo" — try /config

Notes on the Fusion problem: 69 of the 122 devin entries are
`Fusion (Claude Opus 5.5 Medium + SWE-2.1 Medium)` — 48 chars each, they
wrap even truncated. Proposal: render fusions compact as
`⚡ Opus 5.5 + SWE-2.1` style? **Open question — see §7.** Minimal v1:
truncate at 34 chars like everything else.

---

### `/queue`

**👤** `/queue`

> 📥 Queue — 2 pending
> 1. revisa el deploy de coolify y…
> 2. mirá el log del pod y decime…
>
> _/queue rm 1 · /queue clear_

Empty:

> 📥 Queue empty

**👤** `/queue rm 1`

> 📥 Cancelled #1 — revisa el deploy de…

**👤** `/queue clear`

> 📥 Cleared — 2 prompts

---

### `/jobs`

**👤** `/jobs`

> ⏰ Jobs
> • 1. backup — daily 03:00
> ⏸ 2. night-watch 🤖 — Sat 09:00
> • 3. standup — weekdays 09:00
>
> _/jobs 2 — run · /jobs add — create_

Empty:

> ⏰ No jobs — /jobs add in 20m check the oven

**👤** `/jobs add in 20m check the oven`

> ⏰ Job a1b2c3 — today 22:41 · check the oven

**👤** `/jobs run backup` or bare `/jobs 2`

> ⏰ Running backup…

**👤** `/jobs toggle backup`

> ⏰ backup — paused

Errors:

**👤** `/jobs add someday maybe thing`

> ❌ Can't parse the schedule — try `in 20m`, `every 1h`, `friday 9am`, cron, or `manual`

Notes — two real design decisions here:

1. **Cron-to-human**: `🔁 \`0 3 * * *\`` means nothing to most operators.
   Simple expressions compile to words (`daily 03:00`, `weekdays 09:00`,
   `every 45m`); complex ones fall back to the raw expr. Same compiler
   already needed for job confirmations.
2. **Prompt preview drops out of the list.** The 50-char prompt tail is
   what forces every job line to wrap. The ref + schedule identifies the
   job; the prompt is visible in the confirmation at creation time. **Open
   question — see §7.**

---

### `/time`

**👤** `/time`

> 🕐 Fri Dec 4, 10:16 AM (UTC-3)
> Host — America/Argentina/Buenos_Aires
> Config — America/Argentina/Buenos_Aires
> UTC — 1:16 PM

Notes: leads with the answer (what time is it), then the three clocks as
context. Current version leads with labels and buries the time mid-line.

---

### `/stop`

**👤** `/stop` (busy)

> ⏳ Stop requested…

then when the turn settles:

> ⏹ Stopped

Idle:

> ⏹ Nothing to stop

Escalation:

> ⚠️ Agent not stopping — restarting…

Notes: unchanged except punctuation trim. The two-phase requested/stopped
pair is correct — the state machine stays.

---

### `/a2a`

**👤** `/a2a`

> 🌐 A2A — donna
> ✅ approved (2)
> • lenovo-bot — seen 2h ago
> • fedora-bot — seen 5m ago
> ⏳ pending (1)
> • random-peer
>
> _/a2a approve random-peer_

Notes: same anatomy — the multi-section list keeps section headers minimal
and items unindented.

---

## 6. Grammar summary (the contract)

| Pattern | Rule |
|---|---|
| Header | `<domain icon> <noun>` — no bold, no colon |
| List item | `<state> <n>. <label> — <meta>` — one line, truncate 32–38 chars |
| Confirmation | `<domain icon> <what> → <new state>` or `<domain icon> <what> — <state>` — one line |
| Error | `❌ <what went wrong> — <the fix>` — one line |
| Footer | `_<next action>_` — italic, ≤ 60 chars, only when non-obvious |
| Numbers | always "pick from last shown list", never a filter |
| Text arg | exact value first, else substring filter (case-insensitive) |
| List cap | 10 items, overflow as `… +N — refine the filter` |
| Empty state | `<domain icon> <noun> empty/none — <how to add>` |

## 7. Open questions

1. **Fusion model names** — compact rendering (`⚡ Opus 5.5 + SWE-2.1`) or
   plain truncation? Compaction needs a name-parser per agent, fragile;
   truncation is lossy but universal.
2. **Job prompt previews** — drop entirely from `/jobs` list, or show on a
   detail view (`/jobs backup` with no run semantics — conflicts with the
   bare-`/jobs <n>` runs-it picker UX)? Bare-ref currently *runs* the job;
   maybe bare-ref should *show* and `/jobs run` stays the runner.
3. **Inline keyboards** — Telegram supports tap-to-pick buttons (we already
   use them for permissions). A picker-as-keyboard kills the numbered-list
   problem entirely on Telegram, but Discord has no equivalent flow in our
   transport and text remains the lowest common denominator. Worth doing as
   a Telegram-only enhancement layer later?
4. **Locale** — everything stays English (tests depend on it), but the
   human cron rendering (`weekdays 09:00`) needs care to stay
   language-neutral.
5. **`/config` list verbosity** — should `/config` with no args also show
   the filter hint per large option, or stay minimal as drafted?
