import * as chrono from 'chrono-node';
import cron, { type ScheduledTask } from 'node-cron';
import { log } from './logger.js';
import type { StateStore } from './state.js';
import type { Keyboard } from './transport/types.js';

/**
 * Unified scheduled-work model. One job = a prompt + a trigger:
 *
 *   once   — fires a single time at `at` (ISO), then is deleted
 *   cron   — fires on a 5-field cron `expr`, recurring
 *   manual — never fires on its own; `/jobs run` or the agent triggers it
 *            (this is what "routines" became — agent-authorable skills
 *            the operator fires with a short command)
 *
 * Replaces the old reminders + cron + routines trio. Persisted in
 * state.json via StateStore; timers are in-process.
 */

export type JobManaged = 'operator' | 'agent';

export type JobTrigger =
  | { kind: 'once'; at: string }
  | { kind: 'cron'; expr: string }
  | { kind: 'manual' };

export interface Job {
  id: string;
  /** Optional human name — enables `/jobs run <name>` and agent updates. */
  name?: string;
  prompt: string;
  trigger: JobTrigger;
  enabled: boolean;
  managed: JobManaged;
  chatId?: number | string;
  /**
   * Owning platform ('telegram', 'discord') — captured when the job is
   * created from a chat. Delivery routes only to that platform's bot;
   * jobs without one (legacy, agent-created) fall back to inference.
   */
  platform?: string;
  createdAt: string;
}

/** Max agent-created jobs (bounds restart-surviving resource use). */
export const MAX_AGENT_JOBS = 50;
/** Hard cap on total persisted jobs. */
export const MAX_JOBS = 200;
/** Once-jobs past `at` by more than this are discarded on load. */
export const JOB_ONCE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How often due-but-undeliverable once jobs are retried. */
export const RETRY_INTERVAL_MS = 30 * 1000;
/** `/jobs` numeric refs resolve against the last listing for this long. */
const JOBS_LIST_TTL_MS = 10 * 60 * 1000;
/** Max leading tokens tried as the "when" part of `/jobs add`. */
const MAX_WHEN_TOKENS = 8;

type EnqueueFn = (
  text: string,
  chatId: number | string,
  source: 'job' | 'agent-job',
  platform?: string
) => void;
type SendFn = (chatId: number | string, text: string, keyboard?: Keyboard) => Promise<void>;

export interface JobManagerOptions {
  store: StateStore;
  /** Fallback chat for jobs without an explicit chatId (first allowed id). */
  allowedChatIds: Array<number | string>;
  enqueue: EnqueueFn;
  sendMessage: SendFn;
  /** `config.timezone` — required to resolve naive absolute times. */
  timezone?: string;
  /** True when a prompt can be enqueued right now (agent session up). */
  canDeliver?: () => boolean;
  /** Render interactive button UIs (drill-down menus) instead of text lists. */
  buttons?: boolean;
  /** Injectable clock for tests. */
  now?: () => number;
}

const _idChars = 'abcdefghijklmnopqrstuvwxyz0123456789';

function newId(): string {
  let id = '';
  for (let i = 0; i < 8; i++) {
    id += _idChars[Math.floor(Math.random() * _idChars.length)];
  }
  return id;
}

// ---------------------------------------------------------------------------
// Schedule parsing
// ---------------------------------------------------------------------------

const _EVERY_RE =
  /^\s*(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)\s*$/i;

/**
 * Convert a human interval ("30m", "2h", "1d", "1w") into a 5-field cron
 * expression. Returns null when the interval cannot be represented
 * (callers should then ask for a raw cron `expr`).
 *
 * Day intervals > 1 are rejected: cron's day-of-month step (`*\/n`) resets
 * at every month boundary, so "every 3d" would fire on Feb 28 then Mar 1
 * — only daily (1d) is safely representable.
 */
export function everyToCron(every: string): string | null {
  const m = _EVERY_RE.exec(every);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith('m')) {
    if (n >= 60 || 60 % n !== 0) return null;
    return `*/${n} * * * *`;
  }
  if (unit.startsWith('h')) {
    if (n === 24) return '0 0 * * *';
    if (n >= 24 || 24 % n !== 0) return null;
    return `0 */${n} * * *`;
  }
  if (unit.startsWith('w')) {
    if (n !== 1) return null;
    return '0 0 * * 0';
  }
  // days: only 1d (daily) is safe; */n resets at month boundaries
  if (n !== 1) return null;
  return '0 0 * * *';
}

/**
 * Human rendering of simple cron expressions (operator decision in
 * docs/command-ui-spec.md): `daily 03:00`, `weekdays 09:00`, `Sat 09:00`,
 * `every 30m` · anything more complex falls back to the raw expr.
 * Returns null when the expr has no simple human form.
 */
export function cronToHuman(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [min, hour, dom, mon, dow] = fields;
  const hhmm = (h: string, m: string) => `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  // every N minutes: */n * * * *
  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `every ${everyMin[1]}m`;
  }
  // every N hours: 0 */n * * *
  const everyH = /^\*\/(\d+)$/.exec(hour);
  if (min === '0' && everyH && dom === '*' && mon === '*' && dow === '*') {
    return `every ${everyH[1]}h`;
  }
  // fixed minute+hour patterns
  if (!/^\d+$/.test(min) || !/^\d+$/.test(hour) || dom !== '*' || mon !== '*') return null;
  const time = hhmm(hour, min);
  if (dow === '*') return `daily ${time}`;
  if (dow === '1-5') return `weekdays ${time}`;
  if (dow === '0,6' || dow === '6,0') return `weekends ${time}`;
  if (/^\d+$/.test(dow)) {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const d = Number(dow) % 7;
    return `${names[d]} ${time}`;
  }
  return null;
}

/** Parse one cron field into the set of allowed values, null when unsupported. */
function _cronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const stepM = /^(.+)\/(\d+)$/.exec(part);
    const base = stepM ? stepM[1] : part;
    const step = stepM ? Number(stepM[2]) : 1;
    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = min;
      hi = max;
    } else if (/^\d+$/.test(base)) {
      lo = hi = Number(base);
    } else {
      const rangeM = /^(\d+)-(\d+)$/.exec(base);
      if (!rangeM) return null;
      lo = Number(rangeM[1]);
      hi = Number(rangeM[2]);
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * Next fire instant of a 5-field cron expr in system local time (node-cron
 * schedules in local time), or null when the expr is unsupported or has no
 * fire within a year. Minute-resolution brute force, cheap per invocation.
 */
export function nextCronFire(expr: string, fromMs: number, timezone?: string): number | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const mins = _cronField(fields[0], 0, 59);
  const hours = _cronField(fields[1], 0, 23);
  const doms = _cronField(fields[2], 1, 31);
  const mons = _cronField(fields[3], 1, 12);
  const dowsRaw = _cronField(fields[4], 0, 7);
  if (!mins || !hours || !doms || !mons || !dowsRaw) return null;
  const dows = new Set([...dowsRaw].map((d) => d % 7));
  const domRestricted = fields[2] !== '*';
  const dowRestricted = fields[4] !== '*';
  // Match wall-clock fields in the job's timezone (config.timezone, falling
  // back to the system zone) — the same zone node-cron schedules in.
  const tz = timezone ?? systemTimezone();
  const dtf = _dtf(tz);
  const wdDtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const wall = (ms: number) => {
    const parts = dtf.formatToParts(new Date(ms));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return {
      min: get('minute'),
      hour: get('hour') % 24,
      dom: get('day'),
      mon: get('month'),
      dow: days.indexOf(wdDtf.format(new Date(ms))),
    };
  };
  const start = fromMs + 60000 - (fromMs % 60000);
  const limit = fromMs + 370 * 24 * 60 * 60 * 1000;
  for (let ms = start; ms < limit; ms += 60000) {
    const w = wall(ms);
    if (!mons.has(w.mon)) continue;
    if (!hours.has(w.hour)) continue;
    if (!mins.has(w.min)) continue;
    const domHit = doms.has(w.dom);
    const dowHit = dows.has(w.dow);
    // standard cron: restricted dom+dow combine with OR
    const dayHit = domRestricted && dowRestricted ? domHit || dowHit : domHit && dowHit;
    if (dayHit) return ms;
  }
  return null;
}

/**
 * Platform-specific time renderer. Receives the instant and the plain-text
 * fallback (already computed with formatNextFire); returns what goes into
 * the message. Telegram wires rich-markdown tg-time entities (localized in
 * the user's own locale/timezone); other platforms keep the plain fallback.
 */
export type TimeRenderer = (ms: number, fallback: string) => string;

/**
 * Time renderer for platforms whose rich-markdown engine renders tg-time
 * entities (Telegram — verified live 2026-12-13). The user sees the instant
 * localized in their own locale/timezone; the fallback text shows wherever
 * the entity can't render. Other platforms keep plain text — leaking raw
 * `tg://` markdown into e.g. Discord would be worse than static times.
 */
export function platformTimeRenderer(platform?: string): TimeRenderer | undefined {
  if (platform !== 'telegram') return undefined;
  return (ms, fallback) => `![${fallback}](tg://time?unix=${Math.floor(ms / 1000)}&format=wDt)`;
}

/** Render the next-fire instant compactly: `today 22:41`, `Sat 09:00` or a date. */
export function formatNextFire(ms: number, timezone?: string, nowMs = Date.now()): string {
  const tz = timezone ?? systemTimezone();
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const dayDtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const dowDtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' });
  const dateDtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
  });
  const time = dtf.format(new Date(ms));
  if (dayDtf.format(new Date(ms)) === dayDtf.format(new Date(nowMs))) return `today ${time}`;
  const dayDiff = Math.floor((ms - nowMs) / 86400000);
  if (dayDiff < 7) return `${dowDtf.format(new Date(ms))} ${time}`;
  return `${dateDtf.format(new Date(ms))} ${time}`;
}

// ---------------------------------------------------------------------------
// Timezone-aware time parsing (moved from reminders.ts)
// ---------------------------------------------------------------------------

const _dtfCache = new Map<string, Intl.DateTimeFormat>();

function _dtf(tz: string): Intl.DateTimeFormat {
  let dtf = _dtfCache.get(tz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    _dtfCache.set(tz, dtf);
  }
  return dtf;
}

/** Offset (ms) of `tz` east of UTC at the given instant. */
export function tzOffsetMs(tz: string, utcMs: number): number {
  const parts = _dtf(tz).formatToParts(utcMs);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  return wall - utcMs;
}

/** Interpret a Date's system-local wall-clock fields as wall time in `tz`. */
export function zoneWallToUtc(wall: Date, tz: string): number {
  const guess = Date.UTC(
    wall.getFullYear(),
    wall.getMonth(),
    wall.getDate(),
    wall.getHours(),
    wall.getMinutes(),
    wall.getSeconds(),
    wall.getMilliseconds()
  );
  const off1 = tzOffsetMs(tz, guess);
  let utc = guess - off1;
  const off2 = tzOffsetMs(tz, utc);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

/** A Date whose system-local wall-clock fields equal `now`'s fields in `tz`. */
function _wallClockInZone(now: Date, tz: string): Date {
  const parts = _dtf(tz).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return new Date(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
}

const _DURATION_RE =
  /^\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)\s*$/i;

const _DURATION_UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
};

/** True when the datetime string carries an explicit zone/offset. */
const _EXPLICIT_ZONE_RE = /(Z|[+-]\d{2}:?\d{2})\s*$/i;

/** Resolve the system timezone (used when config has no `timezone`). */
export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function _hasExplicitZone(text: string): boolean {
  return (
    _EXPLICIT_ZONE_RE.test(text) ||
    (/^\d{4}-\d{2}-\d{2}T/.test(text) && /[zZ]|[+-]\d{2}/.test(text.slice(10)))
  );
}

/** True when the input is a pure duration ("30m", "in 45 minutes"). */
export function isDurationInput(text: string): boolean {
  const t = text.trim();
  return _DURATION_RE.test(t) || _DURATION_RE.test(t.replace(/^in\s+/i, ''));
}

/**
 * True when the input is an absolute wall time with no explicit zone —
 * i.e. it needs `config.timezone` to resolve correctly.
 */
export function needsExplicitTimezone(input: string): boolean {
  const text = input.trim();
  if (!text || _hasExplicitZone(text)) return false;
  const bare = text.replace(/^in\s+/i, '');
  if (_DURATION_RE.test(text) || _DURATION_RE.test(bare)) return false;
  return true;
}

function _parseAbsolute(text: string, timezone: string | undefined, now: number): number | null {
  if (_hasExplicitZone(text)) {
    const ts = Date.parse(text);
    return Number.isNaN(ts) ? null : ts;
  }
  if (!timezone) return null;
  const ref = _wallClockInZone(new Date(now), timezone);
  const parsed = chrono.parseDate(text, ref);
  if (!parsed) return null;
  return zoneWallToUtc(parsed, timezone);
}

/**
 * Parse a human/ISO datetime into a UTC instant (ms since epoch).
 * 'in' = relative delay or absolute; both resolve naive wall times in
 * `timezone` — never the host's system zone.
 */
export function parseWhenTime(
  input: string,
  timezone: string | undefined,
  now: number
): number | null {
  const text = input.trim();
  if (!text) return null;
  const bare = text.replace(/^in\s+/i, '');
  const m = _DURATION_RE.exec(text) ?? _DURATION_RE.exec(bare);
  if (m) {
    const ms = Number(m[1]) * _DURATION_UNIT_MS[m[2].toLowerCase()];
    return now + ms;
  }
  const ts = _parseAbsolute(text, timezone, now);
  return ts !== null && ts > now ? ts : null;
}

/**
 * Format a fire instant for chat/API confirmation, rendered in `timezone`
 * with its GMT offset so the operator can spot a wrong-zone schedule.
 */
export function formatFiresAt(iso: string, timezone?: string): string {
  const when = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone || 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
  }).format(new Date(iso));
  return timezone ? `${when} (${timezone})` : `${when} — no config.timezone set (shown in UTC)`;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

interface CronEntry {
  task: ScheduledTask;
  job: Job;
}

export class JobManager {
  private jobs: Job[] = [];
  private cronTasks = new Map<string, CronEntry>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private lastList: { jobs: Job[]; at: number } | null = null;

  private store: StateStore;
  private allowedChatIds: Array<number | string>;
  private enqueue: EnqueueFn;
  private sendMessage: SendFn;
  private timezone?: string;
  private canDeliver: () => boolean;
  private now: () => number;
  private readonly buttons: boolean;
  /** Optional event hook — the bridge wires webhook fan-out here. */
  onEvent: ((event: string, data: Record<string, unknown>) => void) | null = null;

  constructor({
    store,
    allowedChatIds,
    enqueue,
    sendMessage,
    timezone,
    canDeliver,
    now,
    buttons,
  }: JobManagerOptions) {
    this.store = store;
    this.allowedChatIds = allowedChatIds;
    this.enqueue = enqueue;
    this.sendMessage = sendMessage;
    this.timezone = timezone;
    this.canDeliver = canDeliver ?? (() => true);
    this.now = now ?? Date.now;
    this.buttons = buttons ?? false;
    this.jobs = this._load();
  }

  // ------------------------------------------------------------ lifecycle

  start(): void {
    // Drop long-expired once jobs, then schedule everything enabled.
    const now = this.now();
    this.jobs = this.jobs.filter(
      (j) => j.trigger.kind !== 'once' || now - Date.parse(j.trigger.at) < JOB_ONCE_TTL_MS
    );
    this._persist();
    for (const j of this.jobs) this._schedule(j);
    this.flushDue();
    this.retryTimer = setInterval(() => this.flushDue(), RETRY_INTERVAL_MS);
    this.retryTimer.unref?.();
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const { task } of this.cronTasks.values()) task.stop();
    this.cronTasks.clear();
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // ------------------------------------------------------------ CRUD

  list(): Job[] {
    // Stable display order: once (soonest first), cron, manual.
    const rank = (j: Job) => (j.trigger.kind === 'once' ? 0 : j.trigger.kind === 'cron' ? 1 : 2);
    return [...this.jobs].sort((a, b) => {
      const r = rank(a) - rank(b);
      if (r !== 0) return r;
      if (a.trigger.kind === 'once' && b.trigger.kind === 'once') {
        return a.trigger.at.localeCompare(b.trigger.at);
      }
      return (a.name ?? a.id).localeCompare(b.name ?? b.id);
    });
  }

  get(ref: string): Job | undefined {
    const needle = ref.trim().toLowerCase();
    return this.jobs.find((j) => j.id === needle || (j.name ?? '').toLowerCase() === needle);
  }

  /**
   * Create a job. `trigger` is already a validated JobTrigger.
   * @throws on validation failure or cap reached.
   */
  create(input: {
    prompt: string;
    trigger: JobTrigger;
    name?: string;
    managed?: JobManaged;
    chatId?: number | string;
    platform?: string;
    enabled?: boolean;
  }): Job {
    const managed = input.managed ?? 'operator';
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('prompt is required');
    if (input.trigger.kind === 'once') {
      const ts = Date.parse(input.trigger.at);
      if (Number.isNaN(ts)) throw new Error(`invalid fire time: ${input.trigger.at}`);
      if (ts <= this.now()) throw new Error('one-shot job must be in the future');
    }
    if (input.trigger.kind === 'cron' && !cron.validate(input.trigger.expr)) {
      throw new Error(`invalid cron expression: ${input.trigger.expr}`);
    }
    if (input.trigger.kind === 'manual' && !input.name?.trim()) {
      throw new Error('manual jobs require a name (they are triggered by it)');
    }
    if (input.name) {
      const wanted = input.name.toLowerCase();
      const clash = this.jobs.find((j) => (j.name ?? '').toLowerCase() === wanted);
      if (clash) throw new Error(`job "${input.name}" already exists`);
    }
    if (
      managed === 'agent' &&
      this.jobs.filter((j) => j.managed === 'agent').length >= MAX_AGENT_JOBS
    ) {
      throw new Error(`agent job cap reached (${MAX_AGENT_JOBS})`);
    }
    if (this.jobs.length >= MAX_JOBS) throw new Error(`job limit reached (${MAX_JOBS})`);

    const job: Job = {
      id: newId(),
      name: input.name?.trim() || undefined,
      prompt,
      trigger: input.trigger,
      enabled: input.enabled !== false,
      managed,
      chatId: input.chatId,
      platform: input.platform,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.jobs.push(job);
    this._persist();
    this._schedule(job);
    log.info(`⚙️ job ${job.id}${job.name ? ` (${job.name})` : ''} created [${job.trigger.kind}]`);
    return job;
  }

  /**
   * Update prompt/trigger/name/enabled. Reschedules when the trigger or
   * enabled state changes.
   */
  update(
    id: string,
    patch: { prompt?: string; trigger?: JobTrigger; name?: string; enabled?: boolean }
  ): Job | null {
    const job = this.get(id);
    if (!job) return null;
    if (patch.prompt !== undefined) {
      if (!patch.prompt.trim()) throw new Error('prompt cannot be empty');
      job.prompt = patch.prompt.trim();
    }
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name) {
        const clash = this.jobs.find(
          (j) => j !== job && (j.name ?? '').toLowerCase() === name.toLowerCase()
        );
        if (clash) throw new Error(`job "${name}" already exists`);
      }
      job.name = name || undefined;
    }
    if (patch.trigger !== undefined) {
      if (patch.trigger.kind === 'once') {
        const ts = Date.parse(patch.trigger.at);
        if (Number.isNaN(ts)) throw new Error(`invalid fire time: ${patch.trigger.at}`);
        if (ts <= this.now()) throw new Error('one-shot job must be in the future');
      }
      if (patch.trigger.kind === 'cron' && !cron.validate(patch.trigger.expr)) {
        throw new Error(`invalid cron expression: ${patch.trigger.expr}`);
      }
      if (patch.trigger.kind === 'manual' && !job.name) {
        throw new Error('manual jobs require a name');
      }
      job.trigger = patch.trigger;
    } else if (patch.trigger === undefined && job.trigger.kind === 'manual' && !job.name) {
      throw new Error('manual jobs require a name');
    }
    if (patch.enabled !== undefined) job.enabled = patch.enabled;
    this._unschedule(job.id);
    this._persist();
    if (job.enabled) this._schedule(job);
    return job;
  }

  remove(id: string): boolean {
    const idx = this.jobs.findIndex(
      (j) => j.id === id || (j.name ?? '').toLowerCase() === id.toLowerCase()
    );
    if (idx < 0) return false;
    const [job] = this.jobs.splice(idx, 1);
    this._unschedule(job.id);
    this._persist();
    return true;
  }

  /** Pause (false) or resume (true). Returns the new enabled state. */
  toggle(id: string): boolean | null {
    const job = this.get(id);
    if (!job) return null;
    job.enabled = !job.enabled;
    this._unschedule(job.id);
    this._persist();
    if (job.enabled) this._schedule(job);
    return job.enabled;
  }

  /** Deliver the job's prompt immediately, schedule untouched. */
  run(id: string): boolean {
    const job = this.get(id);
    if (!job) return false;
    this._deliver(job);
    return true;
  }

  /**
   * One-line summary for /status: enabled-job counts by trigger kind
   * plus the soonest upcoming one-shot fire. Null when nothing is
   * scheduled.
   */
  summary(): string | null {
    const enabled = this.list().filter((j) => j.enabled);
    if (enabled.length === 0) return null;
    const once = enabled.filter((j) => j.trigger.kind === 'once');
    const cron = enabled.filter((j) => j.trigger.kind === 'cron');
    const manual = enabled.filter((j) => j.trigger.kind === 'manual');
    const parts: string[] = [];
    if (once.length > 0) parts.push(`${once.length} once`);
    if (cron.length > 0) parts.push(`${cron.length} cron`);
    if (manual.length > 0) parts.push(`${manual.length} manual`);
    let out = `${enabled.length} job(s) (${parts.join(' · ')})`;
    const next = once
      .map((j) => (j.trigger.kind === 'once' ? j : null))
      .filter((j): j is Job => j !== null)
      .sort((a, b) =>
        a.trigger.kind === 'once' && b.trigger.kind === 'once'
          ? a.trigger.at.localeCompare(b.trigger.at)
          : 0
      )[0];
    if (next && next.trigger.kind === 'once') {
      const ms = Date.parse(next.trigger.at) - this.now();
      const rel =
        ms < 3_600_000
          ? `${Math.max(1, Math.round(ms / 60_000))}m`
          : ms < 86_400_000
            ? `${Math.round(ms / 3_600_000)}h`
            : `${Math.round(ms / 86_400_000)}d`;
      out += ` — next "${next.name ?? next.id}" in ${rel}`;
    }
    return out;
  }

  // ------------------------------------------------------------ firing

  /**
   * Deliver every once-job whose `at` is past, oldest first. Undeliverable
   * entries stay and are retried — a late action beats a lost one.
   */
  flushDue(): void {
    const now = this.now();
    const due = this.jobs
      .filter((j) => j.trigger.kind === 'once' && Date.parse(j.trigger.at) <= now)
      .sort((a, b) =>
        a.trigger.kind === 'once' && b.trigger.kind === 'once'
          ? a.trigger.at.localeCompare(b.trigger.at)
          : 0
      );
    for (const j of due) {
      if (!this.canDeliver()) {
        log.info(`⚙️ job ${j.id} due but agent not connected — kept for retry`);
        continue;
      }
      this._deliver(j);
      this.remove(j.id); // once jobs are deleted on delivery
      log.info(`⚙️ job ${j.id} delivered`);
    }
  }

  private _deliver(job: Job): void {
    const chatId = job.chatId ?? this.allowedChatIds[0];
    if (chatId === undefined || chatId === null) {
      log.warn(`⚙️ job ${job.id} has no chat target — skipped`);
      this.onEvent?.('job.failed', {
        id: job.id,
        name: job.name,
        managed: job.managed,
        trigger: job.trigger,
        error: 'no chat target',
      });
      return;
    }
    this.onEvent?.('job.fired', {
      id: job.id,
      name: job.name,
      managed: job.managed,
      trigger: job.trigger,
      prompt: job.prompt,
      chatId,
    });
    if (job.managed === 'agent') {
      // Agent jobs are remote content: prefix so a leading "/" is never
      // parsed as a bridge command, and flag the source accordingly.
      const label = job.name ?? job.id;
      this.enqueue(`[Agent job ${label}] ${job.prompt}`, chatId, 'agent-job', job.platform);
      return;
    }
    this.enqueue(job.prompt, chatId, 'job', job.platform);
  }

  // ------------------------------------------------------------ scheduling

  private _schedule(job: Job): void {
    if (!job.enabled) return;
    if (job.trigger.kind === 'once') {
      const delay = Math.max(0, Date.parse(job.trigger.at) - this.now());
      // setTimeout max is ~24.8 days; re-arm past that.
      const clamped = Math.min(delay, 2_000_000_000);
      const t = setTimeout(() => {
        this.timers.delete(job.id);
        if (job.trigger.kind === 'once' && Date.parse(job.trigger.at) > this.now()) {
          this._schedule(job); // clamp re-arm
          return;
        }
        this.flushDue();
      }, clamped);
      t.unref?.();
      this.timers.set(job.id, t);
      return;
    }
    if (job.trigger.kind === 'cron') {
      if (!cron.validate(job.trigger.expr)) {
        log.warn(`⚙️ job ${job.id} invalid cron expr: ${job.trigger.expr}`);
        return;
      }
      // Cron exprs mean the operator's timezone (config.timezone) — a
      // `0 9 * * 1-5` job is 9am for the user, not 9am in whatever zone
      // the host runs in. Without a configured timezone the expr keeps
      // the legacy system-zone interpretation.
      const task = cron.schedule(
        job.trigger.expr,
        () => {
          log.info(`⚙️ job ${job.id}${job.name ? ` (${job.name})` : ''} fired`);
          this._deliver(job);
        },
        this.timezone ? { timezone: this.timezone } : undefined
      );
      this.cronTasks.set(job.id, { task, job });
      return;
    }
    // manual: nothing to schedule
  }

  private _unschedule(id: string): void {
    const t = this.timers.get(id);
    if (t) {
      clearTimeout(t);
      this.timers.delete(id);
    }
    const entry = this.cronTasks.get(id);
    if (entry) {
      entry.task.stop();
      this.cronTasks.delete(id);
    }
  }

  // ------------------------------------------------------------ persistence

  private _persist(): void {
    this.store.set('jobs', this.jobs);
  }

  private _load(): Job[] {
    const raw = this.store.get('jobs');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (j): j is Job =>
        !!j &&
        typeof j === 'object' &&
        typeof (j as Job).id === 'string' &&
        typeof (j as Job).prompt === 'string' &&
        !!(j as Job).trigger &&
        typeof (j as Job).trigger === 'object'
    );
  }

  // ------------------------------------------------------------ /jobs command

  /** Resolve a numeric ref against the cached last /jobs listing. */
  private _resolveJobRef(arg: string): { job: Job } | { error: string } {
    if (/^\d+$/.test(arg)) {
      const cached = this.lastList;
      const fresh = cached && this.now() - cached.at < JOBS_LIST_TTL_MS ? cached.jobs : null;
      if (!fresh) return { error: '❌ No list in context · run /jobs first' };
      const hit = fresh[Number.parseInt(arg, 10) - 1];
      if (!hit) {
        return { error: `❌ No job #${arg} · ${fresh.length} in the last list` };
      }
      return { job: hit };
    }
    const job = this.get(arg);
    if (!job) return { error: `❌ No job "${arg}" · run /jobs to list` };
    return { job };
  }

  async handleCommand(text: string, chatId: number | string, platform?: string): Promise<boolean> {
    if (!text.startsWith('/jobs')) return false;
    // Only the exact command or `/jobs <sub>` — not `/jobsfoo`.
    if (!/^\/jobs(\s|$)/.test(text)) return false;
    const parts = text.slice(1).split(/\s+/);
    const sub = parts[1]?.toLowerCase();
    const rest = parts.slice(2).join(' ').trim();

    const timeRender = platformTimeRenderer(platform);
    switch (sub) {
      case undefined:
      case 'list':
        return this._cmdList(chatId, timeRender);
      case 'add':
        return this._cmdAdd(rest, chatId, platform);
      case 'run':
      case 'toggle':
      case 'rm':
      case 'delete':
      case 'remove':
        return this._cmdAction(sub, rest, chatId);
      default:
        // `/jobs <n|name>` opens the detail · running is always explicit
        // (`/jobs run` or the ⚡ Run now button). A bare number that executes
        // work is an accident waiting to happen.
        if (sub && !['help'].includes(sub)) {
          const resolved = this._resolveJobRef(sub);
          if ('job' in resolved) return this._cmdDetail(resolved.job, chatId, timeRender);
          await this.sendMessage(chatId, resolved.error);
          return true;
        }
        await this.sendMessage(chatId, this._usage());
        return true;
    }
  }

  private _usage(): string {
    return [
      '⏰ Jobs',
      '',
      '/jobs · list all jobs',
      '/jobs `<n|name>` · job detail',
      '/jobs add `[as <name>] <when> <prompt>`',
      '  when · `in 20m` `every 1h` `friday 9am` `0 9 * * 1-5` `manual`',
      '/jobs run `<n|name>` · run now',
      '/jobs toggle `<n|name>` · pause/resume',
      '/jobs rm `<n|name>` · delete',
    ].join('\n');
  }

  /** Human schedule for a trigger: cron-to-human for simple exprs. */
  private _scheduleLabel(job: Job, timeRender?: TimeRenderer): string {
    if (job.trigger.kind === 'once') {
      const ms = Date.parse(job.trigger.at);
      const plain = formatNextFire(ms, this.timezone, this.now());
      return timeRender ? timeRender(ms, plain) : plain;
    }
    if (job.trigger.kind === 'manual') return 'manual';
    return cronToHuman(job.trigger.expr) ?? `\`${job.trigger.expr}\``;
  }

  /**
   * Render the jobs list. Interactive form (buttons, drill-down) when the
   * deployment supports buttons AND the list fits the ≤ 6 rule — anything
   * larger falls back to the numbered text list (spec: the representation
   * depends exclusively on the number of options shown).
   */
  renderList(opts?: { timeRender?: TimeRenderer }): { text: string; keyboard?: Keyboard } {
    const jobs = this.list();
    this.lastList = { jobs, at: this.now() };
    if (jobs.length === 0) {
      return { text: '⏰ No jobs · /jobs add in 20m check the oven' };
    }
    if (this.buttons && jobs.length <= 6) {
      const keyboard: Keyboard = jobs.map((j) => [
        {
          text: `${j.name ?? j.id} · ${this._scheduleLabel(j, opts?.timeRender)}${j.enabled ? '' : ' ⏸'}`,
          callback_data: `ui:jo:${j.id}`,
        },
      ]);
      return { text: '⏰ Jobs · tap to manage', keyboard };
    }
    const lines = jobs.map((j, i) => {
      const owner = j.managed === 'agent' ? '🤖' : '👤';
      const name = j.name ?? j.id;
      const paused = j.enabled ? '' : ' ⏸';
      return `${i + 1}. ${owner} ${name} · ${this._scheduleLabel(j, opts?.timeRender)}${paused}`;
    });
    return {
      text: [
        `⏰ Jobs (${jobs.length})`,
        '',
        ...lines,
        '',
        '_open:_ /jobs 1',
        '_add:_ /jobs add in 20m …',
      ].join('\n'),
    };
  }

  /**
   * Render the job detail property sheet: one property per line, each led
   * by its icon. Buttons carry the actions in interactive deployments
   * (two-tap delete: confirmDelete swaps in the confirm row); text mode
   * keeps the full 3-action footer instead.
   */
  renderDetail(
    job: Job,
    confirmDelete = false,
    opts?: { timeRender?: TimeRenderer }
  ): { text: string; keyboard?: Keyboard } {
    const ref = job.name ?? job.id;
    const lines = [`⏰ ${ref}`, `⚙️ ${this._scheduleLabel(job, opts?.timeRender)}`];
    lines.push(job.enabled ? '▶️ enabled' : '⏸️ paused');
    let nextMs: number | null = null;
    if (job.enabled) {
      if (job.trigger.kind === 'once') nextMs = Date.parse(job.trigger.at);
      if (job.trigger.kind === 'cron')
        nextMs = nextCronFire(job.trigger.expr, this.now(), this.timezone);
    }
    if (nextMs) {
      const plain = formatNextFire(nextMs, this.timezone, this.now());
      lines.push(`📅 next ${opts?.timeRender ? opts.timeRender(nextMs, plain) : plain}`);
    }
    const flat = job.prompt.replace(/\n/g, ' ');
    const trunc = flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
    lines.push(`📄 "${trunc}"`);
    if (this.buttons) {
      const keyboard: Keyboard = confirmDelete
        ? [
            [{ text: '🗑 Confirm delete', callback_data: `ui:jc:${job.id}`, style: 'danger' }],
            [{ text: '◀ Back', callback_data: 'ui:jb' }],
          ]
        : [
            [
              { text: '⚡ Run now', callback_data: `ui:jr:${job.id}` },
              {
                text: job.enabled ? '⏸️ Pause' : '▶️ Resume',
                callback_data: `ui:jt:${job.id}`,
              },
            ],
            [
              { text: '🗑 Delete', callback_data: `ui:jd:${job.id}`, style: 'danger' },
              { text: '◀ Back', callback_data: 'ui:jb' },
            ],
          ];
      return { text: lines.join('\n'), keyboard };
    }
    lines.push(
      '',
      `_run:_ /jobs run ${ref}`,
      `${job.enabled ? '_pause:_' : '_resume:_'} /jobs toggle ${ref}`,
      `_delete:_ /jobs rm ${ref}`
    );
    return { text: lines.join('\n') };
  }

  private async _cmdList(chatId: number | string, timeRender?: TimeRenderer): Promise<boolean> {
    const r = this.renderList({ timeRender });
    await this.sendMessage(chatId, r.text, r.keyboard);
    return true;
  }

  /**
   * Parse `/jobs add [as <name>] <when> <prompt>`.
   * `<when>` is one of: `manual`, `every <dur>`, a 5-field cron expr,
   * or a natural/relative datetime (longest-prefix chrono match).
   */
  private _parseAdd(rest: string): {
    job?: Omit<Job, 'id' | 'createdAt' | 'enabled' | 'managed'> & { enabled?: boolean };
    error?: string;
  } {
    const tokens = rest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return { error: this._usage() };

    // Optional leading `as <name>`
    let name: string | undefined;
    if (tokens[0] === 'as' && tokens.length >= 2) {
      name = tokens[1];
      tokens.splice(0, 2);
      if (tokens.length === 0) return { error: 'Missing prompt after `as <name>`.' };
    }

    // manual
    if (tokens[0] === 'manual') {
      const prompt = tokens.slice(1).join(' ');
      if (!prompt) return { error: 'Usage: /jobs add `as <name> manual <prompt>`' };
      if (!name) return { error: 'Manual jobs need a name: /jobs add `as <name> manual <prompt>`' };
      return { job: { name, prompt, trigger: { kind: 'manual' } } };
    }

    // every <dur>  (1 or 2 tokens: "1h" or "1 hour")
    if (tokens[0] === 'every') {
      for (const span of [1, 2]) {
        if (tokens.length < 1 + span + 1) continue;
        const candidate = tokens.slice(1, 1 + span).join(' ');
        const expr = everyToCron(candidate);
        if (expr) {
          return {
            job: {
              name,
              prompt: tokens.slice(1 + span).join(' '),
              trigger: { kind: 'cron', expr },
            },
          };
        }
      }
      return {
        error:
          'Cannot express that interval as cron — use a raw 5-field expr, e.g. `/jobs add `*/45 * * * *` <prompt>`',
      };
    }

    // 5-field cron expr
    if (tokens.length >= 6) {
      const candidate = tokens.slice(0, 5).join(' ');
      const rest2 = tokens.slice(5).join(' ');
      if (cron.validate(candidate) && rest2) {
        return { job: { name, prompt: rest2, trigger: { kind: 'cron', expr: candidate } } };
      }
    }

    // once: natural/relative datetime — longest prefix that parses wins
    const now = this.now();
    const maxLead = Math.min(tokens.length - 1, MAX_WHEN_TOKENS);
    for (let i = maxLead; i >= 1; i--) {
      const candidate = tokens.slice(0, i).join(' ');
      const prompt = tokens.slice(i).join(' ');
      if (!prompt) continue;
      if (!this.timezone && needsExplicitTimezone(candidate)) continue;
      const ts = parseWhenTime(candidate, this.timezone, now);
      if (ts === null) continue;
      if (!isDurationInput(candidate) && !this._chronoCovers(candidate)) continue;
      return {
        job: {
          name,
          prompt,
          trigger: { kind: 'once', at: new Date(ts).toISOString() },
        },
      };
    }

    return {
      error:
        'Could not parse the schedule. Try `in 20m`, `every 1h`, a date like `friday 9am`, a cron expr like `0 9 * * 1-5`, or `manual`. Absolute times need `timezone` in acp-connector.jsonc or an explicit offset like -03:00.',
    };
  }

  /** True when chrono consumed the whole candidate (no partial matches). */
  private _chronoCovers(candidate: string): boolean {
    const text = candidate.trim();
    const parsed = chrono.parse(text);
    if (parsed.length === 0) return true;
    return (
      parsed.length === 1 &&
      parsed[0].index === 0 &&
      parsed[0].index + parsed[0].text.length === text.length
    );
  }

  private async _cmdAdd(
    rest: string,
    chatId: number | string,
    platform?: string
  ): Promise<boolean> {
    const parsed = this._parseAdd(rest);
    if (parsed.error || !parsed.job) {
      await this.sendMessage(chatId, parsed.error ?? this._usage());
      return true;
    }
    try {
      const job = this.create({
        ...parsed.job,
        managed: 'operator',
        // Stored as-is: Number() coercion would corrupt Discord snowflakes
        // (>2^53). The platform tag routes delivery to the right bot.
        chatId,
        platform,
      });
      const flat = job.prompt.replace(/\n/g, ' ');
      const trunc = flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
      await this.sendMessage(
        chatId,
        `⏰ ${job.name ?? job.id} · ${this._scheduleLabel(job)}\n"${trunc}"`
      );
    } catch (err) {
      await this.sendMessage(chatId, `❌ Failed to add job · ${(err as Error).message}`);
    }
    return true;
  }

  private async _cmdDetail(
    job: Job,
    chatId: number | string,
    timeRender?: TimeRenderer
  ): Promise<boolean> {
    const r = this.renderDetail(job, false, { timeRender });
    await this.sendMessage(chatId, r.text, r.keyboard);
    return true;
  }

  private async _cmdAction(
    action: string,
    rest: string,
    chatId: number | string
  ): Promise<boolean> {
    const ref = rest.trim();
    if (!ref) {
      await this.sendMessage(chatId, `Usage: /jobs ${action} \`<n|name>\``);
      return true;
    }
    const resolved = this._resolveJobRef(ref);
    if ('error' in resolved) {
      await this.sendMessage(chatId, resolved.error);
      return true;
    }
    const job = resolved.job;
    const label = job.name ?? job.id;

    if (action === 'run') {
      this.run(job.id);
      await this.sendMessage(chatId, `⚡ ${label} · running`);
      return true;
    }
    if (action === 'toggle') {
      const enabled = this.toggle(job.id);
      await this.sendMessage(
        chatId,
        `${enabled ? '▶' : '⏸'} ${label} · ${enabled ? 'resumed' : 'paused'}`
      );
      return true;
    }
    // rm / delete / remove
    this.remove(job.id);
    await this.sendMessage(chatId, `🗑 ${label} · deleted`);
    return true;
  }
}
