/**
 * Content backing the `telegram_ui` MCP tool — the Telegram native-UI
 * authoring guide injected when a Telegram platform is configured.
 *
 * Every fact here was verified live against the Bot API (2026-12-13/14,
 * documented in the telegram-bot-api skill) — never document unverified
 * markup: the agent copies these examples verbatim.
 */

export const TELEGRAM_UI_INDEX = `Telegram rich-UI widgets available in your output. Your response text renders as a Telegram rich message — these are verified to render natively. Call telegram_ui with a topic for copy-pasteable syntax and examples.

- details — collapsible block: hide long analysis/breakdowns behind a tappable summary line
- quote — expandable quotation: long quoted content (recruiter messages, logs) collapsed by default
- spoiler — hidden text revealed on tap: answers, sensitive figures, practice solutions
- table — native data tables: comparisons, statistics, any tabular data
- checklist — task lists with checked/unchecked boxes: preparation steps, progress tracking
- pullquote — centered highlighted quotation with attribution
- footnotes — clickable source references jumping to the bottom of the message
- anchors — in-message navigation: clickable index jumping to sections
- math — LaTeX formulas inline and display: calculations shown as real math
- map — interactive embedded map for a location
- time — localized date/time: renders in the USER's locale and timezone
- buttons — embedded tappable buttons: links and copy-to-clipboard (interactive callbacks not yet available)
- media — embedded images/videos/documents inside the message body, incl. collage grids and slideshows (public URLs only)

Use them deliberately: one well-placed widget beats five decorative ones. Plain conversational replies need none of this.`;

const GUIDES: Record<string, string> = {
  details: `## Collapsible details block

WHEN: analysis breakdowns, verbose data, full original texts — anything over ~8 lines that is not the core answer. The summary line is always visible: make it a hook ("Ver análisis completo por empresa"), not a label.

SYNTAX inside your normal output:
<details><summary>Summary line</summary>

Full content — markdown works inside: **bold**, lists, tables, everything.

</details>

NOTES:
- Blank line after the <summary> tag is required for markdown inside.
- Use <details open> to start expanded.
- Verified rendering: collapsed by default, expands on tap.`,

  quote: `## Expandable block quotation

WHEN: quoting long content the user may want to skim past — recruiter messages, email threads, logs. Collapsed with a fade by default, expands on tap.

SYNTAX:
<blockquote expandable>Line one
Line two — as many lines as needed, markdown does NOT parse inside, use plain text with line breaks</blockquote>

NOTES:
- Lighter than <details> — no custom summary, content itself is the teaser.
- Verified rendering: collapsed with fade, tap expands.`,

  spoiler: `## Spoiler — hidden until tapped

WHEN: answers the user should attempt first (interview practice), sensitive figures (salary details in shared groups), punchlines.

SYNTAX: ||hidden text||

The hidden part renders as a shimmering pixel block — users sometimes think it is broken; it is not, one tap reveals it permanently.

NOTES:
- Inline only — spans text within a paragraph, not whole blocks.
- Verified rendering on both mobile and desktop.`,

  table: `## Native tables

WHEN: comparisons (job offers, options), statistics, any data with rows and columns. Far better than ASCII-aligned text.

SYNTAX (standard markdown pipes):
| Empresa | Salario | Remoto |
|:--------|--------:|:------:|
| Globant | USD 5.5k | Full |

NOTES:
- Alignment via colons: left/center/right. Max 20 columns.
- Cells support inline formatting only (**bold**, links).
- Renders as a real native table even on narrow phone screens — verified.`,

  checklist: `## Task checklists

WHEN: preparation steps, progress tracking, multi-step plans with some items done.

SYNTAX:
- [x] Completed item
- [ ] Pending item

NOTES:
- Renders as real checkboxes, not brackets — verified.
- Not interactive: state changes require editing the message, users cannot toggle.`,

  pullquote: `## Pull quote — centered highlighted quotation

WHEN: one key phrase deserves editorial emphasis — the decisive feedback line, the quote of the day.

SYNTAX (HTML only):
<aside>The quote itself<cite>Attribution — who said it</cite></aside>

NOTES:
- Markdown does not parse inside aside; keep it plain.
- Renders centered and visually distinct — verified.`,

  footnotes: `## Clickable footnotes

WHEN: research output citing sources — the reader taps the reference and jumps to the source note at the bottom.

SYNTAX:
Meli employs ~6000 devs[^1] and migrated to React internally[^2].

[^1]: Annual report 2025, technology section
[^2]: Meli engineering blog

NOTES:
- References are clickable bidirectionally — verified.`,

  anchors: `## In-message navigation (anchors + index)

WHEN: long structured reports — weekly summaries, deep research. A clickable table of contents at the top.

SYNTAX (HTML only):
<a href="#section1">1. Executive summary</a>   ← the index entry
<a name="section1"></a><h3>1. Executive summary</h3>   ← the target

NOTES:
- Anchors and links must use matching names.
- Verified: tapping scrolls within the message.`,

  math: `## LaTeX math

WHEN: non-trivial calculations the user should verify — compensation breakdowns, conversion math.

SYNTAX: inline $x^2 + y^2$ or display block:
$$TC = S_{base} + \\frac{Equity}{4} + Bonus$$

NOTES:
- Raw LaTeX — subscripts, fractions, greek letters render natively.
- Verified rendering as typeset math.`,

  map: `## Embedded interactive map

WHEN: a location matters — office address for an in-person interview, event venue.

SYNTAX (HTML only):
<tg-map lat="-34.6037" long="-58.3630" zoom="15"/>

NOTES:
- Renders as a real interactive map inside the message — verified.
- You must know coordinates; if unsure, say the address in text instead.`,

  time: `## Localized date/time

WHEN: any absolute date/time you present — interviews, deadlines, reminders. Each user sees it in THEIR locale and timezone.

SYNTAX: ![fallback text](tg://time?unix=UNIX_TIMESTAMP&format=FORMAT)
FORMAT letters: r (relative "in 2 hours", standalone) or combos of w (weekday) d/D (date short/long) t/T (time short/long), e.g. wdt, D, wt.

CRITICAL GOTCHAS (verified live):
- TODAY rich messages show the fallback text, not the localized date — clients do not render it yet. WRITE THE FALLBACK AS THE NICELY FORMATTED DATE: ![dom 13/12 22:30](tg://time?unix=...) — readable today, auto-upgrades to localized rendering when clients catch up.
- The format parameter is REQUIRED — omitting it or sending it empty makes the API reject the whole message (RICH_MESSAGE_PHOTO_URL_INVALID). The doc claims empty is valid; it is not.
- In classic (non-rich) bot surfaces it already renders localized — the bridge's /jobs command uses it there.`,

  buttons: `## Embedded buttons

WHEN: preset choices, quick actions, copyable references. Buttons sit inside the message content.

SYNTAX (HTML only):
<tg-button-row align="left"><tg-button type="url" url="https://www.linkedin.com/jobs">Ver la oferta</tg-button><tg-button type="copy_text" text="text to copy">Copiar referencia</tg-button></tg-button-row>

AVAILABLE NOW:
- type="url" — opens a link (works fully)
- type="copy_text" — copies text to clipboard on tap (works fully)
- styles: success (green), danger (red), primary — verified rendering

NOT YET AVAILABLE — do NOT use:
- type="callback_data" buttons: nothing routes the tap back to you yet. The button renders but pressing it spins forever. Bridge support is planned — omit until announced.
- web_app / login_url / switch_inline_query types — untested, avoid.`,

  media: `## Embedded media — images, documents, collages, slideshows

WHEN: visual evidence or artifacts inside the message body instead of separate attachments.

HARD CONSTRAINT: media blocks only accept public http(s) URLs. Files you generate locally CANNOT be embedded — use the send_file tool for those instead. Embedding works for content already on the web.

SYNTAX:
Single image with caption: ![](https://example.com/chart.png "Caption text")
Collage grid (verified spectacular):
<tg-collage>

![](https://example.com/1.png)
![](https://example.com/2.png)

</tg-collage>
Slideshow (swipeable carousel): same with <tg-slideshow>
Document inline: <figure><tg-document src="https://example.com/file.pdf"></tg-document><figcaption>name.pdf<cite>origin note</cite></figcaption></figure>

NOTES:
- Blank lines inside collage/slideshow tags are required as shown.
- Type is detected by the URL's MIME.`,

  formatting: `## Formatting extras beyond common markdown

Available inline: **bold** *italic* ~~strike~~ \`code\` ||spoiler|| ==highlight== and headings # through ###### — all verified.
Also: auto-detected links, #hashtags, @mentions, phone numbers.
Use <u>underline</u>, <sub>sub</sub>, <sup>sup</sup> (HTML only) when needed.
tel: links work natively ([+54 11 5555](tel:+5411555) opens the dialer — verified); mailto: links are INERT in current clients — write emails as plain text instead.`,
};

export function telegramUiGuide(topic?: string): string {
  if (!topic) return TELEGRAM_UI_INDEX;
  const key = topic.toLowerCase().trim();
  const guide = GUIDES[key];
  if (!guide) {
    return `Unknown topic "${topic}". Available: ${Object.keys(GUIDES).join(', ')} — or call without a topic for the index.`;
  }
  return guide;
}
