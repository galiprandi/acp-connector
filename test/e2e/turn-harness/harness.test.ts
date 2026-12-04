import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AcpClient } from '../../../src/acp-client.js';
import { BridgeBot } from '../../../src/bot.js';
import { createTelegramTransport } from '../../../src/transport/telegram.js';

/**
 * Full-turn live harness — the definitive pre-release smoke. Reproduces a
 * production turn end-to-end with REAL everything:
 *
 *   real agent process (devin acp by default) + real BridgeBot + real
 *   Telegram transport + real Telegram API.
 *
 * It exists because unit tests mock the transport and the matrix mocks
 * Telegram — the v0.28.x streaming regression (updates consumed in a
 * terminal burst, drafts never showing content) lived exactly in that
 * untested integration seam. Opt-in only:
 *
 *   ACP_TURN_HARNESS=1 pnpm vitest run test/e2e/turn-harness
 *
 * Credentials resolve like the telegram-contract smoke: TG_CONTRACT_TOKEN /
 * TG_CONTRACT_CHAT env vars, or /tmp/tg-token + /tmp/tg-chat files.
 * Use a dedicated test bot token — never run this against a bot whose
 * token is in production use (the harness does not poll, but be safe).
 * Override the agent with TURN_AGENT_CMD (default: 'devin acp').
 *
 * What it asserts — the exact regressions it was born from:
 *   1. session updates flow BEFORE the turn ends (streaming actually streams)
 *   2. content reaches the draft mid-turn, not in a terminal burst
 *   3. zero draft API errors during the whole turn
 *   4. the final message is delivered
 *
 * The prompt forces a long turn (web search + reasoning) so timing
 * assertions have room to be meaningful. Drafts are ephemeral — the only
 * visible residue in the chat is the final answer message.
 */

const OPT_IN = process.env.ACP_TURN_HARNESS === '1';

function credential(env: string | undefined, path: string): string | null {
  if (env) return env;
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

const TOKEN = credential(process.env.TG_CONTRACT_TOKEN, '/tmp/tg-token');
const CHAT_RAW = credential(process.env.TG_CONTRACT_CHAT, '/tmp/tg-chat');
const CHAT = CHAT_RAW ? Number(CHAT_RAW) : null;
const AGENT_CMD = process.env.TURN_AGENT_CMD || 'devin acp';

interface TimedEvent {
  t: number;
  kind: string;
  detail?: string;
}

describe.skipIf(!OPT_IN || !TOKEN || !CHAT)('turn harness (live agent + live telegram)', () => {
  it('streams a full production turn end-to-end', async () => {
    const events: TimedEvent[] = [];
    const t0 = Date.now();
    const now = () => Date.now() - t0;
    const mark = (kind: string, detail?: string) => events.push({ t: now(), kind, detail });

    const acp = new AcpClient({ agentCmd: AGENT_CMD, cwd: '/tmp' } as never);
    await acp.start();
    mark('agent-started', `session ${acp.sessionId}`);

    // Spy: record every session update as it is consumed.
    const origNext = acp.nextUpdate.bind(acp);
    (acp as never).nextUpdate = async () => {
      const u = await origNext();
      const su = (u as { update?: { sessionUpdate?: string } }).update?.sessionUpdate;
      if (su) mark(`update:${su}`);
      return u;
    };

    const transport = createTelegramTransport(TOKEN as string);
    // Spy: record every draft send with its outcome.
    const origDraft = transport.sendDraft.bind(transport);
    (transport as never).sendDraft = async (...a: unknown[]) => {
      const r = await (origDraft as (...x: unknown[]) => unknown)(...a);
      const [err] = r as [{ kind?: string; message?: string } | null, unknown];
      mark('draft:plain', err ? `ERR ${err.kind}:${err.message}` : 'ok');
      return r;
    };
    const origRich = transport.sendRichDraft.bind(transport);
    (transport as never).sendRichDraft = async (...a: unknown[]) => {
      const rich = (a as unknown[])[2] as { blocks?: unknown[] };
      const r = await (origRich as (...x: unknown[]) => unknown)(...a);
      const [err] = r as [{ kind?: string; message?: string } | null, unknown];
      mark(
        'draft:rich',
        err ? `ERR ${err.kind}:${err.message}` : `ok blocks=${rich.blocks?.length ?? 0}`
      );
      return r;
    };
    const origSend = transport.send.bind(transport);
    (transport as never).send = async (...a: unknown[]) => {
      const r = await (origSend as (...x: unknown[]) => unknown)(...a);
      mark('final-message');
      return r;
    };

    const bot = new BridgeBot({
      acp: acp as never,
      transport: transport as never,
      allowedChatIds: [CHAT as number],
      agentCmd: AGENT_CMD,
      showThoughts: true,
      showTools: true,
      showPlan: true,
      streaming: true,
    } as never);

    // NOTE: no bot.start() — we inject the prompt directly. Skipping
    // start() means zero polling, so a production bot using the same
    // token is never disturbed.
    const turnEnd = new Promise<void>((resolve) => {
      void bot.enqueuePrompt(
        'Use web search to find the current Bitcoin price, think it through, and give me a 2-sentence answer.',
        CHAT as never,
        undefined,
        () => {
          mark('turn-end');
          resolve();
        }
      );
    });

    await turnEnd;
    try {
      await acp.kill();
    } catch {
      // agent teardown is best-effort in a smoke
    }

    const timeline = events.map((e) => `${(e.t / 1000).toFixed(1)}s ${e.kind} ${e.detail ?? ''}`);
    console.log(`\n--- turn timeline ---\n${timeline.join('\n')}\n---\n`);

    const turnEndT = events.find((e) => e.kind === 'turn-end')?.t;
    expect(turnEndT, 'turn never completed').toBeDefined();

    // Regression 1 (the v0.28.x streaming bug): updates must be consumed
    // BEFORE the turn ends. With the bug they all arrive in a burst after
    // prompt resolution, so the gap collapses to ~0.
    const firstContent = events.find((e) =>
      /^update:(agent_thought_chunk|agent_message_chunk|tool_call|plan)/.test(e.kind)
    );
    expect(firstContent, 'no content updates were consumed at all').toBeDefined();
    const lead = (turnEndT as number) - (firstContent as TimedEvent).t;
    expect(
      lead,
      `first content update arrived only ${lead}ms before turn end — terminal burst regression`
    ).toBeGreaterThan(2000);

    // Regression 2: content must reach the draft mid-turn.
    const richOk = events.filter(
      (e) => e.kind === 'draft:rich' && e.detail?.startsWith('ok') && e.t < (turnEndT as number)
    );
    expect(richOk.length, 'no rich draft content reached Telegram before turn end').toBeGreaterThan(
      0
    );

    // Regression 3: zero draft API errors during the whole turn.
    const draftErrors = events.filter(
      (e) => e.kind.startsWith('draft:') && e.detail?.startsWith('ERR')
    );
    expect(
      draftErrors,
      `draft API errors: ${draftErrors.map((e) => e.detail).join('; ')}`
    ).toHaveLength(0);

    // Regression 4: the final message is delivered.
    expect(
      events.some((e) => e.kind === 'final-message'),
      'final message never sent'
    ).toBe(true);
  }, 180000);
});
