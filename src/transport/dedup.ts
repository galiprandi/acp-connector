/**
 * Repetition collapse for transport error logging. A hung turn keeps the
 * typing loop firing every 4s; when the network is down each failure used
 * to log a fresh warn — ~900 identical lines/hour burying real errors.
 * Identical errors inside the window are counted, and the next visible
 * line carries the suppressed tally.
 */
export class ErrorDedup {
  private lastKey: string | null = null;
  private lastLoggedAt = 0;
  private suppressed = 0;

  constructor(private readonly windowMs = 60_000) {}

  /**
   * Returns the text to log for this error, or null when it repeats the
   * previous one inside the window and should be silently counted.
   */
  track(kind: string, message: string, now = Date.now()): string | null {
    const key = `${kind}:${message}`;
    if (key === this.lastKey && now - this.lastLoggedAt < this.windowMs) {
      this.suppressed++;
      return null;
    }
    const repeated = key === this.lastKey ? this.suppressed : 0;
    this.suppressed = 0;
    this.lastKey = key;
    this.lastLoggedAt = now;
    return repeated > 0 ? `${message} (repeated x${repeated})` : message;
  }
}
