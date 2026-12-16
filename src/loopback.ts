import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { AcpClient } from './acp-client.js';
import type { PlatformBot, PromptSource } from './bot.js';
import { log } from './logger.js';
import type { MediaHandler } from './media.js';
import type { WebhookEmitter } from './webhooks.js';

interface QueueItem {
  text: string;
  blocks?: ContentBlock[];
  onComplete?: (response: string, error?: string) => void;
  onChunk?: (chunk: string) => void;
  source?: PromptSource;
}

/**
 * Headless PlatformBot: processes the prompt queue against the ACP
 * session without any messaging platform. This is what makes the bridge
 * runnable in containers, tests, or any deployment without Telegram or
 * Discord — prompts come from HTTP /prompt or A2A tasks, responses are
 * delivered through the onComplete callback instead of a chat.
 */
export class LoopbackBot implements PlatformBot {
  private queue: QueueItem[] = [];
  private busy = false;
  /** True while the queue loop owns (or is waiting for) the shared turn. */
  private _queueActive = false;
  private webhooks: WebhookEmitter | null = null;
  private onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null = null;

  constructor(private acp: AcpClient) {}

  async start(): Promise<void> {
    log.info('🔁 Loopback bot ready (no messaging platform)');
  }

  stop(): void {
    const items = this.queue.splice(0);
    for (const item of items) {
      try {
        item.onComplete?.('', 'queue cleared');
      } catch (err) {
        log.warn(`[loopback] onComplete for cancelled prompt failed: ${(err as Error).message}`);
      }
    }
  }

  async enqueuePrompt(
    text: string,
    _chatId?: number | string,
    blocks?: ContentBlock[],
    onComplete?: (response: string, error?: string) => void,
    source?: PromptSource,
    onChunk?: (chunk: string) => void
  ): Promise<void> {
    const isRemoteContent = source === 'a2a' || source === 'agent-job';
    if (!isRemoteContent && text.startsWith('/') && this.onCommand) {
      const handled = await this.onCommand(text, 'loopback');
      if (handled) return;
    }
    this.queue.push({ text, blocks, onComplete, onChunk, source });
    this.webhooks?.emit(
      'prompt.received',
      { text },
      { platform: 'loopback', sessionId: this.acp.sessionId ?? undefined, source }
    );
    void this._process();
  }

  async sendMessage(_chatId: number | string, text: string): Promise<void> {
    log.info(`[loopback→owner] ${text}`);
  }

  async notifyAgentExit(code: number | null): Promise<void> {
    log.warn(`[loopback] agent exited (code=${code})`);
  }

  hasActivePrompt(): boolean {
    return this.busy;
  }

  /**
   * Permission routing compatibility: headless mode has no human to ask,
   * so the first 'allow*' option is auto-selected (mirrors the fallback in
   * AcpClient._handlePermission).
   */
  // biome-ignore lint/suspicious/noExplicitAny: SDK permission types are complex
  _handlePermission(params: any): unknown {
    const allowOpt = params.options?.find((o: { kind: string }) => o.kind.startsWith('allow'));
    if (allowOpt) return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }

  setMediaHandler(_handler: MediaHandler): void {}
  setWebhooks(emitter: WebhookEmitter | null): void {
    this.webhooks = emitter;
  }
  setCommandHandler(
    fn: ((text: string, chatId: number | string) => Promise<boolean>) | null
  ): void {
    this.onCommand = fn;
  }

  private async _process(): Promise<void> {
    if (this._queueActive || this.queue.length === 0) return;
    this._queueActive = true;
    let releaseTurn: (() => void) | undefined;
    try {
      const acquireTurn = (this.acp as unknown as { acquireTurn?: () => Promise<() => void> })
        .acquireTurn;
      if (typeof acquireTurn === 'function') {
        releaseTurn = await acquireTurn.call(this.acp);
      }
      // The queue may have been cleared while waiting for the shared turn.
      if (this.queue.length === 0) return;
      const item = this.queue.shift() as QueueItem;
      this.busy = true;

      let buffer = '';
      let errorMsg: string | undefined;
      const startedAtMs = Date.now();
      this.webhooks?.emit(
        'prompt.started',
        { text: item.text },
        { platform: 'loopback', sessionId: this.acp.sessionId ?? undefined, source: item.source }
      );
      try {
        // biome-ignore lint/suspicious/noExplicitAny: SDK update types are dynamic
        const processChunk = (update: any) => {
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            buffer += update.content.text;
            item.onChunk?.(update.content.text);
          } else if (update?.sessionUpdate === 'agent_message') {
            const content = Array.isArray(update.content) ? update.content : [update.content];
            buffer = content
              .filter((c: { type?: string }) => c?.type === 'text')
              .map((c: { text?: string }) => c.text ?? '')
              .join('');
          }
        };
        // Same concurrency rule as BaseBot: session/prompt resolves at turn
        // end, so updates must be drained while it is in flight.
        let drainActive = true;
        // biome-ignore lint/suspicious/noExplicitAny: SDK update types are dynamic
        const drain = (async (): Promise<any> => {
          for (;;) {
            // biome-ignore lint/suspicious/noExplicitAny: SDK update types are dynamic
            const m: any = await this.acp.nextUpdate();
            if (!drainActive) return null;
            if (!m) {
              await new Promise((r) => setImmediate(r));
              continue;
            }
            if (m.kind === 'stop') return m;
            if (m.update) processChunk(m.update);
          }
        })();
        drain.catch(() => {}); // rejection surfaces through the race below
        const promptPromise = this.acp.prompt(item.blocks ?? item.text);
        promptPromise.catch(() => {}); // rejection surfaces through the race below
        try {
          await Promise.race([drain, promptPromise.then(() => drain)]);
          await promptPromise;
        } finally {
          drainActive = false;
        }
      } catch (err) {
        errorMsg = (err as Error).message;
        log.error(`[loopback] prompt failed: ${errorMsg}`);
        this.webhooks?.emit(
          'prompt.error',
          { text: item.text, error: errorMsg, durationMs: Date.now() - startedAtMs },
          { platform: 'loopback', sessionId: this.acp.sessionId ?? undefined, source: item.source }
        );
      }

      if (!errorMsg) {
        this.webhooks?.emit(
          'prompt.completed',
          { text: item.text, response: buffer, durationMs: Date.now() - startedAtMs },
          { platform: 'loopback', sessionId: this.acp.sessionId ?? undefined, source: item.source }
        );
      }
      try {
        item.onComplete?.(buffer, errorMsg);
      } catch (err) {
        log.warn(`[loopback] onComplete failed: ${(err as Error).message}`);
      }
    } finally {
      this.busy = false;
      try {
        releaseTurn?.();
      } catch {
        // release is idempotent/best-effort
      }
      this._queueActive = false;
      if (this.queue.length > 0) void this._process();
    }
  }
}
