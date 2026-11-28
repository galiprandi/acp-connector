import { afterEach, describe, expect, it, vi } from 'vitest';
import { log, setLogLevel } from '../src/logger.js';

describe('logger', () => {
  afterEach(() => {
    setLogLevel('info');
    vi.restoreAllMocks();
  });

  it('defaults to info level (log + warn + error, no debug)', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setLogLevel(undefined);
    log.info('a');
    log.warn('b');
    log.error('c');
    log.debug('d');
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'a');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'b');
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'c');
    expect(logSpy).not.toHaveBeenCalledWith(expect.anything(), 'd');
  });

  it('prefixes every line with an ISO timestamp', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    log.info('hello');
    const stamp = logSpy.mock.calls[0][0] as string;
    expect(stamp).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]$/);
  });

  it('child logger adds context after the timestamp', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    log.child({ platform: 'telegram', chat: '…1234' }).info('turn started');
    const [stamp, ctx, msg] = logSpy.mock.calls[0] as [string, string, string];
    expect(stamp).toMatch(/^\[\d{4}-/);
    expect(ctx).toBe('[platform=telegram chat=…1234]');
    expect(msg).toBe('turn started');
  });

  it('child context merges and omits undefined values', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    log.child({ platform: 'discord' }).child({ chat: '…99', source: undefined }).info('x');
    const ctx = logSpy.mock.calls[0][1] as string;
    expect(ctx).toBe('[platform=discord chat=…99]');
  });

  it('error level only prints errors', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setLogLevel('error');
    log.info('a');
    log.warn('b');
    log.error('c');
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'c');
  });

  it('debug level prints everything', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    setLogLevel('debug');
    log.info('a');
    log.debug('b');
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'a');
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'b');
  });

  it('unknown level falls back to info', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // biome-ignore lint/suspicious/noExplicitAny: testing invalid runtime value
    setLogLevel('bogus' as any);
    log.info('a');
    log.debug('b');
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[/), 'a');
    expect(logSpy).not.toHaveBeenCalledWith(expect.anything(), 'b');
  });
});
