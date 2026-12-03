import { describe, expect, it, vi } from 'vitest';
import { BridgeBot } from '../src/bot.js';

/**
 * Working-draft tests: the 'Working.' placeholder created at turn start is the
 * feedback backbone — first content flush edits it, and a draft that
 * never receives content is deleted rather than left rotting in the chat.
 */

function fakeTransport() {
  return {
    platform: 'telegram',
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    send: vi.fn(async () => [null, { messageId: 111 }]),
    edit: vi.fn(async () => [null, undefined]),
    react: vi.fn(async () => [null, undefined]),
    answerCallback: vi.fn(async () => [null, undefined]),
    typing: vi.fn(async () => [null, undefined]),
    deleteMessage: vi.fn(async () => [null, undefined]),
    registerCommands: vi.fn(async () => [null, undefined]),
    health: () => ({ ok: true }),
  };
}

function fakeAcp(script: Array<{ text?: string; delayMs?: number }>) {
  // Each script entry is an update the agent emits; the turn ends after
  // the last one. `{text}` produces an agent_message_chunk.
  return {
    prompt: vi.fn(async () => {}),
    nextUpdate: (() => {
      let i = 0;
      return async () => {
        if (i < script.length) {
          const step = script[i++];
          if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
          if (step.text !== undefined) {
            return {
              kind: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: step.text },
              },
            };
          }
          return { kind: 'update', update: null };
        }
        return { kind: 'stop', stopReason: 'end_turn' };
      };
    })(),
    modes: null,
    configOptions: null,
    sessionId: 'sess',
  };
}

function makeBot(transport: ReturnType<typeof fakeTransport>, acp: unknown, streaming = true) {
  return new BridgeBot({
    acp: acp as never,
    transport: transport as never,
    allowedChatIds: [123],
    agentCmd: 'x',
    streaming,
  });
}

async function runTurn(bot: unknown): Promise<void> {
  (
    bot as never as { _enqueueUserMessage(c: number, m: number, t: string): void }
  )._enqueueUserMessage(123, 1, 'hola');
  // Wait until the queue drains (busy flips false).
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (!(bot as never as { busy: boolean }).busy) {
      await new Promise((r) => setTimeout(r, 100));
      return;
    }
  }
}

describe('working draft (immediate Working. placeholder)', () => {
  it('creates the draft immediately at turn start, before any content', async () => {
    const transport = fakeTransport();
    const acp = fakeAcp([{ text: 'respuesta', delayMs: 900 }]);
    const bot = makeBot(transport, acp);
    await runTurn(bot);
    // The first send must be the placeholder — content edits reuse it.
    const firstSendText = transport.send.mock.calls[0][1] as string;
    expect(firstSendText).toBe('Working.');
    // The streamed content must EDIT message 111, not send a new message.
    const editTexts = transport.edit.mock.calls.map((c) => c[2] as string);
    expect(editTexts.some((t) => t.includes('respuesta'))).toBe(true);
    expect(transport.edit.mock.calls.every((c) => c[1] === 111)).toBe(true);
    // No deletion: the draft carries real content.
    expect(transport.deleteMessage).not.toHaveBeenCalled();
  });

  it('deletes the bare placeholder when the turn ends with no content', async () => {
    const transport = fakeTransport();
    const acp = fakeAcp([{ delayMs: 300 }]);
    const bot = makeBot(transport, acp);
    await runTurn(bot);
    expect(transport.send.mock.calls[0][1]).toBe('Working.');
    expect(transport.deleteMessage).toHaveBeenCalledWith(123, 111);
  });

  it('does not create a placeholder when streaming is disabled', async () => {
    const transport = fakeTransport();
    const acp = fakeAcp([{ text: 'respuesta', delayMs: 100 }]);
    const bot = makeBot(transport, acp, false);
    await runTurn(bot);
    const firstSendText = transport.send.mock.calls[0]?.[1] as string | undefined;
    expect(firstSendText).not.toBe('Working.');
  });
});
