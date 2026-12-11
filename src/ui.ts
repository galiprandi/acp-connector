/**
 * Shared command-UI rendering primitives, per docs/command-ui-spec.md.
 * Every operator-facing list/confirmation follows the same anatomy:
 *
 *   <icon> <Title>[ "<filter>"] (<count>)
 *   <blank>
 *   <numbered rows, never capped, names untruncated>
 *   <blank>
 *   <footer lines, one action per line>
 *
 * Mobile-first: no em-dashes (separator is ` · `), no leading bullets,
 * current value marked with a trailing ✓.
 */

/** Semantic icons per config option. Category wins over id; well-known
 * id fallbacks cover agents that name the same knob differently. */
export function optionIcon(id: string, category?: string): string {
  const key = category ?? id;
  if (key === 'model') return '🧠';
  if (key === 'mode') return '🧭';
  if (key === 'speed') return '⚡';
  if (
    key === 'thought_level' ||
    id === 'effort' ||
    id === 'reasoning_effort' ||
    id === 'reasoningEffort' ||
    id.startsWith('reasoning')
  ) {
    return '💭';
  }
  return '⚙️';
}

/** Prompts always truncate at 60 chars, UI and logs (spec rule 4b):
 * the first part is enough to recognize the prompt and not exposing the
 * whole content is a security property. */
export const PROMPT_TRUNC = 60;

export function truncPrompt(text: string, max = PROMPT_TRUNC): string {
  const flat = text.replace(/\n/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A footer line: italic label, plain command. One action per line. */
export function footerLine(label: string, command: string): string {
  return `_${label}:_ ${command}`;
}

/** Error line per spec: `❌ <what> · <the fix>`, one line. */
export function errorLine(what: string, fix: string): string {
  return `❌ ${what} · ${fix}`;
}

export interface PickerRow {
  value: string;
  name: string;
}

/**
 * Render a numbered picker list per spec anatomy. Rows are never capped
 * and names never truncated; long output chunks at the transport layer.
 * The row matching `currentValue` gets a trailing ✓.
 */
export function renderPickerList({
  icon,
  title,
  filter,
  rows,
  currentValue,
  footer = [],
}: {
  icon: string;
  title: string;
  filter?: string;
  rows: PickerRow[];
  currentValue?: string;
  footer?: string[];
}): string {
  const head = `${icon} ${title}${filter ? ` "${filter}"` : ''} (${rows.length})`;
  const lines = rows.map((r, i) => {
    const mark = r.value === currentValue ? ' ✓' : '';
    return `${i + 1}. ${r.name}${mark}`;
  });
  const parts = [head, '', ...lines];
  if (footer.length > 0) parts.push('', ...footer);
  return parts.join('\n');
}

/** Substring filter over rows, case-insensitive, matching name or value. */
export function filterRows(rows: PickerRow[], text: string): PickerRow[] {
  const q = text.toLowerCase();
  return rows.filter((r) => r.name.toLowerCase().includes(q) || r.value.toLowerCase().includes(q));
}
