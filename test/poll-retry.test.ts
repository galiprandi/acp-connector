import { describe, expect, it } from 'vitest';
import { classifyPollError, pollRetryDelayMs } from '../src/transport/poll-retry.js';

const noJitter = () => 0.5; // centered — jitter factor exactly 1.0

describe('classifyPollError', () => {
  it('classifies 409 as conflict', () => {
    expect(classifyPollError({ errorCode: 409, message: '409: Conflict' })).toBe('conflict');
  });

  it('classifies 401 and 404 as fatal', () => {
    expect(classifyPollError({ errorCode: 401, message: '401: Unauthorized' })).toBe('fatal');
    expect(classifyPollError({ errorCode: 404, message: '404: Not Found' })).toBe('fatal');
  });

  it('classifies 429, 5xx and network errors as transient', () => {
    expect(classifyPollError({ errorCode: 429, message: '429: Too Many Requests' })).toBe(
      'transient'
    );
    expect(classifyPollError({ errorCode: 502, message: '502: Bad Gateway' })).toBe('transient');
    expect(classifyPollError(new Error('fetch failed'))).toBe('transient');
    expect(classifyPollError(new Error('ECONNRESET'))).toBe('transient');
  });

  it('classifies unknown errors as transient', () => {
    expect(classifyPollError(new Error('something weird'))).toBe('transient');
    expect(classifyPollError({ errorCode: 400, message: '400: Bad Request' })).toBe('transient');
  });
});

describe('pollRetryDelayMs', () => {
  it('conflict lane follows 10s, 30s, 1m, 2m, 5m then ceilings at 5m', () => {
    expect(pollRetryDelayMs('conflict', 1, noJitter)).toBe(10_000);
    expect(pollRetryDelayMs('conflict', 2, noJitter)).toBe(30_000);
    expect(pollRetryDelayMs('conflict', 3, noJitter)).toBe(60_000);
    expect(pollRetryDelayMs('conflict', 4, noJitter)).toBe(120_000);
    expect(pollRetryDelayMs('conflict', 5, noJitter)).toBe(300_000);
    expect(pollRetryDelayMs('conflict', 6, noJitter)).toBe(300_000);
    expect(pollRetryDelayMs('conflict', 20, noJitter)).toBe(300_000);
  });

  it('transient lane follows 5s, 15s, 30s, 1m then ceilings at 2m', () => {
    expect(pollRetryDelayMs('transient', 1, noJitter)).toBe(5_000);
    expect(pollRetryDelayMs('transient', 2, noJitter)).toBe(15_000);
    expect(pollRetryDelayMs('transient', 3, noJitter)).toBe(30_000);
    expect(pollRetryDelayMs('transient', 4, noJitter)).toBe(60_000);
    expect(pollRetryDelayMs('transient', 5, noJitter)).toBe(120_000);
    expect(pollRetryDelayMs('transient', 12, noJitter)).toBe(120_000);
  });

  it('fatal lane retries at most every 5 minutes regardless of attempt', () => {
    expect(pollRetryDelayMs('fatal', 1, noJitter)).toBe(300_000);
    expect(pollRetryDelayMs('fatal', 2, noJitter)).toBe(300_000);
    expect(pollRetryDelayMs('fatal', 9, noJitter)).toBe(300_000);
  });

  it('applies jitter within ±20% of the base delay', () => {
    for (let i = 0; i < 200; i++) {
      const d = pollRetryDelayMs('conflict', 1, Math.random);
      expect(d).toBeGreaterThanOrEqual(8_000);
      expect(d).toBeLessThanOrEqual(12_000);
    }
  });

  it('jitter extremes hit the exact bounds', () => {
    expect(pollRetryDelayMs('conflict', 1, () => 0)).toBe(8_000);
    expect(pollRetryDelayMs('conflict', 1, () => 0.99999)).toBeLessThanOrEqual(12_000);
  });
});
