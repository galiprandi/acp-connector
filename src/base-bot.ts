import type {
  AvailableCommand,
  ContentBlock,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionInfo,
} from '@agentclientprotocol/sdk';
import { type AcpClient, BRIDGE_VERSION } from './acp-client.js';
import type { AliasDirectory } from './aliases.js';
import type { PlatformBot, PromptSource } from './bot.js';
import { identityPrefix, type SenderInfo } from './identity.js';
import { type JobManager, platformTimeRenderer, systemTimezone, tzOffsetMs } from './jobs.js';
import { log } from './logger.js';
import type { MediaHandler } from './media.js';
import type { InboundCallback, Keyboard, TransportHealth } from './transport/types.js';
import {
  errorLine,
  filterRows,
  footerLine,
  optionIcon,
  type PickerRow,
  renderPickerList,
  truncPrompt,
} from './ui.js';
import type { WebhookEmitter } from './webhooks.js';

const STREAM_BATCH_MS = 800;

/** Tool-call kind → action icon (ACP standard kinds, harness-independent).
 * Unknown/absent kinds fall back to the generic wrench at render time. */
const TOOL_KIND_ICONS: Record<string, string> = {
  search: '🔍',
  fetch: '🌐',
  execute: '💻',
  read: '📄',
  edit: '✍️',
  think: '🧠',
};
const MAX_QUEUE = 100;

/**
 * Namespace for agent commands in platform menus (`acp_compact`), so they
 * never collide with bridge commands. Telegram command names only allow
 * lowercase letters, digits and underscores, which rules out a colon.
 */
export const AGENT_COMMAND_PREFIX = 'acp_';

/**
 * Resolve user text to an agent command. The command must be advertised by
 * the agent, either bare (`/compact`) or under the bridge namespace
 * (`/acp_compact`); the latter is rewritten to what the agent expects.
 */
export function resolveAgentCommand(
  text: string,
  commands: AvailableCommand[] | null | undefined
): string | null {
  const trimmed = text.trim();
  if (trimmed.includes('\n')) return null;
  const match = /^\/([A-Za-z0-9_:-]+)(?:\s+(.*))?$/.exec(trimmed);
  if (!match?.[1]) return null;
  const advertised = (name: string) => commands?.some((c) => c.name === name) ?? false;
  if (advertised(match[1])) return trimmed;
  if (!match[1].startsWith(AGENT_COMMAND_PREFIX)) return null;
  const bare = match[1].slice(AGENT_COMMAND_PREFIX.length);
  if (!advertised(bare)) return null;
  return `/${bare}${match[2] ? ` ${match[2]}` : ''}`;
}

export interface BaseBotOpts {
  acp: AcpClient;
  agentCmd: string;
  showThoughts: boolean;
  showTools: boolean;
  showPlan: boolean;
  /** Telegram native streaming drafts in private chats (default true). */
  nativeDrafts?: boolean;
  /** Show Telegram's native Stop button on streaming drafts (default true). */
  nativeStopButton?: boolean;
  streaming: boolean;
  echoInjectedPrompts: boolean;
  mediaHandler: MediaHandler | null;
  onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null;
  onPrompt: ((text: string, chatId: number | string) => void) | null;
  /**
   * Allow `/commands` (e.g. /a2a, /sessions, /jobs) to be run by prompts with
   * source 'http' (POST /prompt). Default false: prompt text sent over
   * HTTP is agent input, never bridge administration.
   */
  httpCommandsAllowed?: boolean;
  /** Max chars for 👤/🤖 log previews (default 150). */
  logPreviewLength?: number;
  /** Platform label used in identity prefixes and chat aliases ('telegram', 'discord'). */
  platformName?: string;
  /** Chat alias directory — fed on every inbound user message. */
  aliases?: AliasDirectory | null;
  /** `config.timezone` — used by /time and job schedule rendering. */
  timezone?: string;
  /** Optional one-line job summary for /status (JobManager.summary). */
  jobsSummary?: () => string | null;
  /** JobManager — powers the interactive /jobs drill-down callbacks. */
  jobs?: JobManager;
  /** Optional one-line A2A summary for /status (peer counts). */
  networkSummary?: () => string | null;
  /** Optional bridge-aggregated transport summary for /status — without it
   *  the bot falls back to its own transport health. */
  transportsSummary?: () => string | null;
  /** Fired on every inbound user message (allowed chats) — the bridge uses
   *  it to persist lastUserMessageAt across restarts. */
  onUserMessageAt?: (ms: number) => void;
  /** Seed for the in-memory lastUserMessageAt — the persisted bridge-wide
   *  value at boot, so /status and /health survive restarts. */
  lastUserMessageAtMs?: number | null;
  /** Auto-cancel unanswered permission requests after this many ms (0 = never). */
  permissionTimeoutMs?: number;
  /**
   * Ms to wait for the agent to honor session/cancel before restarting
   * the process (default 30_000). The turn not settling means the agent
   * is stuck — the bridge owns the child process and can escalate.
   */
  cancelTimeoutMs?: number;
}

export interface QueueItem {
  /** Target chat; absent for headless/injected prompts with no chat reply surface. */
  channelId?: string | number;
  text: string;
  blocks?: ContentBlock[];
  onComplete?: (response: string, error?: string) => void;
  /** Optional streaming hook — called per text chunk (used by A2A SSE). */
  onChunk?: (chunk: string) => void;
  /** Original user message id — used to react/clear a queued indicator. */
  messageId?: string | number;
  /** True if a queued reaction was added to messageId while waiting. */
  queuedReaction?: boolean;
  /** Sender/chat identity — prefixes the prompt so the agent knows who is talking. */
  sender?: SenderInfo;
  /** Injected-prompt origin (job/http/a2a); undefined for user messages. */
  source?: PromptSource;
}

export interface PermissionResponse {
  outcome: {
    outcome: 'selected' | 'cancelled';
    optionId?: string;
  };
}

export interface PermissionPending {
  resolve: (response: PermissionResponse) => void;
  /** Id of the message carrying the permission buttons — stale buttons from
   * older prompts must not resolve the current pending request. */
  messageId?: number | string;
  /** Auto-cancel timer — armed when the buttons are shown. */
  timer?: NodeJS.Timeout;
}

export abstract class BaseBot implements PlatformBot {
  protected acp: AcpClient;
  protected agentCmd: string;
  protected showThoughts: boolean;
  protected showTools: boolean;
  protected showPlan: boolean;
  protected nativeDrafts: boolean;
  protected nativeStopButton: boolean;
  protected streaming: boolean;
  protected echoInjectedPrompts: boolean;
  protected mediaHandler: MediaHandler | null;
  /** When true, prompts from POST /prompt (source 'http') may run bridge commands. */
  httpCommandsAllowed: boolean;
  onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null;
  protected onPrompt: ((text: string, chatId: number | string) => void) | null;
  protected queue: QueueItem[];
  protected busy: boolean;
  /** True while the queue loop owns (or is waiting to acquire) the turn. */
  private _queueActive: boolean;
  protected currentMessageId: number | string | null;
  protected streamBuffer: string;
  protected streamTimer: NodeJS.Timeout | null;
  protected streamDirty: boolean;
  protected currentChannelId: string | number | null;
  protected permissionPending: PermissionPending | null;
  protected toolCalls: Map<string, { title?: string; status?: string; kind?: string }>;
  protected planText: string;
  protected typingTimer: NodeJS.Timeout | null;
  /** Model reasoning accumulated separately — ephemeral draft material,
   * never part of the persisted final message. */
  protected thoughtBuffer: string;
  /** Native-draft turn state: active while a Telegram draft carries the
   * streaming feedback instead of a real (editable) message. */
  protected draftActive: boolean;
  protected draftSeq: number;
  protected draftHeartbeatTimer: NodeJS.Timeout | null;
  /** Chat currently inside a builtin-command dispatch — platforms use it to
   * render operator output ephemeral in groups. Null outside commands. */
  protected _commandChatId: string | number | null = null;
  protected startedAt: number;
  protected previewLength: number;
  protected platformName: string;
  protected aliases: AliasDirectory | null;
  protected timezone?: string;
  /** Last chat that sent a user message — fallback target for agent file sends. */
  protected lastUserChannelId: string | number | null;
  /** Last /sessions listing — lets /session <n> resolve numbers to ids. */
  private lastSessionList: { sessions: SessionInfo[]; at: number } | null;
  protected jobsSummary?: () => string | null;
  /** JobManager for interactive /jobs callbacks. */
  protected jobs?: JobManager;
  protected networkSummary?: () => string | null;
  protected transportsSummary?: () => string | null;
  /** Outbound event webhooks — null when none are configured. */
  protected webhooks: WebhookEmitter | null = null;
  /** Auto-cancel window for unanswered permission requests (0 = never). */
  protected permissionTimeoutMs: number;
  /** Ms before an ignored cancellation escalates to an agent restart. */
  protected cancelTimeoutMs: number;
  /** Active cancellation: set by /stop, cleared when the turn settles. */
  protected cancelState: { requestedAt: number; timer: NodeJS.Timeout } | null;
  protected busySince: number | null;
  protected lastTurnEndAt: number | null;
  /** Last inbound user message (allowed chats), ms epoch — seeded from the
   *  persisted bridge-wide value at boot, advanced on every user message. */
  protected lastUserMessageAtMs: number | null;
  /** Most recent prompt-processing failure — surfaced by /status. */
  private lastError: { message: string; at: number } | null;
  /** Persistence hook fired on every inbound user message. */
  protected onUserMessageAt?: (ms: number) => void;
  /** Transport health for /status — subclasses with a transport override it. */
  transportHealth?(): TransportHealth;

  protected abstract readonly maxLen: number;

  protected constructor({
    acp,
    agentCmd,
    showThoughts,
    showTools,
    showPlan,
    nativeDrafts = true,
    nativeStopButton = true,
    streaming,
    echoInjectedPrompts,
    mediaHandler,
    onCommand,
    onPrompt,
    httpCommandsAllowed = false,
    logPreviewLength,
    platformName = 'unknown',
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
  }: BaseBotOpts) {
    this.acp = acp;
    this.agentCmd = agentCmd;
    this.showThoughts = showThoughts;
    this.showTools = showTools;
    this.showPlan = showPlan;
    this.nativeDrafts = nativeDrafts;
    this.nativeStopButton = nativeStopButton;
    this.streaming = streaming;
    this.echoInjectedPrompts = echoInjectedPrompts;
    this.mediaHandler = mediaHandler;
    this.httpCommandsAllowed = httpCommandsAllowed;
    this.onCommand = onCommand;
    this.onPrompt = onPrompt;
    this.queue = [];
    this.busy = false;
    this._queueActive = false;
    this.currentMessageId = null;
    this.streamBuffer = '';
    this.streamTimer = null;
    this.streamDirty = false;
    this.currentChannelId = null;
    this.permissionPending = null;
    this.toolCalls = new Map();
    this.planText = '';
    this.typingTimer = null;
    this.thoughtBuffer = '';
    this.draftActive = false;
    this.draftSeq = 0;
    this.draftHeartbeatTimer = null;
    this.startedAt = Date.now();
    this.previewLength = Math.max(20, Math.floor(logPreviewLength ?? 150));
    this.platformName = platformName;
    this.aliases = aliases;
    this.timezone = timezone;
    this.lastUserChannelId = null;
    this.lastSessionList = null;
    this.jobsSummary = jobsSummary;
    this.jobs = jobs;
    this.networkSummary = networkSummary;
    this.transportsSummary = transportsSummary;
    this.lastError = null;
    this.permissionTimeoutMs = permissionTimeoutMs ?? 10 * 60_000;
    this.cancelTimeoutMs = cancelTimeoutMs ?? 30_000;
    this.cancelState = null;
    this.busySince = null;
    this.lastTurnEndAt = null;
    this.onUserMessageAt = onUserMessageAt;
    this.lastUserMessageAtMs = lastUserMessageAtMs ?? null;
  }

  abstract start(): Promise<void>;
  abstract stop(): void;
  abstract notifyAgentExit(code: number | null): Promise<void>;

  /**
   * Send a message to a chat, splitting text longer than the platform limit
   * (`maxLen`) into continuation chunks. Chunks prefer paragraph (`\n\n`),
   * then line (`\n`), then word (space) boundaries over hard cuts, and
   * continuations are threaded as replies to the first chunk when the
   * platform supports it.
   */
  async sendMessage(
    chatId: number | string,
    text: string,
    keyboard?: import('./transport/types.js').Keyboard
  ): Promise<void> {
    if (!this.ownsChat(chatId)) {
      log.warn(`dropping sendMessage to foreign chat ${this._maskId(chatId)} — not in allowlist`);
      return;
    }
    if (keyboard && this._supportsButtons()) {
      const chunks = this._chunkText(text);
      let replyToId: number | string | undefined;
      for (const chunk of chunks.slice(0, -1)) {
        const sent = await this._sendPlatformMessage(chatId, chunk, replyToId);
        replyToId = sent?.messageId ?? replyToId;
      }
      const last = chunks.at(-1);
      if (last !== undefined) await this._sendButtons(chatId, last, keyboard);
      return;
    }
    const chunks = this._chunkText(text);
    let replyToId: number | string | undefined;
    for (const chunk of chunks) {
      const sent = await this._sendPlatformMessage(chatId, chunk, replyToId);
      replyToId = sent?.messageId ?? replyToId;
    }
  }

  /**
   * Split text into chunks of at most `maxLen` chars, preferring
   * paragraph/line/word boundaries over mid-word hard cuts.
   */
  protected _chunkText(text: string): string[] {
    const chunks: string[] = [];
    let rest = text;
    while (rest.length > this.maxLen) {
      const window = rest.slice(0, this.maxLen);
      let idx = window.lastIndexOf('\n\n');
      if (idx <= 0) idx = window.lastIndexOf('\n');
      if (idx <= 0) idx = window.lastIndexOf(' ');
      if (idx <= 0) idx = this.maxLen;
      chunks.push(rest.slice(0, idx));
      rest = rest.slice(idx);
    }
    if (rest.length > 0) chunks.push(rest);
    return chunks;
  }

  /**
   * Platform primitive: send ONE message (already within `maxLen`).
   * `replyToId` is set for continuation chunks — platforms that support
   * replies should thread them to the first chunk's message id.
   * Returns the sent message id when available.
   */
  protected abstract _sendPlatformMessage(
    chatId: number | string,
    text: string,
    replyToId?: number | string
  ): Promise<{ messageId?: number | string } | undefined>;

  // ---------------------------------------------------------- interactive UI

  /**
   * True when the platform renders inline keyboards — drives the ≤ 6
   * interactive representation rule across /settings and /jobs. Platforms
   * override; the base default is the text fallback.
   */
  protected _supportsButtons(): boolean {
    return false;
  }

  /** Public probe for bridge wiring (JobManager buttons flag). */
  get uiButtons(): boolean {
    return this._supportsButtons();
  }

  /**
   * Send one message with an inline keyboard. Base fallback drops the
   * keyboard and sends plain text — platforms with buttons override.
   */
  protected async _sendButtons(
    channelId: number | string,
    text: string,
    _keyboard?: Keyboard
  ): Promise<{ messageId?: number | string } | undefined> {
    await this.sendMessage(channelId, text);
    return undefined;
  }

  /**
   * Edit a message in place, optionally replacing its keyboard — the
   * drill-down navigation primitive. Base fallback sends a new message.
   */
  protected async _editButtons(
    channelId: number | string,
    _messageId: number | string,
    text: string,
    _keyboard?: Keyboard
  ): Promise<void> {
    await this.sendMessage(channelId, text);
  }

  /** Toast/ack for a callback tap — platforms override, base is a noop. */
  protected async _answerCallback(_callbackId: string, _text?: string): Promise<void> {}

  protected abstract _sendNewMessage(text: string): Promise<{ messageId: number | string }>;
  protected abstract _editMessage(messageId: number | string, text: string): Promise<void>;
  protected abstract _sendOverflowChunk(chunk: string): Promise<void>;
  protected abstract _sendPlain(text: string, chatId?: string | number): Promise<void>;
  /**
   * Platform primitive: send a local file to a chat (document or media
   * with preview depending on platform/type). Used by the acp-tools
   * `send_file` tool — path validation happens in the bridge API.
   */
  protected abstract _sendPlatformFile(
    chatId: string | number,
    filePath: string,
    caption?: string
  ): Promise<void>;

  /**
   * Send a local file to a chat — entry point for the acp-tools
   * `send_file` tool. Implemented per platform via _sendPlatformFile.
   */
  async sendFile(chatId: number | string, filePath: string, caption?: string): Promise<void> {
    await this._sendPlatformFile(chatId, filePath, caption);
  }

  /** Platform label ('telegram', 'discord') — used for alias routing. */
  get platform(): string {
    return this.platformName;
  }

  /**
   * Chat the agent is currently talking to: the busy prompt's channel,
   * falling back to the last chat that sent a user message. Null when no
   * user chat is known (e.g. only cron/http traffic so far).
   */
  defaultChatTarget(): { platform: string; chatId: string | number } | null {
    const chatId = this.busy ? this.currentChannelId : this.lastUserChannelId;
    if (chatId === null || chatId === undefined) return null;
    return { platform: this.platformName, chatId };
  }

  protected abstract _addQueuedReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void>;
  protected abstract _clearQueuedReaction(
    channelId: string | number,
    messageId: string | number
  ): Promise<void>;
  protected abstract _currentChannel(): string | number | null;

  /**
   * Delivery routing + allowlist defense: true when this chatId belongs to
   * this bot. Platforms with an allowlist override it; the default is open
   * (test harnesses, single-platform headless use).
   */
  ownsChat(_chatId: string | number): boolean {
    return true;
  }

  /** Masked chat id for logs — last 4 chars only, never the full id. */
  protected _maskId(chatId: string | number): string {
    const raw = String(chatId);
    return raw.length <= 4 ? '****' : `…${raw.slice(-4)}`;
  }

  /**
   * Health snapshot for /health aggregation — busy state, queue depth and
   * cancel-pending as observed from inside the queue machine.
   */
  /** Stamp an inbound user message: in-memory for /status + /health, and
   *  the injected hook persists it bridge-wide. Only allowed-chat traffic
   *  reaches this — injected prompts (jobs/http/a2a) are not user messages. */
  protected _noteUserMessage(): void {
    const ms = Date.now();
    this.lastUserMessageAtMs = ms;
    this.onUserMessageAt?.(ms);
  }

  getHealthInfo(): {
    platform: string;
    busy: boolean;
    busySince: string | null;
    queueLen: number;
    lastTurnEndAt: string | null;
    lastUserMessageAt: string | null;
    cancelPending: boolean;
    pollingState?: 'ok' | 'degraded' | 'error';
    lastSuccessfulPollAt?: string | null;
    consecutiveFailures?: number;
    lastError?: string | null;
  } {
    const polling = this.transportHealth?.().polling;
    return {
      platform: this.platformName,
      busy: this.busy,
      busySince: this.busySince === null ? null : new Date(this.busySince).toISOString(),
      queueLen: this.queue.length,
      lastTurnEndAt:
        this.lastTurnEndAt === null ? null : new Date(this.lastTurnEndAt).toISOString(),
      lastUserMessageAt:
        this.lastUserMessageAtMs === null ? null : new Date(this.lastUserMessageAtMs).toISOString(),
      cancelPending: this.cancelState !== null,
      // Polling supervision flattens into the platform entry so fleet
      // checks parse one object per platform — no secrets, just
      // classifier strings like '409 Conflict'.
      ...(polling
        ? {
            pollingState: polling.state,
            lastSuccessfulPollAt: polling.lastSuccessfulPollAt,
            consecutiveFailures: polling.consecutiveFailures,
            lastError: polling.lastError,
          }
        : {}),
    };
  }
  protected abstract _handleBuiltinCommand(
    text: string,
    channelId: string | number
  ): Promise<boolean>;

  /**
   * Handle bridge commands. Noun-first grammar:
   *   /sessions [new|<n>|<id>|rm <ref>]  — session lifecycle
   *   /settings [<id> [n|value]]         — session settings (absorbs /mode, /model)
   *   /queue [rm <n>|clear]              — pending prompt queue
   *   /time                              — host/settings/UTC clocks
   *   /status                            — agent state summary
   * Returns true if the command was handled, false otherwise.
   */
  protected async _handleSessionCommand(
    text: string,
    channelId: string | number
  ): Promise<boolean> {
    if (!text.startsWith('/')) return false;
    const parts = text.slice(1).split(/\s+/);
    const cmd = parts[0];
    const arg = parts.slice(1).join(' ').trim();

    switch (cmd) {
      case 'sessions':
        return this._handleSessionsCommand(channelId, arg);
      case 'settings':
        return this._handleConfigCommand(channelId, parts.slice(1));
      case 'queue':
        return this._handleQueueCommand(channelId, arg);
      case 'time':
        return this._handleTimeCommand(channelId);
      case 'status':
        return this._handleStatusCommand(channelId);
      default:
        return false;
    }
  }

  private async _handleSessionsCommand(channelId: string | number, arg: string): Promise<boolean> {
    if (!arg) return this._handleListSessions(channelId);
    const [sub, ...rest] = arg.split(/\s+/);
    const restStr = rest.join(' ').trim();

    if (sub === 'new') return this._handleNewSession(channelId);
    if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
      return this._handleDeleteSession(channelId, restStr);
    }
    // `/sessions <n|id>` — numeric indexes the cached /sessions list,
    // anything else is a literal session id (full or unique prefix).
    return this._handleSwitchSession(channelId, arg);
  }

  private async _handleNewSession(channelId: string | number): Promise<boolean> {
    if (this.busy) {
      await this.sendMessage(channelId, errorLine('Agent is busy', '/stop first, then retry'));
      return true;
    }
    try {
      const newId = await this.acp.newSession();
      await this.sendMessage(channelId, `💬 New session · ${newId}`);
      log.info(`🆕 new session: ${newId}`);
    } catch (err) {
      await this.sendMessage(
        channelId,
        errorLine('Failed to create session', (err as Error).message)
      );
    }
    return true;
  }

  /** Cached /sessions list stays valid for index lookups for this long. */
  private static readonly SESSION_LIST_TTL_MS = 10 * 60 * 1000;

  private async _handleListSessions(channelId: string | number): Promise<boolean> {
    try {
      const sessions = await this.acp.listSessions();
      this.lastSessionList = { sessions, at: Date.now() };
      if (sessions.length === 0) {
        await this.sendMessage(channelId, '💬 No sessions · /sessions new');
        return true;
      }
      const lines = sessions.map((s, i) => {
        const raw = s.title?.trim() || s.sessionId.slice(0, 12);
        const title = raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
        const mark = s.sessionId === this.acp.sessionId ? ' ✓' : '';
        const age = s.updatedAt ? ` · ${this._formatSessionAge(s.updatedAt)}` : '';
        return `${i + 1}. ${title}${mark}${age}`;
      });
      await this.sendMessage(
        channelId,
        [
          `💬 Sessions (${sessions.length})`,
          '',
          ...lines,
          '',
          footerLine('new', '/sessions new'),
          footerLine('switch', '/sessions 2'),
        ].join('\n')
      );
    } catch (err) {
      await this.sendMessage(channelId, errorLine('Cannot list sessions', (err as Error).message));
    }
    return true;
  }

  /** Compact age label for a session's updatedAt ("2h ago", "3d ago", date). */
  private _formatSessionAge(iso: string): string {
    const then = Date.parse(iso);
    if (Number.isNaN(then)) return '';
    const mins = Math.floor((Date.now() - then) / 60000);
    if (mins < 1) return 'now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    return iso.slice(0, 10);
  }

  /**
   * Resolve a /session argument: a bare number indexes into the cached
   * /sessions listing; anything else is treated as a literal session id
   * (full or unique prefix handled by the agent).
   */
  private _resolveSessionArg(arg: string): { id: string } | { error: string } {
    if (/^\d+$/.test(arg)) {
      const cached = this.lastSessionList;
      const fresh =
        cached && Date.now() - cached.at < BaseBot.SESSION_LIST_TTL_MS ? cached.sessions : null;
      if (!fresh) {
        return { error: errorLine('No list in context', 'run /sessions first') };
      }
      const idx = Number.parseInt(arg, 10) - 1;
      const hit = fresh[idx];
      if (!hit) {
        return { error: errorLine(`No session #${arg}`, `${fresh.length} in the last list`) };
      }
      return { id: hit.sessionId };
    }
    return { id: arg };
  }

  private async _handleSwitchSession(channelId: string | number, arg: string): Promise<boolean> {
    if (!arg) {
      await this.sendMessage(
        channelId,
        errorLine('Missing session', '/sessions <n> or /sessions <id>')
      );
      return true;
    }
    if (this.busy) {
      await this.sendMessage(channelId, errorLine('Agent is busy', '/stop first, then retry'));
      return true;
    }
    const resolved = this._resolveSessionArg(arg);
    if ('error' in resolved) {
      await this.sendMessage(channelId, resolved.error);
      return true;
    }
    try {
      const id = await this.acp.loadSession(resolved.id);
      await this.sendMessage(channelId, `💬 Switched · ${id}`);
      log.info(`🔄 switched to session: ${id}`);
    } catch (err) {
      await this.sendMessage(
        channelId,
        errorLine('Failed to switch session', (err as Error).message)
      );
    }
    return true;
  }

  private async _handleDeleteSession(channelId: string | number, arg: string): Promise<boolean> {
    if (!arg) {
      await this.sendMessage(channelId, errorLine('Missing session', '/sessions rm <n|id>'));
      return true;
    }
    // Numeric refs resolve against the cached /sessions list too.
    let target = arg;
    if (/^\d+$/.test(arg)) {
      const resolved = this._resolveSessionArg(arg);
      if ('error' in resolved) {
        await this.sendMessage(channelId, resolved.error);
        return true;
      }
      target = resolved.id;
    }
    if (target === this.acp.sessionId) {
      await this.sendMessage(
        channelId,
        errorLine('Cannot delete the active session', '/sessions new first')
      );
      return true;
    }
    try {
      await this.acp.deleteSession(target);
      await this.sendMessage(channelId, `💬 Deleted · ${target}`);
      log.info(`🗑 deleted session: ${target}`);
    } catch (err) {
      await this.sendMessage(
        channelId,
        errorLine('Failed to delete session', (err as Error).message)
      );
    }
    return true;
  }

  /**
   * Resolve a queued item's completion callback and clear its queued
   * reaction when it is removed without ever being processed. Idempotent
   * callbacks are safe; throwing callbacks must not break queue cleanup.
   */
  private _discardQueuedItem(item: QueueItem, reason: string): void {
    if (item.queuedReaction && item.messageId !== undefined && item.channelId !== undefined) {
      this._clearQueuedReaction(item.channelId, item.messageId).catch(() => {});
    }
    try {
      item.onComplete?.('', reason);
    } catch (err) {
      log.warn(`onComplete for cancelled prompt failed: ${(err as Error).message}`);
    }
  }

  /** Drop every queued item, resolving their callbacks with `reason`. */
  private _clearQueued(reason: string): number {
    const items = this.queue.splice(0);
    for (const item of items) this._discardQueuedItem(item, reason);
    return items.length;
  }

  private async _handleQueueCommand(channelId: string | number, arg: string): Promise<boolean> {
    const sub = arg.split(/\s+/)[0]?.toLowerCase();

    if (sub === 'clear') {
      const count = this._clearQueued('queue cleared');
      await this.sendMessage(
        channelId,
        count === 0 ? '📥 Queue is already empty' : `📥 Cleared ${count} queued prompt(s)`
      );
      return true;
    }

    if (sub === 'rm' || sub === 'cancel') {
      const idx = parseInt(arg.split(/\s+/)[1] ?? '', 10);
      if (Number.isNaN(idx) || idx < 1 || idx > this.queue.length) {
        await this.sendMessage(
          channelId,
          errorLine(`No queued prompt #${arg.split(/\s+/)[1] ?? ''}`, '/queue to list')
        );
        return true;
      }
      const [removed] = this.queue.splice(idx - 1, 1);
      this._discardQueuedItem(removed, 'cancelled');
      await this.sendMessage(channelId, `📥 Cancelled ${idx} · ${truncPrompt(removed.text)}`);
      return true;
    }

    if (this.queue.length === 0) {
      await this.sendMessage(channelId, '📥 Queue is empty');
      return true;
    }
    const lines = this.queue.map((item, i) => `${i + 1}. ${truncPrompt(item.text)}`);
    await this.sendMessage(
      channelId,
      [
        `📥 Queue (${this.queue.length})`,
        '',
        ...lines,
        '',
        footerLine('rm', '/queue rm 1'),
        footerLine('clear', '/queue clear'),
      ].join('\n')
    );
    return true;
  }

  /**
   * /time — the three clocks that matter for scheduling: the bridge
   * host's system zone, the operator's configured timezone, and UTC.
   * The agent has no clock of its own — this is the authoritative
   * reference the operator (and the agent, via job confirmations)
   * can check against.
   */
  private async _handleTimeCommand(channelId: string | number): Promise<boolean> {
    const now = new Date();
    const primaryTz = this.timezone ?? systemTimezone();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: primaryTz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).formatToParts(now);
    const pv = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const offsetMs = tzOffsetMs(primaryTz, now.getTime());
    const offH = Math.trunc(offsetMs / 3600000);
    const offM = Math.abs(Math.trunc((offsetMs % 3600000) / 60000));
    const offLabel = `UTC${offH >= 0 ? '+' : '-'}${Math.abs(offH)}${offM ? `:${String(offM).padStart(2, '0')}` : ''}`;
    const primary = `🕐 ${pv('weekday')} ${pv('month')} ${pv('day')}, ${pv('hour')}:${pv('minute')} ${pv('dayPeriod')} (${offLabel})`;
    const utcTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(now);
    const lines = [
      primary,
      `Host · \`${systemTimezone()}\``,
      this.timezone ? `Config · \`${this.timezone}\`` : 'Config · not set',
      `UTC · ${utcTime}`,
    ];
    await this.sendMessage(channelId, lines.join('\n'));
    return true;
  }

  /**
   * Session label for /status: the raw id plus the session title when
   * the agent's session list exposes one. Title lookup is best-effort —
   * unsupported agents and busy agents degrade to the bare id.
   */
  private async _sessionStatusLabel(): Promise<string> {
    const id = this.acp.sessionId;
    if (!id) return 'none';
    const cached = this.lastSessionList;
    const fresh =
      cached && Date.now() - cached.at < BaseBot.SESSION_LIST_TTL_MS ? cached.sessions : null;
    let sessions = fresh;
    if (!sessions) {
      // Race a short timeout: a busy agent may not answer session/list
      // promptly, and /status must stay instant.
      const listReq = this.acp.listSessions().catch(() => null);
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000));
      sessions = await Promise.race([listReq, timeout]);
      if (sessions) this.lastSessionList = { sessions, at: Date.now() };
    }
    const entry = sessions?.find((s) => s.sessionId === id);
    const title = entry?.title?.trim();
    // Title-first: on a phone the title IS the session; the raw id is the
    // fallback when the agent lists none. Titles truncate at 32 chars.
    const label = title ? (title.length > 32 ? `${title.slice(0, 32)}…` : title) : id.slice(0, 8);
    const parts = [label];
    if (entry?.updatedAt) {
      const age = this._formatSessionAge(entry.updatedAt);
      if (age) parts.push(`active ${age}`);
    }
    return parts.join(' · ');
  }

  private async _handleStatusCommand(channelId: string | number): Promise<boolean> {
    const uptime = this._fmtDuration(Date.now() - this.startedAt);
    const lines: string[] = [`📊 acp-connector v${BRIDGE_VERSION} · up ${uptime}`];

    // Line 2 — the hang signal: busy duration, cancel pendings, queue depth.
    if (this.busy) {
      const parts = [`🔴 busy ${this._fmtDuration(Date.now() - (this.busySince ?? Date.now()))}`];
      if (this.cancelState) {
        parts.push(
          `cancel pending ${this._fmtDuration(Date.now() - this.cancelState.requestedAt)}`
        );
      }
      parts.push(`queue ${this.queue.length}`);
      lines.push(parts.join(' · '));
    } else {
      const parts = ['🟢 idle'];
      if (this.lastTurnEndAt) {
        parts.push(
          `last turn ${this._formatSessionAge(new Date(this.lastTurnEndAt).toISOString())}`
        );
      }
      parts.push(`queue ${this.queue.length}`);
      lines.push(parts.join(' · '));
    }

    // Last user message — the liveness signal operators actually ask
    // about ("is anyone talking to it?"). Seeded from persisted state, so
    // it survives restarts; omitted when no message was ever seen.
    if (this.lastUserMessageAtMs !== null) {
      const age = this._formatSessionAge(new Date(this.lastUserMessageAtMs).toISOString());
      lines.push(`👤 last user msg ${age}`);
    }

    // Model line — configOptions matched by category with well-known id
    // fallbacks (agents name them differently: effort/thought_level/
    // reasoning_effort are all the same knob). Values render as display
    // names with their semantic icon: 🧠 SWE-2.1 · 🧭 Code · 💭 Medium
    const opts = this.acp.configOptions ?? [];
    const pickOpt = (cat: string, ids: string[]) =>
      opts.find((o) => (o as { category?: string }).category === cat || ids.includes(o.id));
    const displayOf = (o: SessionConfigOption | undefined): string | null => {
      if (!o) return null;
      if (o.type === 'boolean') return String(o.currentValue);
      const match = this._configSelectOptions(o).find((x) => x.value === o.currentValue);
      return match ? match.name : o.currentValue == null ? null : String(o.currentValue);
    };
    const model = displayOf(pickOpt('model', ['model']));
    let mode = displayOf(pickOpt('mode', ['mode']));
    if (!mode && this.acp.modes) {
      const cur = this.acp.modes.currentModeId;
      mode = this.acp.modes.availableModes?.find((m) => m.id === cur)?.name ?? cur ?? null;
    }
    const thought = displayOf(
      pickOpt('thought_level', ['thought_level', 'effort', 'reasoning_effort', 'reasoningEffort'])
    );
    const modelParts = [
      model ? `🧠 ${model}` : null,
      mode ? `🧭 ${mode}` : null,
      thought ? `💭 ${thought}` : null,
    ].filter(Boolean);
    if (modelParts.length > 0) lines.push(modelParts.join(' · '));

    // Agent identity — captured from the ACP initialize handshake.
    const info = this.acp.agentInfo;
    const agentParts: string[] = [];
    if (info) agentParts.push(`${info.title ?? info.name} ${info.version}`);
    if (this.acp.protocolVersion) agentParts.push(`ACP v${this.acp.protocolVersion}`);
    const pid = this.acp.proc?.pid;
    if (pid) agentParts.push(`pid ${pid}`);
    if (agentParts.length > 0) lines.push(`🤖 ${agentParts.join(' · ')}`);

    // Memory + restart count — the remote leak/stability watch.
    const mem = process.memoryUsage();
    lines.push(
      `💾 heap ${Math.round(mem.heapUsed / 1048576)}MB / rss ${Math.round(mem.rss / 1048576)}MB · restarts ${this.acp.restartCount}`
    );

    // Session — id, title and last activity when the agent lists them.
    lines.push(`💬 ${await this._sessionStatusLabel()}`);

    // Transports — bridge-aggregated view when injected, own health otherwise.
    const summary = this.transportsSummary?.();
    if (summary) {
      lines.push(`📡 ${summary}`);
    } else {
      const health = this.transportHealth?.();
      if (health) {
        const detail = health.lastError
          ? ` (${health.lastError.kind} · ${health.lastError.message.slice(0, 80)}, ${this._formatSessionAge(new Date(health.lastError.at).toISOString())})`
          : '';
        lines.push(`📡 ${this.platformName} ${health.ok ? 'ok' : 'degraded'}${detail}`);
      }
    }

    const jobs = this.jobsSummary?.() ?? null;
    const a2a = this.networkSummary?.() ?? null;
    if (jobs) {
      lines.push(`⏰ ${jobs}${a2a ? ` · a2a ${a2a}` : ''}`);
    } else if (a2a) {
      lines.push(`🌐 ${a2a}`);
    }

    if (this.lastError) {
      const ago = this._formatSessionAge(new Date(this.lastError.at).toISOString());
      lines.push(`⚠️ last error: ${this.lastError.message.slice(0, 120)} (${ago})`);
    }
    await this.sendMessage(channelId, lines.join('\n'));
    return true;
  }

  /** Compact duration: 10s, 5m, 3h 42m — for busy/uptime/cancel ages. */
  private _fmtDuration(ms: number): string {
    const secs = Math.floor(ms / 1000);
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  }

  /**
   * Session modes surfaced as a synthetic config option so /settings is the
   * single settings surface — agents that expose `mode` via
   * session/set_mode (not configOptions) still get a numbered picker.
   * Returns null when modes exist but a real `mode` configOption already
   * covers them (the real option wins).
   */
  private _modeAsConfigOption(): SessionConfigOption | null {
    const modes = this.acp.modes;
    if (!modes?.availableModes || modes.availableModes.length === 0) return null;
    if (this.acp.configOptions?.some((o) => o.id === 'mode')) return null;
    return {
      id: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: modes.currentModeId,
      options: modes.availableModes.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    } as SessionConfigOption;
  }

  /**
   * Handle the /settings command: generic session config options per ACP
   * `session/set_config_option`. `/settings mode` falls back to session
   * modes (set_mode) when the agent doesn't expose mode as a config
   * option — /model is just /settings model.
   *   /settings                — list all options with current values
   *   /settings <id>           — list the option's selectable values
   *   /settings <id> <value>   — set the option value (number picks from list)
   */
  private async _handleConfigCommand(channelId: string | number, args: string[]): Promise<boolean> {
    const realOptions = this.acp.configOptions ?? [];
    const syntheticMode = this._modeAsConfigOption();
    const options = [...realOptions, ...(syntheticMode ? [syntheticMode] : [])];
    if (options.length === 0) {
      await this.sendMessage(channelId, '⚙️ No config options reported by the agent');
      return true;
    }

    const [configId, ...rest] = args;
    const value = rest.join(' ').trim();

    if (!configId) {
      const menu = this._renderConfigMenu(options);
      await this._sendButtons(channelId, menu.text, menu.keyboard);
      return true;
    }

    const option = options.find((o) => o.id === configId);
    if (!option) {
      await this.sendMessage(channelId, errorLine(`Unknown option "${configId}"`, 'try /settings'));
      return true;
    }

    const icon = optionIcon(option.id, (option as { category?: string }).category);

    if (!value) {
      await this._sendConfigPicker(channelId, option, icon);
      return true;
    }

    if (option.type === 'boolean') {
      if (value !== 'true' && value !== 'false') {
        await this.sendMessage(
          channelId,
          errorLine(`Option "${configId}" is boolean`, `${this._configCmd(configId)} true|false`)
        );
        return true;
      }
      await this._setConfigValue(channelId, option, value, syntheticMode, icon, value);
      return true;
    }

    const rows = this._configRows(option);
    let chosen: PickerRow | undefined;

    if (/^\d+$/.test(value)) {
      // Numbers always pick from the last shown list for this option.
      const cached = this.lastConfigList.get(configId);
      const fresh =
        cached && Date.now() - cached.at < BaseBot.CONFIG_LIST_TTL_MS ? cached.rows : null;
      if (!fresh) {
        await this.sendMessage(
          channelId,
          errorLine('No list in context', `run ${this._configCmd(configId)} first`)
        );
        return true;
      }
      const hit = fresh[Number.parseInt(value, 10) - 1];
      if (!hit) {
        await this.sendMessage(
          channelId,
          errorLine(`No option #${value}`, `${fresh.length} in the last list`)
        );
        return true;
      }
      chosen = hit;
    } else {
      const exact = rows.find((r) => r.value === value);
      if (exact) {
        chosen = exact;
      } else {
        const matches = filterRows(rows, value);
        if (matches.length === 0) {
          await this.sendMessage(
            channelId,
            errorLine(`No match "${value}"`, `${rows.length} options, try another filter`)
          );
          return true;
        }
        if (matches.length === 1) {
          // A single match applies directly, no listing (operator decision).
          chosen = matches[0];
        } else {
          await this._sendConfigPicker(channelId, option, icon, matches, value);
          return true;
        }
      }
    }

    await this._setConfigValue(channelId, option, chosen.value, syntheticMode, icon, chosen.name);
    return true;
  }

  /** Cached picker lists per option id — `/settings <id> <n>` resolves against them. */
  private lastConfigList = new Map<string, { rows: PickerRow[]; at: number }>();
  private static readonly CONFIG_LIST_TTL_MS = 10 * 60 * 1000;

  private _cacheConfigList(id: string, rows: PickerRow[]): void {
    this.lastConfigList.set(id, { rows, at: Date.now() });
  }

  /** `/settings <id>` in footer-ready form, backticked when it has underscores. */
  private _configCmd(id: string): string {
    return `/settings ${id.includes('_') ? `\`${id}\`` : id}`;
  }

  /**
   * Config menu render. Interactive drill-down (one button per option,
   * labels carry the current value) when the platform supports buttons
   * and the menu fits the ≤ 6 rule; otherwise the text fallback.
   */
  private _renderConfigMenu(options: SessionConfigOption[]): { text: string; keyboard?: Keyboard } {
    if (this._supportsButtons() && options.length <= 6) {
      const keyboard: Keyboard = options.map((o) => [
        {
          text: `${optionIcon(o.id, (o as { category?: string }).category)} ${o.name} · ${this._configDisplayValue(o)}`,
          callback_data: `ui:cm:${o.id}`,
        },
      ]);
      return { text: '⚙️ Config · tap to edit', keyboard };
    }
    const lines = options.map((o) => {
      const icon = optionIcon(o.id, (o as { category?: string }).category);
      return `${icon} \`${o.id}\` · ${this._configDisplayValue(o)}`;
    });
    return {
      text: [
        '⚙️ Config',
        '',
        ...lines,
        '',
        footerLine('values', '/settings model'),
        footerLine('set', '/settings model 2'),
      ].join('\n'),
    };
  }

  /**
   * Send a config picker, interactive when the shown rows fit the ≤ 6
   * rule (one button per row, ✓ trailing on the current value, ◀ Back
   * to the menu). Anything larger renders the numbered text list.
   */
  private async _sendConfigPicker(
    channelId: number | string,
    option: SessionConfigOption,
    icon: string,
    rows?: PickerRow[],
    filter?: string
  ): Promise<void> {
    const all = rows ?? this._configRows(option);
    // Numbers always resolve against the exact rows shown — cache them
    // whichever representation renders.
    this._cacheConfigList(option.id, all);
    if (this._supportsButtons() && option.type !== 'boolean' && all.length <= 6) {
      await this._sendButtons(channelId, ...this._pickerButtonArgs(option, icon, all));
      return;
    }
    const back: Keyboard = [[{ text: '◀ Back', callback_data: 'ui:cb' }]];
    await this.sendMessage(channelId, this._renderConfigPicker(option, icon, rows, filter), back);
  }

  /** Interactive picker as a [text, keyboard] pair — shared by send and edit paths. */
  private _pickerButtonArgs(
    option: SessionConfigOption,
    icon: string,
    rows: PickerRow[]
  ): [string, Keyboard] {
    const keyboard: Keyboard = rows.map((r, i) => [
      {
        text: `${r.name}${r.value === String(option.currentValue ?? '') ? ' ✓' : ''}`,
        callback_data: `ui:cs:${option.id}:${i + 1}`,
      },
    ]);
    keyboard.push([{ text: '◀ Back', callback_data: 'ui:cb' }]);
    return [`${icon} ${option.name} · tap to select`, keyboard];
  }

  // -------------------------------------------------------- ui callbacks

  /**
   * Interactive-layer callback router. `ui:` namespaced actions:
   *   ui:cb           config back to menu
   *   ui:cm:<id>      config drill into option
   *   ui:cs:<id>:<n>  config set by index into the cached list
   *   ui:jb           jobs back to list
   *   ui:jo:<id>      job open detail
   *   ui:jr:<id>      job run now
   *   ui:jt:<id>      job toggle pause/resume
   *   ui:jd:<id>      job delete (first tap — confirm)
   *   ui:jc:<id>      job delete confirm
   * Returns false for anything outside the namespace. Caller (platform
   * bot) handles operator authorization before delegating.
   */
  protected async _handleUiCallback(cb: InboundCallback): Promise<boolean> {
    const data = cb.data ?? '';
    if (!data.startsWith('ui:')) return false;
    const chatId = cb.chatId;
    const messageId = cb.messageId;
    if (chatId === undefined || messageId === undefined) return true;
    const [, ns, a1, a2] = data.split(':');

    if (ns === 'cb' || ns === 'cm' || ns === 'cs') {
      await this._configUiCallback(ns, a1, a2, chatId, messageId, cb.id);
      return true;
    }
    if (ns.startsWith('j')) {
      await this._jobsUiCallback(ns, a1, chatId, messageId, cb.id);
      return true;
    }
    return true;
  }

  private async _configUiCallback(
    ns: string,
    a1: string,
    a2: string,
    chatId: number | string,
    messageId: number | string,
    callbackId: string
  ): Promise<void> {
    const realOptions = this.acp.configOptions ?? [];
    const syntheticMode = this._modeAsConfigOption();
    const options = [...realOptions, ...(syntheticMode ? [syntheticMode] : [])];

    if (ns === 'cb') {
      const menu = this._renderConfigMenu(options);
      await this._editButtons(chatId, messageId, menu.text, menu.keyboard);
      return;
    }

    const option = options.find((o) => o.id === a1);
    if (!option) {
      await this._answerCallback(callbackId, '⌛ Stale menu · run /settings again');
      return;
    }
    const icon = optionIcon(option.id, (option as { category?: string }).category);

    if (ns === 'cm') {
      const rows = this._configRows(option);
      if (this._supportsButtons() && option.type !== 'boolean' && rows.length <= 6) {
        this._cacheConfigList(option.id, rows);
        const [text, keyboard] = this._pickerButtonArgs(option, icon, rows);
        await this._editButtons(chatId, messageId, text, keyboard);
      } else {
        // > 6 values: the picker is a numbered text list — send it as a
        // new message so the compact menu stays put.
        await this.sendMessage(chatId, this._renderConfigPicker(option, icon), [
          [{ text: '◀ Back', callback_data: 'ui:cb' }],
        ]);
      }
      return;
    }

    // ui:cs — set by index into the cached list for this option
    const idx = Number.parseInt(a2, 10);
    const cached = this.lastConfigList.get(option.id);
    const fresh =
      cached && Date.now() - cached.at < BaseBot.CONFIG_LIST_TTL_MS ? cached.rows : null;
    const hit = fresh?.[idx - 1];
    if (!hit) {
      await this._answerCallback(
        callbackId,
        `⌛ List expired · run ${this._configCmd(option.id)} again`
      );
      return;
    }
    try {
      if (option === syntheticMode) {
        await this.acp.setSessionMode(hit.value);
      } else {
        await this.acp.setConfigOption(option.id, hit.value);
      }
      await this._editButtons(chatId, messageId, `${icon} ${option.id} → ${hit.name}`);
      log.info(`⚙️ config ${option.id} set to: ${hit.value}`);
    } catch (err) {
      await this._editButtons(
        chatId,
        messageId,
        errorLine(`Failed to set ${option.id}`, (err as Error).message.slice(0, 80))
      );
    }
  }

  private async _jobsUiCallback(
    ns: string,
    jobId: string,
    chatId: number | string,
    messageId: number | string,
    callbackId: string
  ): Promise<void> {
    const jobs = this.jobs;
    if (!jobs) {
      await this._answerCallback(callbackId, 'Jobs unavailable');
      return;
    }
    if (ns === 'jb') {
      const r = jobs.renderList({ timeRender: platformTimeRenderer(this.platformName) });
      await this._editButtons(chatId, messageId, r.text, r.keyboard);
      return;
    }
    const job = jobs.get(jobId);
    if (!job) {
      await this._answerCallback(callbackId, '⌛ Job no longer exists');
      return;
    }
    if (ns === 'jo') {
      const r = jobs.renderDetail(job, false, {
        timeRender: platformTimeRenderer(this.platformName),
      });
      await this._editButtons(chatId, messageId, r.text, r.keyboard);
      return;
    }
    if (ns === 'jr') {
      jobs.run(job.id);
      await this._answerCallback(callbackId, `⚡ ${job.name ?? job.id} · running`);
      const r = jobs.renderDetail(job, false, {
        timeRender: platformTimeRenderer(this.platformName),
      });
      await this._editButtons(chatId, messageId, r.text, r.keyboard);
      return;
    }
    if (ns === 'jt') {
      jobs.toggle(job.id);
      const r = jobs.renderDetail(job, false, {
        timeRender: platformTimeRenderer(this.platformName),
      });
      await this._editButtons(chatId, messageId, r.text, r.keyboard);
      return;
    }
    if (ns === 'jd') {
      const r = jobs.renderDetail(job, true, {
        timeRender: platformTimeRenderer(this.platformName),
      });
      await this._editButtons(chatId, messageId, r.text, r.keyboard);
      return;
    }
    if (ns === 'jc') {
      const label = job.name ?? job.id;
      jobs.remove(job.id);
      await this._editButtons(chatId, messageId, `🗑 ${label} · deleted`);
    }
  }

  private _renderConfigPicker(
    option: SessionConfigOption,
    icon: string,
    rows?: PickerRow[],
    filter?: string
  ): string {
    if (option.type === 'boolean') {
      return [
        `${icon} ${option.name} · \`${option.currentValue}\``,
        '',
        footerLine('set', `${this._configCmd(option.id)} true|false`),
      ].join('\n');
    }
    const all = rows ?? this._configRows(option);
    if (!rows) this._cacheConfigList(option.id, all);
    const footer: string[] = [];
    if (all.length > 6) footer.push(footerLine('filter', `${this._configCmd(option.id)} gpt`));
    footer.push(footerLine('set', `${this._configCmd(option.id)} 2`));
    return renderPickerList({
      icon,
      title: option.name,
      filter,
      rows: all,
      currentValue: String(option.currentValue ?? ''),
      footer,
    });
  }

  private async _setConfigValue(
    channelId: string | number,
    option: SessionConfigOption,
    value: string,
    syntheticMode: SessionConfigOption | null,
    icon: string,
    display: string
  ): Promise<void> {
    try {
      // Synthetic `mode` option routes to session/set_mode; real config
      // options go through session/set_config_option.
      if (option === syntheticMode) {
        await this.acp.setSessionMode(value);
      } else {
        await this.acp.setConfigOption(option.id, value);
      }
      await this.sendMessage(channelId, `${icon} ${option.id} → ${display}`);
      log.info(`⚙️ config ${option.id} set to: ${value}`);
    } catch (err) {
      await this.sendMessage(
        channelId,
        errorLine(`Failed to set ${option.id}`, (err as Error).message.slice(0, 80))
      );
    }
  }

  private _configSelectOptions(option: SessionConfigOption): SessionConfigSelectOption[] {
    if (option.type === 'boolean') return [];
    const raw = option.options || [];
    // Options may be a flat list or grouped ({group, name, options[]})
    if (raw.length > 0 && 'options' in raw[0]) {
      return (raw as SessionConfigSelectGroup[]).flatMap((g) => g.options);
    }
    return raw as SessionConfigSelectOption[];
  }

  private _configRows(option: SessionConfigOption): PickerRow[] {
    return this._configSelectOptions(option).map((o) => ({ value: o.value, name: o.name }));
  }

  /** Display name of the option's current value (`SWE-2.1`, not the raw id). */
  private _configDisplayValue(option: SessionConfigOption): string {
    if (option.type === 'boolean') return String(option.currentValue);
    const match = this._configSelectOptions(option).find((o) => o.value === option.currentValue);
    return match ? match.name : String(option.currentValue);
  }

  /**
   * Static bridge-command lines shared by the /help output of every
   * platform. Agent-advertised commands are appended separately.
   */
  protected _bridgeCommandHelpLines(): string[] {
    return [
      '⏹ /stop · cancel current task',
      '💬 /sessions · list, new, switch, delete',
      '⚙️ /settings · model, mode, thinking',
      '📥 /queue · pending prompts',
      '⏰ /jobs · scheduled prompts',
      '🕐 /time · clocks',
      '📊 /status · agent state',
      ...(this.networkSummary ? ['🌐 /a2a · peer network'] : []),
    ];
  }

  /**
   * Shared /stop implementation. Cancellation is a state machine, not a
   * fire-and-forget notification:
   *   1. resolve pending permissions — they block the agent on OUR rpc
   *   2. send session/cancel and tell the user it's requested, not done
   *   3. the turn settling (any stopReason) confirms with "⏹ Stopped."
   *   4. cancelTimeoutMs without a settlement escalates to an agent
   *      restart — the bridge owns the child process and a turn that
   *      ignores cancellation would otherwise hang the queue forever.
   */
  protected async _handleStopCommand(channelId: string | number): Promise<boolean> {
    if (!this.busy) {
      // A queue can exist without a local turn (e.g. waiting for another
      // bot's shared ACP turn) — /stop must still clear it and resolve
      // the queued callbacks.
      if (this.queue.length > 0) {
        const count = this._clearQueued('cancelled');
        await this.sendMessage(channelId, `⏹ Cleared ${count} queued prompt(s)`);
      } else {
        await this.sendMessage(channelId, '⏹ Nothing to stop');
      }
      return true;
    }
    if (this.cancelState) {
      await this.sendMessage(channelId, '⏳ Already stopping…');
      return true;
    }
    try {
      this._cancelPendingPermission();
      await this.acp.cancel();
    } catch (err) {
      await this.sendMessage(channelId, `Stop failed: ${(err as Error).message}`);
      return true;
    }
    this._clearQueued('cancelled');
    this.cancelState = {
      requestedAt: Date.now(),
      timer: this._armCancelEscalation(channelId),
    };
    // Transient states ride the native draft/thinking surface when the
    // platform has one (operator decision) — the resolution (⏹ Stopped.)
    // is always a real message. Platforms without drafts get the message.
    if (this._supportsDrafts()) {
      try {
        await this._sendDraftToPlatform(this.draftSeq, '⏳ Stop requested…', { canStop: false });
      } catch {
        await this.sendMessage(channelId, '⏳ Stop requested…');
      }
    } else {
      await this.sendMessage(channelId, '⏳ Stop requested…');
    }
    this._emit('prompt.cancel_requested', {}, channelId);
    log
      .child({ platform: this.platformName, chat: this._maskId(channelId) })
      .info('cancel requested');
    return true;
  }

  private _armCancelEscalation(channelId: string | number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      void this._escalateCancel(channelId).catch((err) => {
        log.error('cancel escalation failed:', (err as Error).message);
      });
    }, this.cancelTimeoutMs);
    timer.unref?.();
    return timer;
  }

  /**
   * The agent ignored session/cancel — restart the process. Killing the
   * process group closes stdout, the SDK rejects the pending prompt and
   * the turn unwinds through the error path, which the cancel state then
   * reports as the requested stop rather than a failure.
   */
  protected async _escalateCancel(channelId: string | number): Promise<void> {
    if (!this.cancelState || !this.busy) return;
    log.warn('⚠️ agent ignored cancellation — restarting the process');
    await this.sendMessage(channelId, '⚠️ Agent not stopping · restarting…').catch(() => {});
    try {
      await this.acp.restart();
    } catch (err) {
      log.error('cancel escalation restart failed:', (err as Error).message);
      await this.sendMessage(channelId, `⚠️ Agent restart failed: ${(err as Error).message}`).catch(
        () => {}
      );
    }
  }

  /**
   * Cancel any pending permission request: resolves the agent's
   * session/request_permission RPC as cancelled. Without this, a turn
   * waiting on a button nobody clicks never ends — and since the agent
   * is blocked on OUR response, session/cancel alone can't unblock it.
   * Returns true when there was a pending request.
   */
  protected _cancelPendingPermission(): boolean {
    if (!this.permissionPending) return false;
    if (this.permissionPending.timer) clearTimeout(this.permissionPending.timer);
    this.permissionPending.resolve({ outcome: { outcome: 'cancelled' } });
    this.permissionPending = null;
    return true;
  }

  /**
   * Arm the permission auto-cancel timer for the pending request. On
   * expiry the request resolves as cancelled — unblocking the agent even
   * when nobody is watching the chat — and the chat is notified. The
   * identity check keeps stale timers from cancelling newer requests.
   */
  protected _armPermissionTimeout(chatId: string | number): void {
    if (!this.permissionTimeoutMs || !this.permissionPending) return;
    const pending = this.permissionPending;
    pending.timer = setTimeout(() => {
      if (this.permissionPending !== pending) return;
      this.permissionPending = null;
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      log.info('⌛ permission timed out — auto-cancelled');
      void this._sendPlain('⌛ Permission request timed out — cancelled.', chatId).catch(() => {});
    }, this.permissionTimeoutMs);
    pending.timer.unref?.();
  }

  setMediaHandler(handler: MediaHandler): void {
    this.mediaHandler = handler;
  }

  setWebhooks(emitter: WebhookEmitter | null): void {
    this.webhooks = emitter;
  }

  /** Emit a webhook event with the bot's routing context attached. */
  protected _emit(
    event: string,
    data: Record<string, unknown> = {},
    chatId?: string | number,
    source?: string
  ): void {
    this.webhooks?.emit(event, data, {
      platform: this.platformName,
      chatId: chatId ?? this.currentChannelId ?? undefined,
      sessionId: this.acp.sessionId ?? undefined,
      source,
    });
  }

  setCommandHandler(
    fn: ((text: string, chatId: number | string) => Promise<boolean>) | null
  ): void {
    this.onCommand = fn;
  }

  hasActivePrompt(): boolean {
    return this.busy;
  }

  protected _sanitize(text: string, maxLen = 80): string {
    return (
      text
        // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control char stripping for safe logging
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\n/g, ' ')
        .trim()
        .slice(0, maxLen)
    );
  }

  async enqueuePrompt(
    text: string,
    chatId?: number | string,
    blocks?: ContentBlock[],
    onComplete?: (response: string, error?: string) => void,
    source?: PromptSource,
    onChunk?: (chunk: string) => void
  ): Promise<void> {
    // Allowlist defense in depth: routing should never deliver cross-platform,
    // but even if a caller does, a foreign chatId must never reach the queue.
    // A missing chatId is valid — injected/headless prompts still run and
    // resolve via onComplete/onChunk without a chat delivery surface.
    if (chatId !== undefined && !this.ownsChat(chatId)) {
      log.warn(
        `dropping ${source ?? 'direct'} prompt for foreign chat ${this._maskId(chatId)} — not in allowlist`
      );
      onComplete?.('', 'chat not in allowlist');
      return;
    }
    // Commands are processed for user messages and first-class operator
    // entry points (jobs, http when opted in) — agent-job prompts, a2a
    // prompts and non-opted http prompts are remote content: agent input,
    // not bridge administration. Without a chat there is nowhere to send
    // command output, so slash-prefixed text is agent input too.
    const isRemoteContent =
      source === 'a2a' ||
      (source === 'http' && !this.httpCommandsAllowed) ||
      source === 'agent-job';
    if (!isRemoteContent && chatId !== undefined) {
      // Command outputs may render ephemeral in groups — the dispatch window
      // marks which chat is mid-command so platforms can target the invoker.
      this._commandChatId = chatId;
      try {
        if (await this._handleBuiltinCommand(text, chatId)) return;
      } finally {
        this._commandChatId = null;
      }
    }
    if (!isRemoteContent && chatId !== undefined && text.startsWith('/') && this.onCommand) {
      const handled = await this.onCommand(text, chatId);
      if (handled) return;
    }
    if (this.echoInjectedPrompts && source && chatId !== undefined) {
      const icon =
        source === 'job' || source === 'agent-job' ? '⏰' : source === 'http' ? '🌐' : '🔁';
      const label = `[${source}]`;
      const preview = text.slice(0, 200).replace(/\n/g, ' ');
      const suffix = text.length > 200 ? '…' : '';
      // Echo is best-effort UX — a transport failure here must never
      // block the actual enqueue (a broken echo killed job delivery in
      // production when the transport rejected the chat).
      await this._sendPlain(`${icon} ${label} ${preview}${suffix}`, chatId).catch((err) => {
        log.warn(`echo for ${source} prompt failed: ${(err as Error).message}`);
      });
    }
    if (this.queue.length >= MAX_QUEUE) {
      log.warn(`prompt queue full (${MAX_QUEUE}), dropping ${source ?? 'user'} prompt`);
      onComplete?.('', 'queue full');
      if (chatId !== undefined) {
        void this.sendMessage(chatId, '⚠️ Queue is full — try again later.').catch(() => {});
      }
      return;
    }
    this.queue.push({ channelId: chatId, text, blocks, onComplete, onChunk, source });
    this._emit('prompt.received', { text }, chatId, source);
    this._processQueue();
  }

  /**
   * Enqueue a user-sent message. If the bot is busy, reacts to the user's
   * message with a queued indicator (👀 on Telegram, ⏳ on Discord) to signal
   * it's queued; the reaction is cleared when the item starts processing.
   */
  protected _enqueueUserMessage(
    channelId: string | number,
    messageId: string | number,
    text: string,
    blocks?: ContentBlock[],
    sender?: SenderInfo
  ): void {
    if (sender) {
      this.lastUserChannelId = channelId;
      this.aliases?.register(this.platformName, channelId, sender);
    }
    const item: QueueItem = { channelId, text, blocks, messageId, sender };
    if (this.queue.length >= MAX_QUEUE) {
      log.warn(`prompt queue full (${MAX_QUEUE}), dropping user message`);
      void this.sendMessage(channelId, '⚠️ Queue is full — try again later.').catch(() => {});
      return;
    }
    if (this.busy) {
      item.queuedReaction = true;
      this._addQueuedReaction(channelId, messageId).catch(() => {
        item.queuedReaction = false;
      });
    }
    this.queue.push(item);
    this._emit('prompt.received', { text, sender }, channelId);
    this._processQueue();
  }

  /**
   * Agent slash commands (`/compact`, `/rename <title>`) are advertised via
   * `available_commands_update` and invoked by sending `/name args` as the
   * prompt text — the agent parses it itself. Any decoration (identity
   * prefix, reply context) breaks that parse, so advertised commands are
   * forwarded verbatim.
   */
  private _agentCommand(text: string): string | null {
    return resolveAgentCommand(text, this.acp.availableCommands);
  }

  protected async _processQueue(): Promise<void> {
    if (this._queueActive || this.queue.length === 0) return;
    this._queueActive = true;
    let releaseTurn: (() => void) | undefined;
    try {
      const acquireTurn = (this.acp as unknown as { acquireTurn?: () => Promise<() => void> })
        .acquireTurn;
      if (typeof acquireTurn === 'function') {
        releaseTurn = await acquireTurn.call(this.acp);
      }
      // `/queue clear` / `/stop` may have emptied the queue while waiting
      // for the bridge-wide ACP turn lock.
      if (this.queue.length === 0) return;
      // biome-ignore lint/style/noNonNullAssertion: queue is non-empty (checked above)
      const item = this.queue.shift()!;
      await this._runTurn(item);
    } finally {
      try {
        releaseTurn?.();
      } catch {
        // release is idempotent/best-effort
      }
      this._queueActive = false;
      // Re-check in the same tick as clearing the flag — no await between
      // means an enqueue racing the release can't get lost.
      if (this.queue.length > 0 && !this.busy) void this._processQueue();
    }
  }

  private async _runTurn(item: QueueItem): Promise<void> {
    const { channelId, text, blocks, onComplete } = item;

    if (item.queuedReaction && item.messageId !== undefined && channelId !== undefined) {
      this._clearQueuedReaction(channelId, item.messageId).catch(() => {});
    }
    this.busy = true;
    this.busySince = Date.now();
    const tlog = log.child({
      platform: this.platformName,
      chat: channelId !== undefined ? this._maskId(channelId) : 'none',
      source: item.source,
    });
    tlog.info('turn started');
    this.streamBuffer = '';
    this.thoughtBuffer = '';
    this.currentMessageId = null;
    this.streamDirty = false;
    this.currentChannelId = channelId ?? null;
    this.toolCalls = new Map();
    // Native-draft turns: the ephemeral Telegram draft carries all feedback
    // (empty = native 'Thinking…'), so the first real message only exists
    // when the final response is persisted. Fire-and-forget — a failure
    // here just means the first flush degrades to classic streaming.
    this.draftActive = false;
    if (channelId !== undefined && this.streaming && this.nativeDrafts && this._supportsDrafts()) {
      this.draftActive = true;
      this.draftSeq += 1;
      const seq = this.draftSeq;
      this._sendDraftToPlatform(seq, '', { canStop: this.nativeStopButton })
        .then(() => {
          this.lastDraftFrameAt = Date.now();
        })
        .catch((err) => {
          if (this.draftSeq === seq) {
            this.draftActive = false;
            log.warn(
              `initial draft failed — classic streaming for this turn: ${err instanceof Error ? err.message : err}`
            );
          }
        });
      this._startDraftHeartbeat();
    }
    // Typing feedback runs from turn start to turn end, but yields to
    // streaming draft frames: both share one per-chat rate budget, and the
    // bubble is the better signal while content flows. See the loop itself.
    if (channelId !== undefined) this._startTypingLoop();
    this.planText = '';
    const startedAtMs = Date.now();
    if (this.onPrompt && channelId !== undefined) this.onPrompt(text, channelId);
    this._emit('prompt.started', { text }, channelId, item.source);

    // User messages carry sender identity: prepend `[Platform/Chat] Name:`
    // so the agent knows who is talking and which alias to reply to.
    // Injected sources (cron/http/a2a/reminders) have no sender — their
    // prompts already carry a `[source]` label. Advertised agent commands
    // are the exception: they must reach the agent undecorated.
    const agentCommand = this._agentCommand(text);
    const promptPayload = agentCommand
      ? agentCommand
      : item.sender
        ? blocks
          ? [
              { type: 'text' as const, text: identityPrefix(this.platformName, item.sender) },
              ...blocks,
            ]
          : `${identityPrefix(this.platformName, item.sender)}${text}`
        : blocks || text;

    let errorMsg: string | undefined;
    try {
      try {
        // session/prompt only resolves when the turn ENDS — awaiting it before
        // reading updates meant the entire update stream was consumed in one
        // burst after the fact and nothing ever streamed live. The drain loop
        // starts immediately and consumes updates while the prompt is in
        // flight; the prompt promise gates completion and error propagation.
        // biome-ignore lint/suspicious/noExplicitAny: SDK update types are complex and dynamic
        let message: any = null;
        // Cancelled once the turn settles — an orphaned drain parked on a
        // never-resolving update source would spin microtasks forever.
        let drainActive = true;
        const drain = (async () => {
          for (;;) {
            // biome-ignore lint/suspicious/noExplicitAny: SDK update types are complex and dynamic
            const m: any = await this.acp.nextUpdate();
            if (!drainActive) return null;
            if (!m) {
              await new Promise((r) => setImmediate(r));
              continue;
            }
            if (m.kind === 'stop') return m;
            if (m.update) this._handleUpdate(m.update, item.onChunk);
          }
        })();
        drain.catch(() => {}); // rejection surfaces through the race below
        const promptPromise = this.acp.prompt(promptPayload);
        promptPromise.catch(() => {}); // rejection surfaces through the race below
        try {
          message = await Promise.race([drain, promptPromise.then(() => drain)]);
          // A rejected prompt means the agent reported failure even if updates
          // streamed — surface it instead of swallowing the turn outcome.
          await promptPromise;
        } finally {
          drainActive = false;
        }

        await this._flushStream();
        await this._finalizeTurnMessage();
        await this._flushOverflow();

        const respLen = this.streamBuffer.length;
        const respPreview = this.streamBuffer.slice(0, this.previewLength).replace(/\n/g, ' ');
        log.info(`🤖 ${respPreview}${respLen > this.previewLength ? '…' : ''}`);

        if (!this.streamBuffer && this.currentChannelId) {
          const stopReason = message?.stopReason;
          if (stopReason && stopReason !== 'end_turn') {
            await this._sendPlain(`[${stopReason}]`);
          }
        }
        this.lastError = null;
        this._emit(
          'prompt.completed',
          {
            text,
            response: this.streamBuffer,
            stopReason: message?.stopReason,
            durationMs: Date.now() - startedAtMs,
          },
          channelId,
          item.source
        );
        tlog.info(
          `turn ended (${message?.stopReason ?? 'unknown'}, ${Date.now() - startedAtMs}ms)`
        );
      } catch (err) {
        errorMsg = (err as Error).message;
        tlog.warn(`turn failed: ${errorMsg}`);
        this._emit(
          'prompt.error',
          { text, error: errorMsg, durationMs: Date.now() - startedAtMs },
          channelId,
          item.source
        );
        // When a stop is in flight, the error is almost always the artifact
        // of our own escalation (session disposed, connection closed) — the
        // user asked for exactly this. Report the stop, not a failure.
        if (!this.cancelState) {
          this.lastError = { message: errorMsg, at: Date.now() };
          if (channelId !== undefined) {
            await this._sendPlain(`Error: ${errorMsg}`).catch(() => {});
          }
        }
      }

      try {
        onComplete?.(this.streamBuffer, errorMsg);
      } catch (err) {
        log.warn(`onComplete for prompt failed: ${(err as Error).message}`);
      }
    } finally {
      // A permission outliving its turn can never be legitimately answered
      // — the agent already moved on. Resolve it so neither the promise
      // nor the buttons linger.
      // A bare working-draft means the turn produced nothing — cancelled,
      // errored or empty before the first chunk. Leaving it behind would
      // falsely read as still-working forever, so it is removed; terminal
      // messages (Stopped/Error) are sent separately either way.
      this._cancelPendingPermission();
      this._stopTypingLoop();
      this._stopDraftHeartbeat();
      this.draftActive = false;
      this.busy = false;
      this.busySince = null;
      this.lastTurnEndAt = Date.now();
      this.currentMessageId = null;
      this.streamBuffer = '';
      this.thoughtBuffer = '';

      // The turn settled with a stop in flight — this is the earliest
      // moment "Stopped" is true, however it ended (cancelled, error,
      // escalation restart). Only now is the queue actually usable again.
      if (this.cancelState) {
        clearTimeout(this.cancelState.timer);
        this.cancelState = null;
        this._emit('prompt.cancelled', {}, channelId, item.source);
        if (channelId !== undefined) {
          await this.sendMessage(channelId, '⏹ Stopped.').catch(() => {});
        }
      }
    }
  }

  /**
   * Typing indicator loop. Telegram's sendChatAction expires after ~5s and
   * Discord's sendTyping after ~10s — re-send every 4s while busy.
   */
  protected _startTypingLoop(): void {
    this._stopTypingLoop();
    this._sendTypingIndicator();
    this.typingTimer = setInterval(() => {
      // A cancel is in flight — stop refreshing the indicator and let the
      // last one expire (~5s). The user already knows it's stopping.
      if (this.cancelState) return;
      // Drafts and sendChatAction share one rate budget per chat (official
      // docs: 20/5s and 40/30s), so typing never competes with streaming
      // frames — while draft frames flow the bubble carries the feedback
      // anyway. Typing covers exactly the complementary gap: silent tool
      // stretches and the pre-draft window.
      if (this.draftActive && Date.now() - this.lastDraftFrameAt < 3000) return;
      this._sendTypingIndicator();
    }, 3000);
    this.typingTimer.unref?.();
  }

  protected _stopTypingLoop(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }

  /**
   * Typing feedback for the gap between message receipt and queue processing
   * (media download, voice transcription) where the busy-loop is not running
   * yet. Sends immediately, repeats every 4s; the returned disposer stops it —
   * callers must invoke it once the item is enqueued (the main loop takes over)
   * or processing fails.
   */
  protected _startTransientTyping(channelId: string | number): () => void {
    this._sendTypingTo(channelId);
    const timer = setInterval(() => this._sendTypingTo(channelId), 4000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** Typing action for the currently processing channel. */
  protected _sendTypingIndicator(): void {
    const channelId = this._currentChannel();
    if (channelId != null) this._sendTypingTo(channelId);
  }

  /** Platform-specific typing action for an explicit channel. No-op default. */
  protected _sendTypingTo(_channelId: string | number): void {}

  /** Delete a bot message in the current channel. No-op default. */
  protected async _deleteMessage(_messageId: string | number): Promise<void> {}

  /**
   * Hook for platforms that mirror the agent's command list in their own UI
   * (Telegram's setMyCommands). No-op default.
   */
  protected _onAgentCommands(_commands: AvailableCommand[]): void {}

  // biome-ignore lint/suspicious/noExplicitAny: SDK update types are complex and dynamic
  protected _handleUpdate(update: any, onChunk?: (chunk: string) => void): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content?.type === 'text') {
          this.streamBuffer += update.content.text;
          if (onChunk) {
            try {
              onChunk(update.content.text);
            } catch (err) {
              log.warn(`onChunk callback failed: ${(err as Error).message}`);
            }
          }
          this.streamDirty = true;
          if (this.streaming) this._scheduleStreamFlush();
        }
        break;
      case 'agent_message':
        if (Array.isArray(update.content)) {
          this.streamBuffer = update.content
            .map(
              // biome-ignore lint/suspicious/noExplicitAny: SDK content type
              (c: any) => c.text || ''
            )
            .join('');
        } else if (update.content?.text) {
          this.streamBuffer = update.content.text;
        }
        this.streamDirty = true;
        if (this.streaming) this._scheduleStreamFlush();
        break;
      case 'agent_thought_chunk':
        if (this.showThoughts && update.content?.type === 'text') {
          this.thoughtBuffer += update.content.text;
          this.streamDirty = true;
          if (this.streaming) this._scheduleStreamFlush();
        }
        break;
      case 'agent_thought':
        if (this.showThoughts) {
          const thoughtText = Array.isArray(update.content)
            ? update.content
                .map(
                  // biome-ignore lint/suspicious/noExplicitAny: SDK content type
                  (c: any) => c.text || ''
                )
                .join('')
            : update.content?.text || '';
          if (thoughtText) {
            this.thoughtBuffer += thoughtText;
            this.streamDirty = true;
            if (this.streaming) this._scheduleStreamFlush();
          }
        }
        break;
      case 'tool_call':
        if (this.showTools) {
          const tcId = update.toolCallId || update.id || '';
          const title = update.title || update.name || '';
          const status = update.status || 'pending';
          const kind = update.kind || '';
          if (tcId) this.toolCalls.set(tcId, { title, status, kind });
          this.streamDirty = true;
          if (this.streaming) this._scheduleStreamFlush();
        }
        break;
      case 'tool_call_update':
        if (this.showTools) {
          const tcId = update.toolCallId || update.id || '';
          const existing = this.toolCalls.get(tcId) || {};
          const title = update.title || existing.title || '';
          const status = update.status || existing.status || 'in_progress';
          const kind = update.kind || existing.kind || '';
          if (tcId) this.toolCalls.set(tcId, { title, status, kind });
          this.streamDirty = true;
          if (this.streaming) this._scheduleStreamFlush();
        }
        break;
      case 'plan':
        if (this.showPlan) {
          const entries = update.entries || [];
          const lines = entries.map(
            // biome-ignore lint/suspicious/noExplicitAny: SDK plan entry type
            (e: any) => {
              const status = e.status || 'pending';
              const icon = status === 'completed' ? '✅' : status === 'in_progress' ? '▶' : '○';
              const content = e.content || '';
              return `${icon} ${content}`;
            }
          );
          if (lines.length > 0) {
            this.planText = `📋 Plan\n${lines.join('\n')}`;
            this.streamDirty = true;
            if (this.streaming) this._scheduleStreamFlush();
          }
        }
        break;
      case 'current_mode_update':
        if (update.modeId && this.acp.modes) {
          this.acp.modes.currentModeId = update.modeId;
        }
        break;
      case 'available_commands_update':
        if (update.availableCommands) {
          this.acp.availableCommands = update.availableCommands;
          this._onAgentCommands(update.availableCommands);
        }
        break;
      case 'config_option_update':
        if (update.configOptions) {
          this.acp.configOptions = update.configOptions;
        }
        break;
      case 'session_info_update':
        // Session metadata update (title, etc.) — informational only
        break;
      default:
        break;
    }
  }

  /**
   * Rich-block draft composition: the thinking section uses Telegram's
   * native collapsible thinking block, tools and plan collapse into
   * details blocks, and the response body rides the markdown field —
   * parsed by the rich engine, so agent formatting survives streaming.
   * Returns null when there is nothing to show yet (the empty draft is
   * already rendering the native Thinking… placeholder).
   */
  protected _composeRichDraft(): { blocks?: unknown[]; markdown?: string } | null {
    const blocks: unknown[] = [];
    if (this.showThoughts && this.thoughtBuffer.trim()) {
      const tail = this.thoughtBuffer.slice(-600).trim();
      blocks.push({ type: 'thinking', text: tail });
    }
    if (this.showTools && this.toolCalls.size > 0) {
      const lines = [...this.toolCalls.values()].slice(-8).map((t) => {
        const statusIcon =
          t.status === 'completed'
            ? '✓'
            : t.status === 'failed'
              ? '✗'
              : t.status === 'in_progress'
                ? '▸'
                : '◦';
        const kindIcon = TOOL_KIND_ICONS[t.kind || ''] || '🔧';
        const label = (t.title || 'tool').replace(/\n/g, ' ').slice(0, 60);
        return `${statusIcon} ${kindIcon} ${label}`;
      });
      const running = [...this.toolCalls.values()].filter((t) => t.status === 'in_progress').length;
      const summary =
        running > 0 ? `⚙️ ${running} tool${running > 1 ? 's' : ''} running…` : `⚙️ Tools`;
      blocks.push({
        type: 'details',
        summary,
        blocks: [{ type: 'pre', text: lines.join('\n') }],
      });
    }
    if (this.showPlan && this.planText) {
      blocks.push({
        type: 'details',
        summary: '📋 Plan',
        blocks: [{ type: 'paragraph', text: this.planText.replace(/^📋 Plan\n/, '') }],
      });
    }
    // The API rejects rich drafts with an empty blocks array even when
    // markdown carries text (RICH_MESSAGE_EMPTY) — the key must be absent
    // entirely, not empty. Whitespace-only markdown reads as empty too,
    // so it only rides along when it has visible content.
    const markdown = this.streamBuffer.trim() ? this.streamBuffer : undefined;
    if (blocks.length === 0 && !markdown) return null;
    const rich: { blocks?: unknown[]; markdown?: string } = {};
    if (blocks.length > 0) rich.blocks = blocks;
    if (markdown) rich.markdown = markdown;
    return rich;
  }

  /** Whether the platform carries rich-block drafts. */
  protected _supportsRichDrafts(): boolean {
    return false;
  }

  /** Send/update the rich draft — platforms without support never get here. */
  protected async _sendRichDraftToPlatform(
    _draftId: number,
    _rich: { blocks?: unknown[]; markdown?: string },
    _opts?: { canStop?: boolean }
  ): Promise<void> {
    throw new Error('rich drafts unsupported');
  }

  /**
   * Compose the live turn display: ephemeral process sections (thinking,
   * tools, plan) followed by the response content accumulated so far.
   * Thinking collapses once real content flows — it already served its
   * purpose and would only push the answer down. This text is what the
   * native draft (or fallback stream message) shows; the final persisted
   * message is always `streamBuffer` alone.
   */
  protected _composeDisplay(): string {
    const parts: string[] = [];
    if (this.showThoughts && this.thoughtBuffer && !this.streamBuffer.trim()) {
      const tail = this.thoughtBuffer.slice(-600).trim();
      if (tail) parts.push(`🧠 ${tail}`);
    }
    if (this.showTools && this.toolCalls.size > 0) {
      const lines = [...this.toolCalls.values()].slice(-8).map((t) => {
        const statusIcon =
          t.status === 'completed'
            ? '✓'
            : t.status === 'failed'
              ? '✗'
              : t.status === 'in_progress'
                ? '▸'
                : '◦';
        const kindIcon = TOOL_KIND_ICONS[t.kind || ''] || '🔧';
        const label = (t.title || 'tool').replace(/\n/g, ' ').slice(0, 60);
        return `${statusIcon} ${kindIcon} ${label}`;
      });
      parts.push(lines.join('\n'));
    }
    if (this.showPlan && this.planText) parts.push(this.planText);
    if (this.streamBuffer) parts.push(this.streamBuffer);
    return parts.join('\n\n');
  }

  /** Whether the platform carries native streaming drafts (Telegram private). */
  protected _supportsDrafts(): boolean {
    return false;
  }

  /** Send/update the native draft. Platforms without drafts never get here
   * (gated by _supportsDrafts); implementation throws on failure. */
  protected async _sendDraftToPlatform(
    _draftId: number,
    _text: string,
    _opts?: { canStop?: boolean }
  ): Promise<void> {
    throw new Error('drafts unsupported');
  }

  protected _scheduleStreamFlush(): void {
    if (this.streamTimer) return;
    this.streamTimer = setTimeout(() => {
      this.streamTimer = null;
      this._flushStream();
    }, STREAM_BATCH_MS);
  }

  protected async _flushStream(): Promise<void> {
    if (this.streamTimer) {
      clearTimeout(this.streamTimer);
      this.streamTimer = null;
    }
    if (!this.streamDirty) return;
    this.streamDirty = false;
    if (!this._currentChannel()) return;

    // Native-draft path: the ephemeral draft carries everything — process
    // sections included — and the persisted message only exists at turn end.
    if (this.draftActive) {
      try {
        if (this._supportsRichDrafts()) {
          const rich = this._composeRichDraft();
          if (!rich) return; // empty draft already shows the native Thinking…
          await this._sendRichDraftToPlatform(this.draftSeq, rich, {
            canStop: this.nativeStopButton,
          });
        } else {
          const text = this._composeDisplay().slice(0, this.maxLen);
          if (!text) return; // empty draft already shows the native Thinking…
          await this._sendDraftToPlatform(this.draftSeq, text, {
            canStop: this.nativeStopButton,
          });
        }
        this.lastDraftFrameAt = Date.now();
        this.markupDropStreak = 0;
      } catch (err) {
        // Transient failures (network blip, 429) just drop this frame — the
        // next flush or heartbeat supersedes it, and retrying would deepen
        // the flood. Permanent rejections (the API saying the draft itself
        // is invalid here) degrade to classic streaming for the rest of the
        // turn: every future frame would fail the same way.
        const kind = (err as Error & { transportKind?: string }).transportKind;
        const message = err instanceof Error ? err.message : String(err);
        if (kind === 'network' || kind === 'rate_limited') {
          log.debug(`draft frame dropped (${kind}): ${err instanceof Error ? err.message : err}`);
          return;
        }
        // Partial widget markup mid-stream: while the agent is typing a
        // <details>/<tg-collage>/etc. the tail holds open tags with incomplete
        // content, and the API rejects exactly that with CONTENT_REQUIRED
        // (verified live 2026-12-14). It is transient by nature — the next
        // frame carries more text and passes. Dropping beats degrading, but
        // only up to a cap: if the markup never completes, a frozen bubble
        // is worse than classic streaming.
        if (kind === 'api' && message.includes('RICH_MESSAGE_CONTENT_REQUIRED')) {
          this.markupDropStreak++;
          if (this.markupDropStreak <= 8) {
            log.debug(`draft frame dropped (partial markup, streak ${this.markupDropStreak})`);
            return;
          }
        }
        this.markupDropStreak = 0;
        log.warn(
          `draft degraded to classic streaming: ${err instanceof Error ? err.message : err}`
        );
        this.draftActive = false;
        this._stopDraftHeartbeat();
      }
      return;
    }

    const text = this._composeDisplay().slice(0, this.maxLen);
    if (!text) return;

    try {
      if (!this.currentMessageId) {
        const sent = await this._sendNewMessage(text);
        this.currentMessageId = sent.messageId;
      } else {
        await this._editMessage(this.currentMessageId, text);
      }
    } catch {
      // edit/send failures are non-fatal; platform impls handle markdown fallback
    }
    // Telegram clears typing on every bot message/edit — re-arm it right
    // after the flush instead of waiting for the next loop tick, or the
    // indicator is dead most of the time during streaming. Throttled: a
    // streaming flush can fire every 800ms, doubling API pressure helps no one.
    this._rearmTyping();
  }

  /**
   * Finalize the persisted output once the turn ends. Draft turns persist
   * ONLY the clean response — thinking/tools/plan were ephemeral and die
   * with the draft. Classic streamed turns re-edit the mixed preview into
   * the clean final text, so process noise never lingers in chat history.
   */
  protected async _finalizeTurnMessage(): Promise<void> {
    const content = this.streamBuffer.slice(0, this.maxLen);
    if (this.draftActive) {
      if (content && this._currentChannel()) {
        try {
          await this._sendFinalMessage(content);
        } catch {
          // final send failure is non-fatal; the draft already showed it
        }
      }
      return;
    }
    if (!this.currentMessageId) {
      // Nothing streamed (non-streaming mode or a turn with no updates) —
      // send whatever content exists as a fresh message.
      if (content && this._currentChannel()) {
        try {
          await this._sendNewMessage(content);
        } catch {
          // non-fatal
        }
      }
      return;
    }
    if (!content) return;
    if (this._composeDisplay().slice(0, this.maxLen) !== content) {
      try {
        await this._editMessage(this.currentMessageId, content);
      } catch {
        // cosmetic cleanup — the mixed message is acceptable degradation
      }
    }
  }

  /** Heartbeat keeping the native draft alive through long silent tool
   * stretches — Telegram discards drafts ~30s after the last update. */
  private lastDraftFailureLogAt = 0;

  /** Heartbeat failures are expected occasionally (flaky network); log them
   * throttled so a dead draft is diagnosable without spamming the log. */
  protected _logDraftFailure(where: string, err: unknown): void {
    const now = Date.now();
    if (now - this.lastDraftFailureLogAt < 60000) return;
    this.lastDraftFailureLogAt = now;
    log.warn(`draft ${where} failed: ${err instanceof Error ? err.message : err}`);
  }

  protected _startDraftHeartbeat(): void {
    this._stopDraftHeartbeat();
    this.draftHeartbeatTimer = setInterval(() => {
      if (!this.draftActive || this.cancelState) return;
      if (this._supportsRichDrafts()) {
        const rich = this._composeRichDraft();
        // Nothing composed yet — refresh with the plain empty draft, which
        // keeps the native Thinking… alive; an empty-blocks rich message is
        // rejected by the API and was silently killing the draft mid-turn.
        const send = rich
          ? this._sendRichDraftToPlatform(this.draftSeq, rich, {
              canStop: this.nativeStopButton,
            })
          : this._sendDraftToPlatform(this.draftSeq, '', { canStop: this.nativeStopButton });
        // Heartbeat updates wipe typing too — re-arm once the refresh lands.
        send
          .then(() => {
            this.lastDraftFrameAt = Date.now();
            this._sendTypingIndicator();
          })
          .catch((err) => this._logDraftFailure('heartbeat', err));
      } else {
        const text = this._composeDisplay().slice(0, this.maxLen);
        this._sendDraftToPlatform(this.draftSeq, text, { canStop: this.nativeStopButton })
          .then(() => {
            this.lastDraftFrameAt = Date.now();
            this._sendTypingIndicator();
          })
          .catch((err) => this._logDraftFailure('heartbeat', err));
      }
    }, 15000);
    this.draftHeartbeatTimer.unref?.();
  }

  protected _stopDraftHeartbeat(): void {
    if (this.draftHeartbeatTimer) {
      clearInterval(this.draftHeartbeatTimer);
      this.draftHeartbeatTimer = null;
    }
  }

  /** Consecutive frames dropped for partial widget markup — resets on any
   * successful frame; past the cap the markup is probably never completing
   * and degrading is kinder than a frozen bubble. */
  private markupDropStreak = 0;

  /** Last time a streaming-draft frame was successfully sent — gates the
   * typing loop so typing never competes with frames for the shared budget. */
  protected lastDraftFrameAt = 0;

  private lastTypingRearmAt = 0;

  /** Re-send typing immediately if the last one is stale — used after
   * outbound message activity that clears the indicator. */
  protected _rearmTyping(): void {
    if (!this.typingTimer) return; // no active turn loop — nothing to re-arm
    if (this.cancelState) return;
    const now = Date.now();
    if (now - this.lastTypingRearmAt < 2000) return;
    this.lastTypingRearmAt = now;
    this._sendTypingIndicator();
  }

  /**
   * The persisted end-of-turn message. Platforms with rich-message support
   * override this to render through the rich engine (headings, tables,
   * proper markdown); the default is the classic streamed-message send.
   */
  protected async _sendFinalMessage(text: string): Promise<void> {
    await this._sendNewMessage(text);
  }

  protected async _flushOverflow(): Promise<void> {
    const text = this.streamBuffer;
    if (!this._currentChannel() || text.length <= this.maxLen) return;

    for (let i = this.maxLen; i < text.length; i += this.maxLen) {
      await this._sendOverflowChunk(text.slice(i, i + this.maxLen));
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: SDK permission types vary
  protected _formatPermission(params: any): string {
    const parts: string[] = [];
    const tc = params.toolCall || {};
    if (tc.title) parts.push(`Tool: ${tc.title}`);
    if (tc.name) parts.push(`Tool: ${tc.name}`);
    if (tc.status) parts.push(`Status: ${tc.status}`);
    if (tc.toolCallId && !tc.title && !tc.name) parts.push(`Call: ${tc.toolCallId}`);
    if (parts.length === 0) parts.push(JSON.stringify(params).slice(0, 500));
    return parts.join('\n');
  }
}
