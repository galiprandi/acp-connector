/**
 * PlatformTransport — the contract every chat connector implements
 * (Telegram, Discord, loopback, and future ones like Slack).
 *
 * Error model: expected failures (network, rate limits, platform rejections)
 * come back as `Result<T>` — the caller decides retry/propagate/drop.
 * Programmer errors (bugs, broken invariants) still throw.
 */

export type TransportErrorKind =
  /** Transient: DNS, connection reset, timeout, 5xx — retryable. */
  | 'network'
  /** Platform rate limit; `retryAfterMs` honored when present. */
  | 'rate_limited'
  /** Platform rejected the request (4xx) — permanent, do not retry. */
  | 'api'
  /** Auth invalid, bot blocked/kicked — do not retry, surface loudly. */
  | 'fatal';

export interface TransportError {
  kind: TransportErrorKind;
  message: string;
  /** Suggested wait before retrying (rate_limited). */
  retryAfterMs?: number;
  /** Platform error code when available (HTTP status / API error code). */
  code?: number;
}

export type Result<T> = [err: TransportError, data: null] | [err: null, data: T];

export const ok = <T>(data: T): Result<T> => [null, data];
export const err = <T>(error: TransportError): Result<T> => [error, null];

export type ChatId = number | string;

export interface KeyboardButton {
  text: string;
  callback_data: string;
  style?: 'primary' | 'success' | 'danger';
}

/** Inline keyboard rows: one array per row. */
export type Keyboard = KeyboardButton[][];

export interface SendOpts {
  /** 'Markdown' | 'HTML' | undefined (plain text). */
  parseMode?: string;
  /** Reply-thread this message to an existing one. */
  replyToId?: ChatId;
  /** Inline keyboard rows — `style` is honored only by platforms with button styles (Discord). */
  keyboard?: Keyboard;
  /** Caption for file sends (platform-capped by the transport). */
  caption?: string;
  /**
   * Ephemeral delivery (Telegram Bot API 10.2+): visible only to
   * `receiverUserId` inside groups, or as a callback-query reply when
   * `callbackQueryId` is set. Ignored by platforms without ephemerals.
   */
  ephemeral?: { receiverUserId?: ChatId; callbackQueryId?: string };
  /** Send as a structured rich message (Bot API 10.2+) instead of a plain
   * text message — the transport renders `markdown` through the rich
   * message engine, which supports headings/tables/collapsibles. */
  rich?: boolean;
}

export interface SendResult {
  messageId: ChatId;
}

/**
 * Normalized inbound events. Transports adapt their platform's payload to
 * this shape — BaseBot never touches a platform-native object.
 */
export interface InboundMessage {
  chatId: ChatId;
  /** 'private' | 'group' | 'supergroup' | 'channel' | 'guild-...' */
  chatType: string;
  chatTitle?: string;
  messageId: ChatId;
  text: string;
  caption?: string;
  sender?: { id?: ChatId; name?: string; username?: string };
  replyTo?: { author?: string; text?: string };
  media?: {
    kind: 'photo' | 'document' | 'sticker' | 'voice' | 'audio' | 'video';
    fileId: string;
    fileName?: string;
    mimeType: string;
    /** Direct download URL when the platform exposes one (Discord CDN). */
    url?: string;
  };
  /** Platform-native payload for edge cases the shape doesn't cover. */
  raw?: unknown;
}

export interface InboundCallback {
  id: string;
  chatId?: ChatId;
  chatType?: string;
  messageId?: ChatId;
  data: string;
  fromId?: ChatId;
  raw?: unknown;
}

export interface TransportEventHandlers {
  onMessage(msg: InboundMessage): Promise<void> | void;
  onCallback?(cb: InboundCallback): Promise<void> | void;
  /** Native Stop button pressed on a streaming draft (Telegram private chats). */
  onGenerationStopped?(info: { chatId: ChatId }): void;
}

/**
 * Long-poll supervision state (transports with a polling pump — Telegram).
 * `state` drives the /health overall status: `ok` latched, `degraded`
 * retrying within the self-healing window, `error` unlatched too long or
 * fatal auth failure. No secrets: lastError is a short classifier string.
 */
export interface PollingHealth {
  state: 'ok' | 'degraded' | 'error';
  lastSuccessfulPollAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface TransportHealth {
  ok: boolean;
  lastError?: { kind: TransportErrorKind; message: string; at: number };
  polling?: PollingHealth;
}

/**
 * The connector contract. Optional methods: a transport implements them
 * only when the platform supports the feature (Discord has no getFile
 * indirection — media arrives with CDN URLs already).
 */
export interface PlatformTransport {
  readonly platform: string;
  /** Feature capabilities — buttons when the platform renders inline keyboards. */
  readonly capabilities?: { buttons?: boolean };
  start(handlers: TransportEventHandlers): Promise<void>;
  stop(): void;
  send(chatId: ChatId, text: string, opts?: SendOpts): Promise<Result<SendResult>>;
  edit(chatId: ChatId, messageId: ChatId, text: string, opts?: SendOpts): Promise<Result<void>>;
  /** Add a reaction, or remove it with `remove: true` (platforms differ: Telegram clears the bot's reaction set, Discord removes just that emoji). */
  react?(chatId: ChatId, messageId: ChatId, emoji: string, remove?: boolean): Promise<Result<void>>;
  answerCallback?(callbackId: string, text?: string, alert?: boolean): Promise<Result<void>>;
  typing?(chatId: ChatId): Promise<Result<void>>;
  /**
   * Telegram native streaming draft (Bot API 9.5+, private chats only).
   * Ephemeral ~30s preview: refresh updates the same draft (animated when
   * draftId is reused); empty text renders the native 'Thinking…' state.
   * Platforms without drafts simply omit this method — callers fall back
   * to send/edit streaming.
   */
  sendDraft?(
    chatId: ChatId,
    draftId: number,
    text: string,
    opts?: { canStop?: boolean }
  ): Promise<Result<void>>;
  /**
   * Rich-block variant of the native streaming draft (Bot API 10.2+):
   * structured sections — native thinking blocks, collapsible details —
   * with the response body as markdown. Preferred over sendDraft when
   * present; callers fall back to the plain text draft.
   */
  sendRichDraft?(
    chatId: ChatId,
    draftId: number,
    richMessage: { blocks?: unknown[]; markdown?: string },
    opts?: { canStop?: boolean }
  ): Promise<Result<void>>;
  /** Bot-wide settings (Telegram setMySettings): topic sidebar in private
   * chats, privacy mode, etc. Best-effort — platforms may omit it. */
  updateSettings?(settings: { hasTopicSidebar?: boolean }): Promise<Result<void>>;
  fileUrl?(fileId: string): Promise<Result<string>>;
  sendFile?(
    chatId: ChatId,
    filePath: string,
    opts?: { caption?: string; isImage?: boolean }
  ): Promise<Result<void>>;
  registerCommands?(
    commands: Array<{ command: string; description: string; is_ephemeral?: boolean }>
  ): Promise<Result<void>>;
  /** Delete a message — used to remove the working-draft when a turn ends without content. */
  deleteMessage?(chatId: ChatId, messageId: ChatId): Promise<Result<void>>;
  health(): TransportHealth;
}
