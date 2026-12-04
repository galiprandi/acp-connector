import { existsSync, readFileSync } from 'node:fs';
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

function credential(env: string | undefined, path: string): string | null {
  if (env) return env;
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

const TOKEN = credential(process.env.TG_CONTRACT_TOKEN, '/tmp/tg-token');
const CHAT_RAW = credential(process.env.TG_CONTRACT_CHAT, '/tmp/tg-chat');
const CHAT = CHAT_RAW ? Number(CHAT_RAW) : null;

describe.skipIf(!TOKEN || !CHAT)('telegram contract (live API)', () => {
  const transport = createTelegramTransport(TOKEN as string);

  it('sends the empty turn-start draft', async () => {
    const [e] = await transport.sendDraft(CHAT as never, 1, '', { canStop: true });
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
    const [e] = await transport.sendRichDraft(CHAT as never, 2, rich, { canStop: true });
    expect(e).toBeNull();
  }, 20000);
});
