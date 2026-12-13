import {
  Bot,
  type CallbackQuery,
  type Context,
  type Message,
  NetworkError,
  TelegramApiError,
  TimeoutError,
} from 'node-telegram-bot-api';
import { fromPath } from 'node-telegram-bot-api/node';
import { log } from '../logger.js';
import { ErrorDedup } from './dedup.js';
import { classifyPollError, pollRetryDelayMs } from './poll-retry.js';
import { tryC, withRetry } from './retry.js';
import type {
  ChatId,
  InboundCallback,
  InboundMessage,
  PlatformTransport,
  Result,
  SendOpts,
  SendResult,
  TransportError,
  TransportEventHandlers,
  TransportHealth,
} from './types.js';

/**
 * Minimal structural view of the v2 `Bot` — the transport only needs this
 * subset, so tests inject a fake instead of the real client.
 */
export interface TelegramLike {
  api: {
    sendMessage(p: Record<string, unknown>): Promise<Message>;
    editMessageText(p: Record<string, unknown>): Promise<unknown>;
    editEphemeralMessageText(p: Record<string, unknown>): Promise<unknown>;
    setMessageReaction(p: Record<string, unknown>): Promise<unknown>;
    answerCallbackQuery(p: Record<string, unknown>): Promise<unknown>;
    sendChatAction(p: Record<string, unknown>): Promise<unknown>;
    setMyCommands(p: Record<string, unknown>): Promise<unknown>;
    getFile(p: { file_id: string }): Promise<{ file_path?: string }>;
    sendPhoto(p: Record<string, unknown>): Promise<Message>;
    sendDocument(p: Record<string, unknown>): Promise<Message>;
    /** Present on the real client; wrapped by the transport to observe poll success. */
    getUpdates?(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
    deleteMessage(p: Record<string, unknown>): Promise<unknown>;
    deleteWebhook(p: Record<string, unknown>): Promise<unknown>;
    sendMessageDraft(p: Record<string, unknown>): Promise<unknown>;
    sendRichMessageDraft(p: Record<string, unknown>): Promise<unknown>;
    sendRichMessage(p: Record<string, unknown>): Promise<Message>;
    setMySettings(p: Record<string, unknown>): Promise<unknown>;
  };
  on(kind: string | string[], handler: (ctx: Context) => unknown): unknown;
  catch(handler: (err: unknown, ctx: Context) => unknown): unknown;
  startPolling(source?: unknown, options?: unknown): Promise<void>;
  stop(): void;
}

const API_BASE = 'https://api.telegram.org';

/** v2 error taxonomy → TransportError. */
export function mapTelegramError(e: unknown): TransportError {
  if (e instanceof TimeoutError || e instanceof NetworkError) {
    return { kind: 'network', message: e.message };
  }
  if (e instanceof TelegramApiError) {
    if (e.errorCode === 429) {
      return {
        kind: 'rate_limited',
        message: e.message,
        retryAfterMs: (e.retryAfter ?? 1) * 1000,
        code: 429,
      };
    }
    if (e.errorCode >= 500) {
      return { kind: 'network', message: e.message, code: e.errorCode };
    }
    if (e.errorCode === 401) {
      return { kind: 'fatal', message: `unauthorized: ${e.message}`, code: e.errorCode };
    }
    return { kind: 'api', message: e.message, code: e.errorCode };
  }
  // fetch/undici AggregateError and friends — treat as transient.
  const msg = e instanceof Error ? e.message : String(e);
  if (/AggregateError|ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed/i.test(msg)) {
    return { kind: 'network', message: msg };
  }
  return { kind: 'api', message: msg };
}

/** Normalize a Bot API Message → InboundMessage. */
export function normalizeMessage(msg: Message): InboundMessage {
  const base: InboundMessage = {
    chatId: msg.chat.id,
    chatType: msg.chat.type,
    chatTitle: (msg.chat as { title?: string }).title,
    messageId: msg.message_id,
    text: msg.text || '',
    caption: msg.caption,
    raw: msg,
  };
  const from = msg.from;
  if (from) {
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
    base.sender = { id: from.id, name: name || undefined, username: from.username };
  }
  const reply = msg.reply_to_message;
  if (reply) {
    const quote = (reply.text || reply.caption || '').trim();
    if (quote) {
      base.replyTo = {
        author: reply.from?.username ? `@${reply.from.username}` : undefined,
        text: quote,
      };
    }
  }
  const media = msg.photo?.length
    ? { kind: 'photo' as const, file: msg.photo[msg.photo.length - 1], mime: 'image/jpeg' }
    : msg.document
      ? { kind: 'document' as const, file: msg.document, mime: msg.document.mime_type }
      : msg.sticker
        ? { kind: 'sticker' as const, file: msg.sticker, mime: 'image/webp' }
        : msg.voice
          ? { kind: 'voice' as const, file: msg.voice, mime: msg.voice.mime_type }
          : msg.audio
            ? { kind: 'audio' as const, file: msg.audio, mime: msg.audio.mime_type }
            : msg.video
              ? { kind: 'video' as const, file: msg.video, mime: msg.video.mime_type }
              : null;
  if (media) {
    base.media = {
      kind: media.kind,
      fileId: media.file.file_id,
      fileName: (media.file as { file_name?: string }).file_name,
      mimeType: media.mime || 'application/octet-stream',
    };
  }
  return base;
}

export function normalizeCallback(q: CallbackQuery): InboundCallback {
  return {
    id: q.id,
    chatId: q.message?.chat?.id,
    chatType: q.message?.chat?.type,
    messageId: q.message?.message_id,
    data: q.data || '',
    fromId: q.from?.id,
    raw: q,
  };
}

/** How long without a successful poll before /health reports `error`. */
const POLL_ERROR_AFTER_MS = 5 * 60_000;

export interface TelegramTransportOpts {
  /** Clock override for tests. */
  now?: () => number;
  /** Sleep override for tests (production uses a cancellable timer). */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source override for tests. */
  random?: () => number;
}

export class TelegramTransport implements PlatformTransport {
  readonly platform = 'telegram';
  readonly capabilities = { buttons: true };
  private lastError: TransportHealth['lastError'];
  private started = false;

  // Polling supervision state.
  private pollStartedAt: number | null = null;
  private lastSuccessfulPollAt: number | null = null;
  private consecutiveFailures = 0;
  private pollError: string | null = null;
  private fatalLane = false;
  private stopping = false;
  /**
   * Messages sent as ephemeral, keyed `${chatId}:${messageId}` → receiver.
   * Ephemeral messages are a separate editing surface per the Bot API spec —
   * they can only be edited via editEphemeralMessage* with the receiver's
   * user id, never with editMessageText. Entries are transient by nature
   * (ephemerals expire), so a small FIFO cap is enough.
   */
  private ephemeralReceivers = new Map<string, number>();
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepResolve: (() => void) | null = null;
  private readonly now: () => number;
  private readonly injectedSleep?: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(
    private bot: TelegramLike,
    private token: string,
    opts: TelegramTransportOpts = {}
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.injectedSleep = opts.sleep;
    this.random = opts.random ?? Math.random;
    // Wrap getUpdates to observe individual poll successes — a healthy
    // pump is otherwise invisible (a quiet bot yields no updates for
    // hours, but every long-poll round-trip still completes).
    const api = this.bot.api;
    if (typeof api.getUpdates === 'function') {
      const orig = api.getUpdates.bind(api);
      api.getUpdates = async (p: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await orig(p, signal);
        this._notePollSuccess();
        return result;
      };
    }
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.bot.on('message', async (ctx) => {
      if (ctx.message) await handlers.onMessage(normalizeMessage(ctx.message));
    });
    if (handlers.onGenerationStopped) {
      const gs = handlers.onGenerationStopped;
      this.bot.on('stopped_message_generation', (ctx) => {
        const chat = (ctx.update as { stopped_message_generation?: { chat?: { id?: number } } })
          .stopped_message_generation?.chat;
        if (chat?.id != null) gs({ chatId: chat.id });
      });
    }
    if (handlers.onCallback) {
      const cb = handlers.onCallback;
      this.bot.on('callback_query', async (ctx) => {
        if (ctx.callbackQuery) await cb(normalizeCallback(ctx.callbackQuery));
      });
    }
    // Error boundary: handler rejections land here instead of crashing;
    // never rethrow (that would stop the pump).
    this.bot.catch((err) => {
      this._track(mapTelegramError(err));
    });
    this.pollStartedAt = this.now();
    this.stopping = false;
    void this._supervisePolling();
  }

  /**
   * Restart the getUpdates pump forever with classified backoff. A dead
   * pump used to be terminal: the process stayed alive and /health green
   * while the bot was permanently deaf (a 30s restart race once cost 7h
   * of downtime). 409s are almost always transient races — the token
   * frees itself within a minute — so the pump never gives up; it only
   * backs off.
   */
  private async _supervisePolling(): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      try {
        // retry:false — the library's internal 1s silent retry would hide
        // failures from the logs and health probe, and its 409 budget
        // (~10×5s) would layer a second policy under ours. The supervisor
        // is the single owner of retry behavior: every failure surfaces.
        // Drop any updates queued while we were down — replaying stale
        // commands after a restart is never what the user wants. There is
        // no drop flag on getUpdates itself; deleteWebhook clears the
        // backlog even when no webhook was ever set (documented trick).
        if (typeof this.bot.api.deleteWebhook === 'function') {
          await this.bot.api.deleteWebhook({ drop_pending_updates: true }).catch(() => false);
        }
        await this.bot.startPolling(undefined, { retry: false });
        return; // the pump ends cleanly only when stop() aborts it
      } catch (err) {
        if (this.stopping) return;
        const lane = classifyPollError(err);
        this.consecutiveFailures++;
        if (lane === 'fatal') this.fatalLane = true;
        this.pollError = String((err as Error)?.message ?? err)
          .replace(/\s+/g, ' ')
          .slice(0, 80);
        this.lastError = {
          kind: lane === 'fatal' ? 'fatal' : 'network',
          message: this.pollError,
          at: this.now(),
        };
        const delayMs = pollRetryDelayMs(lane, this.consecutiveFailures, this.random);
        log.warn(
          `telegram poll failed (${this.pollError}), retry ${this.consecutiveFailures} in ${Math.round(delayMs / 1000)}s`
        );
        await this._sleep(delayMs);
      }
    }
  }

  private _notePollSuccess(): void {
    this.lastSuccessfulPollAt = this.now();
    this.consecutiveFailures = 0;
    this.fatalLane = false;
    this.pollError = null;
  }

  private _sleep(ms: number): Promise<void> {
    if (this.injectedSleep) return this.injectedSleep(ms);
    return new Promise<void>((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  stop(): void {
    this.stopping = true;
    this.bot.stop();
    if (this.sleepTimer !== null) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    const resolve = this.sleepResolve;
    this.sleepResolve = null;
    resolve?.();
  }

  private readonly dedup = new ErrorDedup();

  private _track(e: TransportError): void {
    this.lastError = { kind: e.kind, message: e.message, at: Date.now() };
    const line = this.dedup.track(e.kind, e.message);
    if (line !== null) log.warn(`telegram ${e.kind}: ${line}`);
  }

  /** Telegram setMySettings — currently the private-chat topic sidebar. */
  async updateSettings(settings: { hasTopicSidebar?: boolean }): Promise<Result<void>> {
    const [e] = await withRetry(() =>
      tryC(
        () =>
          this.bot.api.setMySettings({
            ...(settings.hasTopicSidebar !== undefined
              ? { has_topic_sidebar: settings.hasTopicSidebar }
              : {}),
          }),
        mapTelegramError
      )
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  health(): TransportHealth {
    const now = this.now();
    let polling: TransportHealth['polling'];
    if (this.pollStartedAt !== null) {
      let state: 'ok' | 'degraded' | 'error';
      if (this.fatalLane) {
        // 401/404 — the token itself is broken; only an operator recreating
        // it helps, so there is no grace window.
        state = 'error';
      } else {
        const anchor = this.lastSuccessfulPollAt ?? this.pollStartedAt;
        if (now - anchor > POLL_ERROR_AFTER_MS) {
          state = 'error';
        } else if (this.consecutiveFailures > 0) {
          state = 'degraded';
        } else {
          state = 'ok';
        }
      }
      polling = {
        state,
        lastSuccessfulPollAt:
          this.lastSuccessfulPollAt === null
            ? null
            : new Date(this.lastSuccessfulPollAt).toISOString(),
        consecutiveFailures: this.consecutiveFailures,
        lastError: this.pollError,
      };
    }
    return {
      ok: this.lastError === undefined || now - this.lastError.at > 60_000,
      lastError: this.lastError,
      ...(polling ? { polling } : {}),
    };
  }

  private _reply(opts?: SendOpts): Record<string, unknown> {
    return opts?.replyToId !== undefined
      ? {
          reply_parameters: {
            message_id: Number(opts.replyToId),
            allow_sending_without_reply: true,
          },
        }
      : {};
  }

  private _markup(opts?: SendOpts): Record<string, unknown> {
    // Strip `style` — Discord-only hint the Bot API doesn't know.
    return opts?.keyboard
      ? {
          reply_markup: {
            inline_keyboard: opts.keyboard.map((row) =>
              row.map(({ text, callback_data }) => ({ text, callback_data }))
            ),
          },
        }
      : {};
  }

  private _parse(opts?: SendOpts): Record<string, unknown> {
    return opts?.parseMode ? { parse_mode: opts.parseMode } : {};
  }

  async send(chatId: ChatId, text: string, opts?: SendOpts): Promise<Result<SendResult>> {
    const ephemeral = opts?.ephemeral
      ? {
          ephemeral_message_parameters: {
            ...(opts.ephemeral.receiverUserId
              ? { receiver_user_id: Number(opts.ephemeral.receiverUserId) }
              : {}),
            ...(opts.ephemeral.callbackQueryId
              ? { callback_query_id: opts.ephemeral.callbackQueryId }
              : {}),
          },
        }
      : {};
    const r = await withRetry(() =>
      tryC(
        () =>
          opts?.rich
            ? this.bot.api.sendRichMessage({
                chat_id: chatId,
                rich_message: { markdown: text },
                ...this._reply(opts),
                ...this._markup(opts),
                ...ephemeral,
              })
            : this.bot.api.sendMessage({
                chat_id: chatId,
                text,
                ...this._parse(opts),
                ...this._reply(opts),
                ...this._markup(opts),
                ...ephemeral,
              }),
        mapTelegramError
      )
    );
    const [e, msg] = r;
    if (e) {
      this._track(e);
      return [e, null];
    }
    if (opts?.ephemeral?.receiverUserId && msg.message_id != null) {
      const key = `${chatId}:${msg.message_id}`;
      // FIFO eviction — ephemeral messages are short-lived by design.
      if (this.ephemeralReceivers.size >= 200) {
        const oldest = this.ephemeralReceivers.keys().next().value;
        if (oldest !== undefined) this.ephemeralReceivers.delete(oldest);
      }
      this.ephemeralReceivers.set(key, Number(opts.ephemeral.receiverUserId));
    }
    return [null, { messageId: msg.message_id }];
  }

  async edit(
    chatId: ChatId,
    messageId: ChatId,
    text: string,
    opts?: SendOpts
  ): Promise<Result<void>> {
    const ephemeralReceiver = this.ephemeralReceivers.get(`${chatId}:${messageId}`);
    const [e] = await withRetry(() =>
      tryC(
        () =>
          ephemeralReceiver !== undefined
            ? this.bot.api.editEphemeralMessageText({
                chat_id: chatId,
                receiver_user_id: ephemeralReceiver,
                ephemeral_message_id: Number(messageId),
                ...(opts?.rich ? { rich_message: { markdown: text } } : { text }),
                ...this._markup(opts),
              })
            : opts?.rich
              ? this.bot.api.editMessageText({
                  chat_id: chatId,
                  message_id: Number(messageId),
                  rich_message: { markdown: text },
                  ...this._markup(opts),
                })
              : this.bot.api.editMessageText({
                  chat_id: chatId,
                  message_id: Number(messageId),
                  text,
                  ...this._parse(opts),
                  ...this._markup(opts),
                }),
        mapTelegramError
      )
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async react(
    chatId: ChatId,
    messageId: ChatId,
    emoji: string,
    remove?: boolean
  ): Promise<Result<void>> {
    const [e] = await withRetry(() =>
      tryC(
        () =>
          this.bot.api.setMessageReaction({
            chat_id: chatId,
            message_id: Number(messageId),
            reaction: remove ? [] : [{ type: 'emoji', emoji }],
          }),
        mapTelegramError
      )
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async answerCallback(callbackId: string, text?: string, alert?: boolean): Promise<Result<void>> {
    const [e] = await tryC(
      () =>
        this.bot.api.answerCallbackQuery({
          callback_query_id: callbackId,
          text,
          show_alert: alert,
        }),
      mapTelegramError
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async typing(chatId: ChatId): Promise<Result<void>> {
    // Same retry policy as send/edit: a single 429 or network blip used to
    // kill one refresh silently (debug-level), and typing is the only
    // feedback during long silent tool stretches.
    const [e] = await withRetry(() =>
      tryC(
        () => this.bot.api.sendChatAction({ chat_id: chatId, action: 'typing' }),
        mapTelegramError
      )
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  /** Native streaming draft — private chats only; group/channel attempts
   * come back as api errors and callers fall back to send/edit streaming. */
  async sendDraft(
    chatId: ChatId,
    draftId: number,
    text: string,
    opts?: { canStop?: boolean }
  ): Promise<Result<void>> {
    // dropOnRateLimited: draft frames supersede each other — official guidance
    // is to drop frames on 429 instead of queueing them into a deeper flood.
    const [e] = await withRetry(
      () =>
        tryC(
          () =>
            this.bot.api.sendMessageDraft({
              chat_id: Number(chatId),
              draft_id: draftId,
              text,
              ...(opts?.canStop ? { can_stop: true } : {}),
            }),
          mapTelegramError
        ),
      { dropOnRateLimited: true }
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  /** Rich-block streaming draft — structured thinking/details sections with
   * a markdown body, animated in place like the plain draft. */
  async sendRichDraft(
    chatId: ChatId,
    draftId: number,
    richMessage: { blocks?: unknown[]; markdown?: string },
    opts?: { canStop?: boolean }
  ): Promise<Result<void>> {
    // dropOnRateLimited: see sendDraft.
    const [e] = await withRetry(
      () =>
        tryC(
          () =>
            this.bot.api.sendRichMessageDraft({
              chat_id: Number(chatId),
              draft_id: draftId,
              rich_message: richMessage,
              ...(opts?.canStop ? { can_stop: true } : {}),
            }),
          mapTelegramError
        ),
      { dropOnRateLimited: true }
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async deleteMessage(chatId: ChatId, messageId: ChatId): Promise<Result<void>> {
    const [e] = await tryC(
      () =>
        this.bot.api.deleteMessage({
          chat_id: chatId,
          message_id: Number(messageId),
        }),
      mapTelegramError
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async fileUrl(fileId: string): Promise<Result<string>> {
    const [e, file] = await withRetry(() =>
      tryC(() => this.bot.api.getFile({ file_id: fileId }), mapTelegramError)
    );
    if (e || !file?.file_path) {
      const te = e ?? { kind: 'api' as const, message: 'getFile returned no file_path' };
      this._track(te);
      return [te, null];
    }
    return [null, `${API_BASE}/file/bot${this.token}/${file.file_path}`];
  }

  async sendFile(
    chatId: ChatId,
    filePath: string,
    opts?: { caption?: string; isImage?: boolean }
  ): Promise<Result<void>> {
    const [e] = await withRetry(() =>
      tryC(async () => {
        const file = await fromPath(filePath);
        const params = {
          chat_id: chatId,
          ...(opts?.caption ? { caption: opts.caption } : {}),
        };
        if (opts?.isImage) {
          await this.bot.api.sendPhoto({ ...params, photo: file });
        } else {
          await this.bot.api.sendDocument({ ...params, document: file });
        }
      }, mapTelegramError)
    );
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }

  async registerCommands(
    commands: Array<{ command: string; description: string; is_ephemeral?: boolean }>
  ): Promise<Result<void>> {
    const [e] = await tryC(() => this.bot.api.setMyCommands({ commands }), mapTelegramError);
    if (e) {
      this._track(e);
      return [e, null];
    }
    return [null, undefined];
  }
}

/** Production constructor: wraps the real v2 Bot. */
export function createTelegramTransport(token: string): TelegramTransport {
  return new TelegramTransport(new Bot(token) as unknown as TelegramLike, token);
}
