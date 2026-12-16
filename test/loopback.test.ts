import { describe, expect, it, vi } from 'vitest';
import { LoopbackBot } from '../src/loopback.ts';

function makeAcp(chunks: string[] = ['hello']) {
  const updates = chunks.map((text) => ({
    kind: 'update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  }));
  updates.push({ kind: 'stop' });
  return {
    prompt: vi.fn(async () => {}),
    nextUpdate: vi.fn(async () => updates.shift() ?? { kind: 'stop' }),
  };
}

describe('LoopbackBot', () => {
  it('processes a prompt and resolves onComplete with the response', async () => {
    const acp = makeAcp(['hello ', 'world']);
    const bot = new LoopbackBot(acp as never);
    const done = vi.fn();
    await bot.enqueuePrompt('task', undefined, undefined, done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith('hello world', undefined));
    expect(acp.prompt).toHaveBeenCalledWith('task');
  });

  it('serializes prompts — second waits for the first', async () => {
    const order: string[] = [];
    const acp = {
      prompt: vi.fn(async (t: string) => {
        order.push(`start:${t}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end:${t}`);
      }),
      nextUpdate: vi.fn(async () => ({ kind: 'stop' })),
    };
    const bot = new LoopbackBot(acp as never);
    await bot.enqueuePrompt('first');
    await bot.enqueuePrompt('second');
    await vi.waitFor(() => expect(order).toHaveLength(4));
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
  });

  it('resolves onComplete with the error when the agent fails', async () => {
    const acp = {
      prompt: vi.fn(async () => {
        throw new Error('agent down');
      }),
      nextUpdate: vi.fn(),
    };
    const bot = new LoopbackBot(acp as never);
    const done = vi.fn();
    await bot.enqueuePrompt('task', undefined, undefined, done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith('', 'agent down'));
  });

  it('runs commands for operator sources (http/cron/routine) but never for a2a content', async () => {
    const acp = makeAcp();
    const bot = new LoopbackBot(acp as never);
    const onCommand = vi.fn(async () => true);
    bot.setCommandHandler(onCommand);

    await bot.enqueuePrompt('/a2a status', undefined, undefined, undefined, 'http');
    expect(onCommand).toHaveBeenCalled();

    onCommand.mockClear();
    acp.prompt.mockClear();
    await bot.enqueuePrompt('/a2a approve evil', undefined, undefined, undefined, 'a2a');
    await vi.waitFor(() => expect(acp.prompt).toHaveBeenCalledWith('/a2a approve evil'));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('stop resolves queued callbacks with queue cleared', async () => {
    let releaseFirst!: () => void;
    const acp = {
      prompt: vi.fn((task: string) => {
        if (task === 'first') {
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve();
      }),
      nextUpdate: vi.fn(async () => ({ kind: 'stop' })),
    };
    const bot = new LoopbackBot(acp as never);
    const firstDone = vi.fn();
    const q1 = vi.fn();
    const q2 = vi.fn(() => {
      throw new Error('callback boom');
    });
    await bot.enqueuePrompt('first', undefined, undefined, firstDone);
    await vi.waitFor(() => expect(acp.prompt).toHaveBeenCalledWith('first'));
    await bot.enqueuePrompt('q1', undefined, undefined, q1);
    await bot.enqueuePrompt('q2', undefined, undefined, q2);

    expect(() => bot.stop()).not.toThrow();
    expect(q1).toHaveBeenCalledWith('', 'queue cleared');
    expect(q2).toHaveBeenCalledWith('', 'queue cleared');

    releaseFirst();
    await vi.waitFor(() => expect(firstDone).toHaveBeenCalledWith('', undefined));
    expect(acp.prompt).toHaveBeenCalledTimes(1);
  });

  it('stop while waiting for the shared turn frees the lock and resolves queued callbacks', async () => {
    let held = false;
    let releaseHold: (() => void) | undefined;
    const waiters: Array<() => void> = [];
    const acp = {
      prompt: vi.fn((task: string) => {
        if (task === 'hold') {
          return new Promise<void>((resolve) => {
            releaseHold = resolve;
          });
        }
        return Promise.resolve();
      }),
      nextUpdate: vi.fn(async () => ({ kind: 'stop' })),
      acquireTurn: () =>
        new Promise<() => void>((resolve) => {
          const grant = () => {
            held = true;
            let released = false;
            resolve(() => {
              if (released) return;
              released = true;
              held = false;
              waiters.shift()?.();
            });
          };
          if (!held && waiters.length === 0) grant();
          else waiters.push(grant);
        }),
    };
    const botA = new LoopbackBot(acp as never);
    const botB = new LoopbackBot(acp as never);
    const holdDone = vi.fn();
    const queuedDone = vi.fn();
    await botA.enqueuePrompt('hold', undefined, undefined, holdDone);
    await vi.waitFor(() => expect(acp.prompt).toHaveBeenCalledWith('hold'));
    await botB.enqueuePrompt('queued', undefined, undefined, queuedDone);
    botB.stop();
    expect(queuedDone).toHaveBeenCalledWith('', 'queue cleared');
    releaseHold?.();
    await vi.waitFor(() => expect(holdDone).toHaveBeenCalledWith('', undefined));

    // The lock was released cleanly while botB's queue was empty.
    const again = vi.fn();
    await botB.enqueuePrompt('after', undefined, undefined, again);
    await vi.waitFor(() => expect(again).toHaveBeenCalledWith('', undefined));
  });

  it('serializes turns across two bots sharing one ACP client', async () => {
    let held = false;
    const waiters: Array<() => void> = [];
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const acp = {
      prompt: vi.fn(async (task: string) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${task}`);
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end:${task}`);
        active--;
      }),
      nextUpdate: vi.fn(async () => ({ kind: 'stop' })),
      acquireTurn: () =>
        new Promise<() => void>((resolve) => {
          const grant = () => {
            held = true;
            let released = false;
            resolve(() => {
              if (released) return;
              released = true;
              held = false;
              waiters.shift()?.();
            });
          };
          if (!held && waiters.length === 0) grant();
          else waiters.push(grant);
        }),
    };
    const botA = new LoopbackBot(acp as never);
    const botB = new LoopbackBot(acp as never);
    const doneA = vi.fn();
    const doneB = vi.fn();
    await botA.enqueuePrompt('A', undefined, undefined, doneA);
    await botB.enqueuePrompt('B', undefined, undefined, doneB);
    await vi.waitFor(() => expect(order).toHaveLength(4));
    expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B']);
    expect(maxActive).toBe(1);
    expect(doneA).toHaveBeenCalledWith('', undefined);
    expect(doneB).toHaveBeenCalledWith('', undefined);
  });

  it('auto-approves the first allow* permission option', () => {
    const bot = new LoopbackBot(makeAcp() as never);
    const res = bot._handlePermission({
      options: [
        { kind: 'reject_once', optionId: 'r1' },
        { kind: 'allow_once', optionId: 'a1' },
      ],
    });
    expect(res).toEqual({ outcome: { outcome: 'selected', optionId: 'a1' } });
  });

  it('cancels when no allow option exists', () => {
    const bot = new LoopbackBot(makeAcp() as never);
    const res = bot._handlePermission({ options: [{ kind: 'reject_always', optionId: 'r' }] });
    expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
