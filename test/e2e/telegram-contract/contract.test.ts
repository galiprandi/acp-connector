import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTelegramTransport } from '../../../src/transport/telegram.js';

/**
 * Telegram API contract smoke — exercises the REAL production transport
 * against the REAL Telegram API. Opt-in only:
 *
 *   TG_CONTRACT_TOKEN=<bot token> TG_CONTRACT_CHAT=<chat id> pnpm vitest run test/e2e/telegram-contract
 *
 * Drafts are ephemeral — the test leaves no residue in the chat.
 */

const readSecret = (env: string | undefined, path: string): string | null => {
  if (env) return env;
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
};

const TOKEN = readSecret(process.env.TG_CONTRACT_TOKEN, '/tmp/tg-token');
const CHAT = Number(readSecret(process.env.TG_CONTRACT_CHAT, '/tmp/tg-chat'));

// Opt-in: without a token there is nothing to contract against — skip
// instead of failing the suite (the files live in /tmp and do not survive
// a reboot).
describe.skipIf(!TOKEN || !CHAT)('telegram contract (live API)', () => {
  // Lazy: the describe body is evaluated during collection even when
  // skipped, and constructing the transport without a token throws.
  const transport = () => createTelegramTransport(TOKEN as string);

  it('sends the empty turn-start draft', async () => {
    const [e] = await transport().sendDraft(CHAT as never, 1, '', { canStop: true });
    expect(e).toBeNull();
  }, 20000);

  it('sends a rich draft exactly as the connector composes it', async () => {
    const rich = {
      blocks: [
        { type: 'thinking', text: 'reasoning visible test' },
        { type: 'details', summary: 'tools', blocks: [{ type: 'pre', text: 'search' }] },
      ],
      markdown: 'partial *answer*',
    };
    const [e] = await transport().sendRichDraft(CHAT as never, 2, rich, { canStop: true });
    expect(e).toBeNull();
  }, 20000);
});
