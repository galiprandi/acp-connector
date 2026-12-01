/**
 * Polling retry policy for the Telegram supervisor.
 *
 * A dead getUpdates pump used to be terminal — the process stayed alive
 * and /health green while the bot was permanently deaf (a 30s restart race
 * once cost 7h of downtime). The pump runner now classifies the failure
 * and restarts with capped exponential backoff + jitter, forever: a 409
 * is almost always a transient race (restart overlap, cold boot, host
 * migration) and the token frees itself within a minute.
 */

export type PollErrorLane = 'conflict' | 'transient' | 'fatal';

/** 409 — another poller holds the token; the race usually resolves in ~1min. */
const CONFLICT_SERIES = [10_000, 30_000, 60_000, 120_000, 300_000];
const CONFLICT_CEILING = 300_000;
/** Network blips, timeouts, 429, 5xx — fast lane, tighter ceiling. */
const TRANSIENT_SERIES = [5_000, 15_000, 30_000, 60_000];
const TRANSIENT_CEILING = 120_000;
/** 401/404 — token invalid or revoked; only an operator can fix it. */
const FATAL_DELAY = 300_000;

const JITTER = 0.2;

/**
 * Lane for a pump-killing error, classified structurally so tests and
 * library errors both work. Unknowns land in the transient lane — most
 * unrecognized failures are network-shaped, and the 2min ceiling plus the
 * 5-minute health escalation bound the cost of a misclassification.
 */
export function classifyPollError(err: unknown): PollErrorLane {
  const code = (err as { errorCode?: unknown } | null)?.errorCode;
  if (code === 409) return 'conflict';
  if (code === 401 || code === 404) return 'fatal';
  return 'transient';
}

/**
 * Delay before restart attempt `attempt` (1-based) in the given lane,
 * with ±20% jitter so a fleet cold-booting together doesn't retry in
 * lockstep. `random` injectable for deterministic tests.
 */
export function pollRetryDelayMs(
  lane: PollErrorLane,
  attempt: number,
  random: () => number = Math.random
): number {
  let base: number;
  if (lane === 'fatal') {
    base = FATAL_DELAY;
  } else {
    const series = lane === 'conflict' ? CONFLICT_SERIES : TRANSIENT_SERIES;
    const ceiling = lane === 'conflict' ? CONFLICT_CEILING : TRANSIENT_CEILING;
    base = series[Math.min(Math.max(attempt, 1), series.length) - 1];
    if (attempt > series.length) base = ceiling;
  }
  const factor = 1 - JITTER + random() * JITTER * 2;
  return Math.round(base * factor);
}
