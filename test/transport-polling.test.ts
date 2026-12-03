import { describe, expect, it, vi } from 'vitest';
import { type TelegramLike, TelegramTransport } from '../src/transport/telegram.js';

function pollError(errorCode: number, description: string): Error & { errorCode: number } {
  const e = new Error(`${errorCode}: ${description}`) as Error & { errorCode: number };
  e.errorCode = errorCode;
  return e;
}

/**
 * Fake bot whose startPolling follows a script: Error entries reject the
 * pump (fatal error), 'hang' keeps it running forever (healthy pump).
 */
function scriptedBot(script: Array<'hang' | Error>) {
  let calls = 0;
  let rejectCurrentPump: ((err: Error) => void) | null = null;
  const handlers = new Map<string, (ctx: unknown) => unknown>();
  const fake = {
    api: {
      sendMessage: vi.fn(async () => ({ message_id: 1 })),
      editMessageText: vi.fn(async () => true),
      setMessageReaction: vi.fn(async () => true),
      answerCallbackQuery: vi.fn(async () => true),
      sendChatAction: vi.fn(async () => true),
      setMyCommands: vi.fn(async () => true),
      getFile: vi.fn(async () => ({ file_path: 'x' })),
      sendPhoto: vi.fn(async () => ({ message_id: 1 })),
      sendDocument: vi.fn(async () => ({ message_id: 1 })),
      getUpdates: vi.fn(async () => []),
      deleteWebhook: vi.fn(async () => true),
      deleteMessage: vi.fn(async () => true),
      sendMessageDraft: vi.fn(async () => true),
    },
    on(kind: string, handler: (ctx: unknown) => unknown) {
      handlers.set(kind, handler);
    },
    catch: vi.fn(),
    startPolling: vi.fn(() => {
      const step = script[Math.min(calls++, script.length - 1)];
      if (step instanceof Error) return Promise.reject(step);
      // Healthy pump: pending forever, but externally killable to simulate
      // a mid-run death (a competitor grabbing the token, network collapse).
      return new Promise<void>((_resolve, reject) => {
        rejectCurrentPump = reject;
      });
    }),
    stop: vi.fn(),
    killPump(err: Error) {
      rejectCurrentPump?.(err);
    },
  };
  return fake as unknown as TelegramLike & { killPump(err: Error): void };
}

function makeTransport(
  bot: TelegramLike,
  script: { now?: () => number } = {}
): {
  transport: TelegramTransport;
  delays: number[];
} {
  const delays: number[] = [];
  const transport = new TelegramTransport(bot, 'token', {
    now: script.now,
    sleep: async (ms) => {
      delays.push(ms);
    },
    random: () => 0.5,
  });
  return { transport, delays };
}

const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

describe('TelegramTransport polling supervisor', () => {
  it('retries a 409 conflict with escalating backoff instead of giving up', async () => {
    const bot = scriptedBot([
      pollError(409, 'Conflict: terminated by other getUpdates request'),
      pollError(409, 'Conflict: terminated by other getUpdates request'),
      'hang',
    ]);
    const { transport, delays } = makeTransport(bot);
    await transport.start({});
    await flush();
    expect(bot.startPolling).toHaveBeenCalledTimes(3);
    expect(delays.length).toBe(2);
    expect(delays[0]).toBe(10_000);
    expect(delays[1]).toBe(30_000);
  });

  it('recovers: after the competing poller exits, polling latches on its own', async () => {
    // Simulates acceptance scenario: a second instance conflicts while the
    // first is alive, then the first dies and the second latches alone.
    const bot = scriptedBot([
      pollError(409, 'Conflict: terminated by other getUpdates request'),
      pollError(409, 'Conflict: terminated by other getUpdates request'),
      pollError(409, 'Conflict: terminated by other getUpdates request'),
      'hang',
    ]);
    const now = 1_000_000;
    const { transport } = makeTransport(bot, { now: () => now });
    await transport.start({});
    await flush();
    expect(bot.startPolling).toHaveBeenCalledTimes(4);
    // Simulate successful poll cycles flowing through the wrapped api.
    await (bot.api as { getUpdates(): Promise<unknown> }).getUpdates();
    const health = transport.health().polling;
    expect(health?.state).toBe('ok');
    expect(health?.consecutiveFailures).toBe(0);
    expect(health?.lastError).toBeNull();
  });

  it('resets the backoff counter completely after a successful poll', async () => {
    const bot = scriptedBot([
      pollError(409, 'Conflict'),
      pollError(409, 'Conflict'),
      'hang',
      'hang',
      'hang',
    ]);
    const { transport, delays } = makeTransport(bot);
    await transport.start({});
    await flush();
    expect(delays).toEqual([10_000, 30_000]);
    expect(transport.health().polling?.state).toBe('degraded');
    // A successful poll cycle resets everything — even before the pump dies again.
    await (bot.api as { getUpdates(): Promise<unknown> }).getUpdates();
    expect(transport.health().polling?.state).toBe('ok');
    expect(transport.health().polling?.consecutiveFailures).toBe(0);
    // The pump dies mid-run with another 409 — the backoff must restart
    // from the first step, not continue escalating.
    bot.killPump(pollError(409, 'Conflict'));
    await flush();
    expect(delays).toEqual([10_000, 30_000, 10_000]);
  });

  it('reports degraded while retrying and error after 5 minutes without latching', async () => {
    let now = 1_000_000;
    const bot = scriptedBot([pollError(409, 'Conflict'), 'hang']);
    const { transport } = makeTransport(bot, { now: () => now });
    await transport.start({});
    await flush();
    const h1 = transport.health().polling;
    expect(h1?.state).toBe('degraded');
    expect(h1?.consecutiveFailures).toBe(1);
    expect(h1?.lastError).toContain('409');
    expect(h1?.lastSuccessfulPollAt).toBeNull();
    // Still within 5 minutes of start — degraded, not error.
    now += 4 * 60_000;
    expect(transport.health().polling?.state).toBe('degraded');
    // Past 5 minutes without a successful poll — error.
    now += 2 * 60_000;
    expect(transport.health().polling?.state).toBe('error');
  });

  it('treats 401 as fatal: error state immediately, retries no faster than every 5 minutes', async () => {
    const bot = scriptedBot([
      pollError(401, 'Unauthorized'),
      pollError(401, 'Unauthorized'),
      pollError(401, 'Unauthorized'),
      'hang',
    ]);
    const { transport, delays } = makeTransport(bot);
    await transport.start({});
    await flush();
    for (const d of delays) expect(d).toBe(300_000);
    expect(transport.health().polling?.state).toBe('error');
  });

  it('uses the faster lane for transient network errors', async () => {
    const bot = scriptedBot([new Error('fetch failed'), new Error('fetch failed'), 'hang']);
    const { transport, delays } = makeTransport(bot);
    await transport.start({});
    await flush();
    expect(delays).toEqual([5_000, 15_000]);
  });

  it('stops retrying after stop()', async () => {
    const bot = scriptedBot([pollError(409, 'Conflict'), pollError(409, 'Conflict'), 'hang']);
    const { transport } = makeTransport(bot);
    await transport.start({});
    await flush();
    const before = (bot.startPolling as ReturnType<typeof vi.fn>).mock.calls.length;
    transport.stop();
    await flush();
    expect((bot.startPolling as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
  });

  it('exposes ISO lastSuccessfulPollAt after a successful poll', async () => {
    const bot = scriptedBot(['hang']);
    const { transport } = makeTransport(bot);
    await transport.start({});
    await (bot.api as { getUpdates(): Promise<unknown> }).getUpdates();
    const at = transport.health().polling?.lastSuccessfulPollAt;
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
