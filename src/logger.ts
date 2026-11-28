/**
 * Minimal level-filtered logger. Zero dependencies.
 * Levels: error(0) < warn(1) < info(2) < debug(3).
 * `error` always prints; everything else is filtered by the configured level.
 */

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

let currentLevel = ORDER.info;

export function setLogLevel(level: LogLevel | undefined): void {
  currentLevel = ORDER[level ?? 'info'] ?? ORDER.info;
}

/**
 * Human-readable error string that includes the underlying `cause`
 * (e.g. undici's `fetch failed` hides the real reason there).
 */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    const suffix = code ? ` [${code}]` : '';
    return `${err.message}: ${cause.message}${suffix}`;
  }
  if (cause) return `${err.message}: ${String(cause)}`;
  return err.message;
}

export type LogContext = Record<string, string | number | undefined>;

export interface Logger {
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  child: (ctx: LogContext) => Logger;
}

/**
 * Every line carries an ISO timestamp — without one the timeline of a
 * hung turn (when did it start, when was cancel requested) cannot be
 * reconstructed from production logs. Child loggers add structured
 * context (platform, masked chat, source) after the timestamp.
 */
function makeLogger(ctx?: LogContext): Logger {
  const stamp = (): string[] => {
    const ts = `[${new Date().toISOString()}]`;
    if (!ctx) return [ts];
    const parts = Object.entries(ctx)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    return parts ? [ts, `[${parts}]`] : [ts];
  };
  return {
    error: (...args: unknown[]): void => {
      console.error(...stamp(), ...args);
    },
    warn: (...args: unknown[]): void => {
      if (currentLevel >= ORDER.warn) console.warn(...stamp(), ...args);
    },
    info: (...args: unknown[]): void => {
      if (currentLevel >= ORDER.info) console.log(...stamp(), ...args);
    },
    debug: (...args: unknown[]): void => {
      if (currentLevel >= ORDER.debug) console.log(...stamp(), ...args);
    },
    child: (childCtx: LogContext): Logger => makeLogger({ ...ctx, ...childCtx }),
  };
}

export const log: Logger = makeLogger();
