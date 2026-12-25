import type { AvailableCommand, ContentBlock } from '@agentclientprotocol/sdk';
import type { AcpClient } from './acp-client.js';
import type { AliasDirectory } from './aliases.js';
import type { PermissionResponse } from './base-bot.js';
import { AGENT_COMMAND_PREFIX, BaseBot } from './base-bot.js';
import type { SenderInfo } from './identity.js';
import { errorMessage, log } from './logger.js';
import { fetchBuffer, type MediaHandler } from './media.js';
import type {
  ChatId,
  InboundCallback,
  InboundMessage,
  PlatformTransport,
  Result,
} from './transport/types.js';
import type { WebhookEmitter } from './webhooks.js';

const TG_MAX_LEN = 4096;
const TG_CAPTION_MAX = 1024;
const TG_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']);

/** Error with the transport failure kind attached — the flush needs it to
 * tell transient drops (network blip, 429) from permanent rejections. */
function transportError(e: { kind: string; message: string }): Error {
  const err = new Error(`${e.kind}: ${e.message}`);
  (err as Error & { transportKind?: string }).transportKind = e.kind;
  return err;
}

/**
 * Bridge commands mirrored in Telegram's "/" menu.
 * All operator commands are ephemeral (verified accepted by the API
 * 2026-12-13): in groups the user's own command message stays invisible
 * to other members and bots — administration is the operator's business,
 * not the group's. No effect in private chats.
 */
const EPHEMERAL = { is_ephemeral: true } as const;
const BRIDGE_COMMANDS: Array<{ command: string; description: string; is_ephemeral?: boolean }> = [
  { command: 'stop', description: 'Cancel the current task', ...EPHEMERAL },
  { command: 'sessions', description: 'List, create and switch sessions', ...EPHEMERAL },
  { command: 'settings', description: 'View and change session settings', ...EPHEMERAL },
  { command: 'queue', description: 'View and clear pending prompts', ...EPHEMERAL },
  { command: 'jobs', description: 'Manage scheduled jobs', ...EPHEMERAL },
  { command: 'time', description: 'Show clocks in every timezone', ...EPHEMERAL },
  { command: 'status', description: 'Agent state and uptime', ...EPHEMERAL },
  { command: 'help', description: 'List all commands', ...EPHEMERAL },
];

/** setMyCommands rules: 1-32 chars, lowercase letters, digits, underscore. */
const TG_COMMAND_NAME = /^[a-z0-9_]{1,32}$/;
const TG_MAX_COMMANDS = 100;
const TG_MAX_DESCRIPTION = 256;

/**
 * Merge the bridge commands with the commands the agent advertises. Agent
 * commands are namespaced (`acp_compact`) so they can never shadow a bridge
 * command, and names Telegram cannot express (hyphens, other punctuation)
 * are dropped — typing them still works, they just cannot appear in the menu.
 */
export function buildCommandMenu(
  agentCommands: AvailableCommand[] | null
): Array<{ command: string; description: string; is_ephemeral?: boolean }> {
  const menu = BRIDGE_COMMANDS.map((command) => ({ ...command }));
  const seen = new Set(menu.map((entry) => entry.command));
  for (const command of agentCommands ?? []) {
    const name = `${AGENT_COMMAND_PREFIX}${command.name.replace(/^\//, '').toLowerCase()}`;
    if (seen.has(name) || !TG_COMMAND_NAME.test(name)) continue;
    const description = command.description?.trim() ?? '';
    menu.push({
      command: name,
      description:
        description.length >= 3
          ? description.slice(0, TG_MAX_DESCRIPTION)
          : `Run ${name} in the agent`,
    });
    seen.add(name);
  }
  return menu.slice(0, TG_MAX_COMMANDS);
}
/**
 * Prompt provenance. 'job'/'agent-job' come from the unified job
 * scheduler (operator vs agent-managed — agent jobs are remote content);
 * 'http' is POST /prompt; 'a2a' is a remote peer. User messages have no
 * source.
 */
export type PromptSource = 'job' | 'agent-job' | 'http' | 'a2a';

export interface PlatformBot {
  start(): Promise<void>;
  stop(): void;
  enqueuePrompt(
    text: string,
    chatId?: number | string,
    blocks?: ContentBlock[],
    onComplete?: (response: string, error?: string) => void,
    source?: PromptSource,
    onChunk?: (chunk: string) => void
  ): Promise<void>;
  sendMessage(
    chatId: number | string,
    text: string,
    keyboard?: import('./transport/types.js').Keyboard
  ): Promise<void>;
  /** Send a local file — used by the acp-tools send_file tool. */
  sendFile?(chatId: number | string, filePath: string, caption?: string): Promise<void>;
  /** Chat the agent is currently talking to (busy prompt, else last user chat). */
  defaultChatTarget?(): { platform: string; chatId: string | number } | null;
  /** Platform label ('telegram', 'discord') for alias routing. */
  readonly platform?: string;
  /** True when this chatId belongs to this bot's own allowlist — delivery routing. */
  ownsChat?(chatId: string | number): boolean;
  /** Health snapshot for /health aggregation. */
  getHealthInfo?(): {
    platform: string;
    busy: boolean;
    busySince: string | null;
    queueLen: number;
    lastTurnEndAt: string | null;
    lastUserMessageAt: string | null;
    cancelPending: boolean;
    /** Polling supervision state — present on platforms with a poll pump (Telegram). */
    pollingState?: 'ok' | 'degraded' | 'error';
    lastSuccessfulPollAt?: string | null;
    consecutiveFailures?: number;
    lastError?: string | null;
  };
  notifyAgentExit(code: number | null): Promise<void>;
  hasActivePrompt(): boolean;
  setMediaHandler(handler: MediaHandler): void;
  setCommandHandler(fn: ((text: string, chatId: number | string) => Promise<boolean>) | null): void;
  /** Outbound event webhooks — optional, no-op when unset. */
  setWebhooks?(emitter: WebhookEmitter | null): void;
  /** Transport health for /status — absent when the bot has no transport. */
  transportHealth?(): { ok: boolean; lastError?: { kind: string; message: string; at: number } };
}

interface BridgeBotOpts {
  acp: AcpClient;
  transport: PlatformTransport;
  allowedChatIds: number[];
  allowedUserIds?: number[];
  agentCmd: string;
  showThoughts?: boolean;
  nativeDrafts?: boolean;
  nativeStopButton?: boolean;
  /** Enable Telegram's topic sidebar in private chats (Bot API 10.5). */
  privateTopics?: boolean;
  showTools?: boolean;
  showPlan?: boolean;
  streaming?: boolean;
  echoInjectedPrompts?: boolean;
  logPreviewLength?: number;
  mediaHandler?: MediaHandler | null;
  onCommand?: ((text: string, chatId: number | string) => Promise<boolean>) | null;
  onPrompt?: ((text: string, chatId: number | string) => void) | null;
  aliases?: AliasDirectory | null;
  timezone?: string;
  jobs?: import('./jobs.js').JobManager;
  jobsSummary?: () => string | null;
  networkSummary?: () => string | null;
  transportsSummary?: () => string | null;
  onUserMessageAt?: (ms: number) => void;
  lastUserMessageAtMs?: number | null;
  /** Auto-cancel unanswered permission requests after this many ms (0 = never). */
  permissionTimeoutMs?: number;
  /** Ms before an ignored cancellation escalates to an agent restart. */
  cancelTimeoutMs?: number;
}

/** Telegram rate-limit/parse rejections that deserve a plain-text retry. */
const isParseError = (msg: string) => msg.includes('parse') || msg.includes('entity');

// Rich-engine rejections are unexpected enough to matter but could repeat on
// every streaming edit of a broken turn — warn at most once a minute.
let lastRichDegradationLogAt = 0;
function warnRichDegradation(where: string, err: { kind: string; message: string }): void {
  const nowMs = Date.now();
  if (nowMs - lastRichDegradationLogAt < 60_000) return;
  lastRichDegradationLogAt = nowMs;
  log.warn(
    `⚠️ rich message rejected at ${where} (${err.kind}: ${err.message}) — degrading to plain text`
  );
}

export class BridgeBot extends BaseBot {
  private allowedChatIds: Set<number>;
  private allowedUserIds: Set<number>;
  private transport: PlatformTransport;
  private privateTopics = false;
  /** Last known sender per chat — target for ephemeral command output. */
  private lastUserByChat = new Map<number, number>();
  /** Chat type per chat ('private' | 'group' | 'supergroup' | …). */
  private chatTypeByChat = new Map<number, string>();

  protected readonly maxLen = TG_MAX_LEN;

  constructor({
    acp,
    transport,
    allowedChatIds,
    allowedUserIds = [],
    agentCmd,
    showThoughts = true,
    nativeDrafts = true,
    nativeStopButton = true,
    privateTopics = false,
    showTools = true,
    showPlan = true,
    streaming = true,
    echoInjectedPrompts = true,
    logPreviewLength,
    mediaHandler = null,
    onCommand = null,
    onPrompt = null,
    aliases = null,
    timezone,
    jobs,
    jobsSummary,
    networkSummary,
    transportsSummary,
    onUserMessageAt,
    lastUserMessageAtMs,
    permissionTimeoutMs,
    cancelTimeoutMs,
  }: BridgeBotOpts) {
    super({
      acp,
      agentCmd,
      showThoughts,
      nativeDrafts,
      nativeStopButton,
      showTools,
      showPlan,
      streaming,
      echoInjectedPrompts,
      logPreviewLength,
      mediaHandler,
      onCommand,
      onPrompt,
      platformName: 'telegram',
      aliases,
      timezone,
      jobs,
      jobsSummary,
      networkSummary,
      transportsSummary,
      onUserMessageAt,
      lastUserMessageAtMs,
      permissionTimeoutMs,
      cancelTimeoutMs,
    });
    this.allowedChatIds = new Set(allowedChatIds);
    this.allowedUserIds = new Set(allowedUserIds);
    this.transport = transport;
    this.privateTopics = privateTopics;
  }

  transportHealth() {
    return this.transport.health();
  }

  /** Throw the transport error — keeps BaseBot's try/catch semantics. */
  private _must<T>(r: Result<T>): T {
    const [e, data] = r;
    if (e) throw new Error(`${e.kind}: ${e.message}`);
    return data;
  }

  async start(): Promise<void> {
    await this.transport.start({
      onMessage: async (msg) => {
        try {
          await this._onMessage(msg);
        } catch (err) {
          log.error('Unhandled message error:', errorMessage(err));
          const [e] = await this.transport.send(msg.chatId, `⚠️ ${errorMessage(err).slice(0, 200)}`);
          if (e) log.error('Error report failed:', e.message);
        }
      },
      onCallback: (cb) => this._onCallback(cb),
      onGenerationStopped: (info) => {
        // Native Stop button on a streaming draft — same machinery as /stop.
        void this._handleStopCommand(info.chatId);
      },
    });
    // Register the command menu — typing "/" in Telegram shows these
    // with descriptions instead of making users memorize the grammar.
    await this._registerCommandMenu();
    if (this.privateTopics && this.transport.updateSettings) {
      const [se] = await this.transport.updateSettings({ hasTopicSidebar: true });
      if (se) log.warn(`setMySettings failed: ${se.message}`);
    }
  }

  stop(): void {
    this._stopTypingLoop();
    this.transport.stop();
  }

  /** Last menu pushed to Telegram — no-op re-registrations are skipped. */
  private _commandMenuKey = '';

  /** Agent advertised or changed its commands: refresh the "/" menu. */
  protected _onAgentCommands(commands: AvailableCommand[]): void {
    void this._registerCommandMenu(commands);
  }

  private async _registerCommandMenu(
    agentCommands: AvailableCommand[] | null = this.acp.availableCommands
  ): Promise<void> {
    const commands = buildCommandMenu(agentCommands);
    const key = JSON.stringify(commands);
    if (key === this._commandMenuKey) return;
    this._commandMenuKey = key;
    const [e] = (await this.transport.registerCommands?.(commands)) ?? [null, undefined];
    if (e) log.warn(`setMyCommands failed: ${e.message}`);
  }

  private _isAllowed(chatId: ChatId): boolean {
    return this.allowedChatIds.has(Number(chatId));
  }

  /** Platform routing: true when this chatId belongs to this bot's allowlist. */
  ownsChat(chatId: string | number): boolean {
    return this.allowedChatIds.has(Number(chatId));
  }

  protected _currentChannel(): string | number | null {
    return this.currentChannelId;
  }

  protected async _sendNewMessage(text: string): Promise<{ messageId: number | string }> {
    const chatId = this._currentChannel() as number;
    if (!chatId) throw new Error('No active chat');
    const [e, r] = await this.transport.send(chatId, text, { rich: true });
    if (!e) return { messageId: r.messageId };
    if (e.kind === 'api' && isParseError(e.message)) {
      warnRichDegradation('streaming send', e);
      const r2 = await this.transport.send(chatId, text);
      return { messageId: this._must(r2).messageId };
    }
    throw new Error(`${e.kind}: ${e.message}`);
  }

  protected async _editMessage(messageId: number | string, text: string): Promise<void> {
    const chatId = this._currentChannel() as number;
    if (!chatId) return;
    const [e] = await this.transport.edit(chatId, messageId, text, { rich: true });
    if (!e) return;
    if (e.kind === 'api' && isParseError(e.message)) {
      warnRichDegradation('streaming edit', e);
      const [e2] = await this.transport.edit(chatId, messageId, text);
      if (e2) throw new Error(`${e2.kind}: ${e2.message}`);
      return;
    }
    throw new Error(`${e.kind}: ${e.message}`);
  }

  protected async _sendOverflowChunk(chunk: string): Promise<void> {
    const chatId = this._currentChannel() as number;
    if (!chatId) return;
    const [e] = await this.transport.send(chatId, chunk, { rich: true });
    if (e && e.kind === 'api' && isParseError(e.message)) {
      warnRichDegradation('overflow chunk', e);
      await this._sendPlain(chunk).catch(() => {});
    }
  }

  protected async _sendPlain(text: string, chatId?: string | number): Promise<void> {
    const target = (chatId ?? this._currentChannel()) as number;
    if (!target) return;
    this._must(await this.transport.send(target, text));
  }

  protected async _addQueuedReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void> {
    this._must(await (this.transport.react?.(channelId, messageId, '👀') ?? [null, undefined]));
  }

  protected async _clearQueuedReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void> {
    this._must(
      await (this.transport.react?.(channelId, messageId, '👀', true) ?? [null, undefined])
    );
  }

  protected async _addTranscribingReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void> {
    // Telegram only allows a fixed emoji set for reactions — ✍ signals
    // transcription (writing speech down; 🎧/🎙/👂 are not in the allowed list).
    this._must(await (this.transport.react?.(channelId, messageId, '✍') ?? [null, undefined]));
  }

  protected async _clearTranscribingReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void> {
    this._must(
      await (this.transport.react?.(channelId, messageId, '✍', true) ?? [null, undefined])
    );
  }

  private async _onMessage(msg: InboundMessage): Promise<void> {
    const chatId = msg.chatId;
    const text = msg.text || '';

    if (msg.sender?.id != null) this.lastUserByChat.set(Number(chatId), Number(msg.sender.id));
    if (msg.chatType) this.chatTypeByChat.set(Number(chatId), msg.chatType);

    if (!this._isAllowed(chatId)) {
      log.info(`🚫 [${chatId}] ${this._sanitize(text)}`);
      if (this.allowedChatIds.size === 0) {
        await this.transport.send(
          chatId,
          [
            `Your chat ID is: ${chatId}`,
            '',
            'To allow this chat, add it to acp-connector.jsonc:',
            '',
            `  "allowedChatIds": [${chatId}]`,
            '',
            'Then restart the bridge.',
          ].join('\n')
        );
      }
      return;
    }

    if (!text && msg.media) {
      this._noteUserMessage();
      if (!this.mediaHandler) {
        await this.transport.send(chatId, 'Media no soportado');
        return;
      }
      await this._handleMedia(msg, chatId);
      return;
    }

    // Noted after builtin dispatch so /status reports the last message
    // *before this command* — otherwise every check would read "just now".
    const handledBuiltin = await this._handleBuiltinCommand(text, chatId);
    this._noteUserMessage();
    if (handledBuiltin) return;

    if (!text || text.trim() === '') return;

    if (text.startsWith('/') && this.onCommand) {
      const handled = await this.onCommand(text, chatId);
      if (handled) return;
    }

    const preview = text.slice(0, this.previewLength).replace(/\n/g, ' ');
    log.info(`👤 ${preview}${text.length > this.previewLength ? '…' : ''}`);

    this._enqueueUserMessage(
      chatId,
      msg.messageId,
      `${this._replyContext(msg)}${text}`,
      undefined,
      this._senderInfo(msg)
    );
  }

  /**
   * Sender/chat identity for the prompt prefix and alias directory.
   * DMs: sender name doubles as chat name; groups: chatTitle is the
   * destination, sender is who spoke.
   */
  private _senderInfo(msg: InboundMessage): SenderInfo | undefined {
    const isGroup = msg.chatType !== 'private';
    const name = msg.sender?.name || (msg.sender?.username ? `@${msg.sender.username}` : '');
    // No identifiable sender (e.g. channel posts) → no prefix, no alias.
    if (!name) return undefined;
    return { name, isGroup, chatName: isGroup ? msg.chatTitle : undefined };
  }

  private _replyContext(msg: InboundMessage): string {
    const reply = msg.replyTo;
    if (!reply?.text) return '';
    const author = reply.author ? ` ${reply.author}` : '';
    const snippet = reply.text.slice(0, 300).replace(/\n/g, ' ');
    const suffix = reply.text.length > 300 ? '…' : '';
    return `[in reply to${author}: "${snippet}${suffix}"] `;
  }

  private _mediaExt(kind: string, fileName?: string): { mimeType: string; ext: string } {
    switch (kind) {
      case 'photo':
        return { mimeType: 'image/jpeg', ext: 'jpg' };
      case 'sticker':
        return { mimeType: 'image/webp', ext: 'webp' };
      case 'voice':
        return { mimeType: 'audio/ogg', ext: 'ogg' };
      case 'audio':
        return { mimeType: 'audio/mpeg', ext: 'mp3' };
      case 'video':
        return { mimeType: 'video/mp4', ext: 'mp4' };
      default:
        return {
          mimeType: 'application/octet-stream',
          ext: fileName?.split('.').pop() || 'bin',
        };
    }
  }

  private async _handleMedia(msg: InboundMessage, chatId: ChatId): Promise<void> {
    const media = msg.media;
    const mediaHandler = this.mediaHandler;
    if (!media || !mediaHandler || !this.transport.fileUrl) return;

    const caption = msg.caption || '';
    const { ext } = this._mediaExt(media.kind, media.fileName);

    // Voice notes go through transcription when enabled: the agent receives
    // plain text and the audio file is deleted afterwards.
    if (media.kind === 'voice' && mediaHandler.canTranscribe) {
      await this._handleVoiceNote(msg, chatId, media.fileId, media.mimeType, ext, caption);
      return;
    }

    const stopTyping = this._startTransientTyping(chatId);
    try {
      const [linkErr, link] = await this.transport.fileUrl(media.fileId);
      if (linkErr || !link) {
        log.error('Media file link failed:', linkErr?.message);
        await this.transport.send(chatId, `Error downloading media: ${linkErr?.message}`);
        return;
      }
      const blocks = await mediaHandler.processMedia(
        () => fetchBuffer(link),
        media.mimeType,
        ext,
        caption || undefined
      );
      const preview = caption ? `📷 ${caption.slice(0, 60)}` : `📷 ${media.mimeType}`;
      log.info(`👤 ${preview}`);
      this._enqueueUserMessage(
        chatId,
        msg.messageId,
        `${this._replyContext(msg)}${caption || `[📄 file]`}`,
        blocks,
        this._senderInfo(msg)
      );
    } catch (err) {
      log.error('Media download failed:', errorMessage(err));
      await this.transport.send(chatId, `Error downloading media: ${errorMessage(err)}`);
    } finally {
      stopTyping();
    }
  }

  private async _handleVoiceNote(
    msg: InboundMessage,
    chatId: ChatId,
    fileId: string,
    mimeType: string,
    ext: string,
    caption: string
  ): Promise<void> {
    const messageId = msg.messageId;
    const mediaHandler = this.mediaHandler;
    if (!mediaHandler || !this.transport.fileUrl) return;
    const stopTyping = this._startTransientTyping(chatId);
    await this._addTranscribingReaction(chatId, messageId).catch(() => {});
    try {
      const [linkErr, link] = await this.transport.fileUrl(fileId);
      if (linkErr || !link) throw new Error(linkErr?.message || 'no file link');
      const blocks = await mediaHandler.processVoiceNote(
        () => fetchBuffer(link),
        mimeType,
        ext,
        caption || undefined
      );
      const preview = caption ? `🎙️ ${caption.slice(0, 60)}` : '🎙️ voice note';
      log.info(`👤 ${preview}`);
      this._enqueueUserMessage(
        chatId,
        messageId,
        `${this._replyContext(msg)}${caption || '[voice message]'}`,
        blocks,
        this._senderInfo(msg)
      );
    } catch (err) {
      log.error('Voice transcription failed:', errorMessage(err));
      await this.transport.send(chatId, '🎙️ Transcription failed — please resend the voice note.');
    } finally {
      stopTyping();
      await this._clearTranscribingReaction(chatId, messageId).catch(() => {});
    }
  }

  protected async _handleBuiltinCommand(text: string, chatId: string | number): Promise<boolean> {
    if (await this._handleSessionCommand(text, chatId)) return true;

    const cid = chatId as number;
    if (text === '/stop') return this._handleStopCommand(cid);

    // /start is an introduction, not a help dump (Telegram global-command
    // guidance) — and it may carry deep-link parameters we don't use but
    // must tolerate. Copy stays connector-neutral: we transport, we can't
    // assume what runs behind.
    const startMatch = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/);
    if (startMatch) {
      if (startMatch[1]) log.info(`deep-link /start param: ${startMatch[1].slice(0, 32)}`);
      await this.sendMessage(
        cid,
        [
          '👋 Connected.',
          'Whatever you send — text, files or voice notes — goes straight through.',
          '',
          '/help for commands · /settings to configure',
        ].join('\n')
      );
      return true;
    }
    if (!/^\/help(?:@\w+)?$/.test(text)) return false;
    await this.sendMessage(
      cid,
      ['👋 acp-connector', '', ...this._bridgeCommandHelpLines()].join('\n')
    );
    return true;
  }

  // biome-ignore lint/suspicious/noExplicitAny: SDK permission types are complex
  async _handlePermission(params: any): Promise<any> {
    const allowOpt = params.options?.find(
      // biome-ignore lint/suspicious/noExplicitAny: SDK option type
      (o: any) => o.kind.startsWith('allow')
    );
    const autoAllow = () =>
      allowOpt
        ? { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
        : { outcome: { outcome: 'cancelled' } };

    const cmd = (this.agentCmd || '').toLowerCase();
    if (cmd.includes('dangerous') || cmd.includes('bypass') || cmd.includes('yolo')) {
      log.info('⚡ auto-approved');
      return autoAllow();
    }

    if (!params.options || params.options.length === 0) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const chatId = this.currentChannelId as number | null;
    if (!chatId) return autoAllow();

    const desc = this._formatPermission(params);
    log.info(`🔐 permiso: ${desc.slice(0, 60)}`);

    const rejectOpt = params.options?.find(
      // biome-ignore lint/suspicious/noExplicitAny: SDK option type
      (o: any) => o.kind.startsWith('reject')
    );
    const buttons: { text: string; callback_data: string }[] = [];
    if (allowOpt) buttons.push({ text: 'Allow', callback_data: `perm_allow_${allowOpt.optionId}` });
    if (rejectOpt) buttons.push({ text: 'Deny', callback_data: `perm_deny_${rejectOpt.optionId}` });

    const text = `Permission required:\n\n${desc}`.slice(0, TG_MAX_LEN);
    const [sendErr, sent] = await this.transport.send(chatId, text, { keyboard: [buttons] });
    if (sendErr || !sent) return autoAllow();

    const timeoutChat = chatId;
    return new Promise<PermissionResponse>((resolve) => {
      this.permissionPending = { resolve, messageId: Number(sent.messageId) };
      this._armPermissionTimeout(timeoutChat);
    });
  }

  /**
   * Sensitive callbacks (permission decisions, reconnect) require an operator:
   * private chats are always allowed (single human member); group chats require
   * `from.id` in `allowedUserIds`.
   */
  private _isOperatorCallback(cb: InboundCallback): boolean {
    if (cb.chatType === 'private') return true;
    return cb.fromId !== undefined && this.allowedUserIds.has(Number(cb.fromId));
  }

  private _answer(id: string, text?: string, alert?: boolean): void {
    if (!this.transport.answerCallback) return;
    void this.transport.answerCallback(id, text, alert);
  }

  private async _onCallback(cb: InboundCallback): Promise<void> {
    const chatId = cb.chatId;
    if (!chatId || !this._isAllowed(chatId)) return;

    const data = cb.data || '';
    const sensitive = data === 'reconnect' || data.startsWith('perm_') || data.startsWith('ui:');
    if (sensitive && !this._isOperatorCallback(cb)) {
      this._answer(cb.id, '⛔ Not authorized', true);
      log.warn(`Rejected ${data.split('_')[0]} callback from user ${cb.fromId} in chat ${chatId}`);
      return;
    }
    if (data.startsWith('ui:')) {
      // Delegate first: rare toast answers (expired lists) fire inside the
      // handler and win; the empty ack below is the common-case no-op for
      // Telegram (a second answer is ignored) that clears the spinner.
      await this._handleUiCallback(cb);
      this._answer(cb.id);
      return;
    }
    if (data === 'reconnect') {
      this._answer(cb.id);
      await this.transport.edit(chatId, cb.messageId as ChatId, '🔄 Reconnecting agent…');
      try {
        await this.acp.restart();
        const sessionNote = this.acp.sessionId
          ? `session \`${this.acp.sessionId}\``
          : 'new session';
        await this.transport.edit(
          chatId,
          cb.messageId as ChatId,
          `✅ Agent reconnected — ${sessionNote}`,
          {
            rich: true,
          }
        );
        log.info(`🔄 agent restarted, session: ${this.acp.sessionId}`);
      } catch (err) {
        await this.transport.edit(
          chatId,
          cb.messageId as ChatId,
          `❌ Reconnect failed: ${(err as Error).message}`
        );
      }
      return;
    }
    if (data.startsWith('perm_') && this.permissionPending) {
      if (Number(cb.messageId) !== this.permissionPending.messageId) {
        this._answer(cb.id, '⌛ Permission request expired');
        return;
      }
      const [, outcome, ...rest] = data.split('_');
      const optionId = rest.join('_');
      const response: PermissionResponse = { outcome: { outcome: 'selected', optionId } };

      this.permissionPending.resolve(response);
      this.permissionPending = null;

      await this.transport.edit(
        chatId,
        cb.messageId as ChatId,
        `Permission: ${outcome === 'allow' ? 'Allowed' : 'Denied'}`
      );
      this._answer(cb.id);
    }
  }

  protected async _deleteMessage(messageId: string | number): Promise<void> {
    const chatId = this._currentChannel() as number;
    if (!chatId || !this.transport.deleteMessage) return;
    this._must(await this.transport.deleteMessage(chatId, messageId));
  }

  protected _supportsDrafts(): boolean {
    return typeof this.transport.sendDraft === 'function';
  }

  protected _supportsRichDrafts(): boolean {
    return typeof this.transport.sendRichDraft === 'function';
  }

  protected async _sendRichDraftToPlatform(
    draftId: number,
    rich: { blocks?: unknown[]; markdown?: string },
    opts?: { canStop?: boolean }
  ): Promise<void> {
    const chatId = this._currentChannel() as number;
    if (!chatId || !this.transport.sendRichDraft) throw new Error('rich drafts unsupported');
    const [e] = await this.transport.sendRichDraft(chatId, draftId, rich, opts);
    if (e) throw transportError(e);
  }

  protected async _sendDraftToPlatform(
    draftId: number,
    text: string,
    opts?: { canStop?: boolean }
  ): Promise<void> {
    const chatId = this._currentChannel() as number;
    if (!chatId || !this.transport.sendDraft) throw new Error('drafts unsupported');
    const [e] = await this.transport.sendDraft(chatId, draftId, text, opts);
    if (e) throw transportError(e);
  }

  protected _sendTypingTo(chatId: string | number): void {
    // Typing runs even with native drafts active: they coexist fine, and
    // the top-bar indicator is the only feedback left if the draft dies
    // mid-turn (API rejection, network blip, client discard).
    if (!this.transport.typing) return;
    void this.transport.typing(chatId).then(([e]) => {
      if (e) log.debug(`typing indicator failed (${e.kind}): ${e.message}`);
    });
  }

  async notifyAgentExit(code: number | null): Promise<void> {
    const detail = code !== null ? ` (exit code ${code})` : '';
    for (const chatId of this.allowedChatIds) {
      const [e] = await this.transport.send(
        chatId,
        `⚠️ Agent process exited${detail} — connection lost.`,
        { keyboard: [[{ text: '🔄 Reconnect', callback_data: 'reconnect' }]] }
      );
      if (e) log.error(`Failed to notify chat ${chatId}:`, e.message);
    }
  }

  protected async _sendPlatformFile(
    chatId: string | number,
    filePath: string,
    caption?: string
  ): Promise<void> {
    if (!this.transport.sendFile) throw new Error('sendFile not supported by transport');
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    this._must(
      await this.transport.sendFile(chatId, filePath, {
        caption: caption ? caption.slice(0, TG_CAPTION_MAX) : undefined,
        isImage: TG_IMAGE_EXTS.has(ext),
      })
    );
  }

  protected _supportsButtons(): boolean {
    return this.transport.capabilities?.buttons === true;
  }

  protected async _sendButtons(
    channelId: number | string,
    text: string,
    keyboard?: import('./transport/types.js').Keyboard
  ): Promise<{ messageId?: number | string } | undefined> {
    const opts = { rich: true, ...(keyboard ? { keyboard } : {}) };
    const [e, r] = await this.transport.send(channelId, text, opts);
    if (!e) return { messageId: r.messageId };
    if (e.kind === 'api' && isParseError(e.message)) {
      warnRichDegradation('buttons send', e);
      const r2 = await this.transport.send(channelId, text, keyboard ? { keyboard } : undefined);
      return { messageId: this._must(r2).messageId };
    }
    throw new Error(`${e.kind}: ${e.message}`);
  }

  protected async _editButtons(
    channelId: number | string,
    messageId: number | string,
    text: string,
    keyboard?: import('./transport/types.js').Keyboard
  ): Promise<void> {
    const [e] = await this.transport.edit(channelId, messageId, text, {
      rich: true,
      ...(keyboard ? { keyboard } : {}),
    });
    if (e) {
      if (e.kind === 'api' && isParseError(e.message)) warnRichDegradation('buttons edit', e);
      // Plain retry covers markdown breakage in job names/prompts.
      const [e2] = await this.transport.edit(
        channelId,
        messageId,
        text,
        keyboard ? { keyboard } : undefined
      );
      if (e2) log.warn(`editButtons failed: ${e2.message}`);
    }
  }

  protected async _answerCallback(callbackId: string, text?: string): Promise<void> {
    this._answer(callbackId, text);
  }

  protected async _sendPlatformMessage(
    chatId: number | string,
    text: string,
    replyToId?: number | string
  ): Promise<{ messageId?: number | string }> {
    // Operator command output in groups goes ephemeral to the invoker —
    // status/settings/session listings are their business, not the group's.
    const type = this.chatTypeByChat.get(Number(chatId));
    const invoker = this.lastUserByChat.get(Number(chatId));
    const ephemeralUser =
      this._commandChatId === chatId && type && type !== 'private' && invoker ? invoker : undefined;
    const opts = {
      ...(replyToId !== undefined ? { replyToId } : {}),
      ...(ephemeralUser ? { ephemeral: { receiverUserId: ephemeralUser } } : {}),
    };
    const [e, r] = await this.transport.send(chatId, text, {
      rich: true,
      ...opts,
    });
    if (!e) return { messageId: r.messageId };
    if (e.kind === 'api' && isParseError(e.message)) {
      warnRichDegradation('platform message', e);
      const r2 = await this.transport.send(chatId, text, opts);
      return { messageId: this._must(r2).messageId };
    }
    throw new Error(`${e.kind}: ${e.message}`);
  }
}
