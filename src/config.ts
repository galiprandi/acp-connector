import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type LogLevel, log } from './logger.js';

export interface CronJob {
  name: string;
  schedule: string;
  prompt: string;
  chatId?: number | string;
  enabled?: boolean;
  /**
   * Who owns this job: "agent" jobs were created via the `jobs` MCP tool
   * and can be updated/deleted by the agent; operator jobs (created via
   * `/jobs` chat commands) are read-only for the agent.
   */
  managed?: 'agent' | 'operator';
}

export interface Routine {
  name: string;
  prompt: string;
}

export interface HttpConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  auth?: {
    token?: string;
  };
  /**
   * Allow `/commands` (e.g. /a2a, /sessions, /jobs) to be run via POST /prompt.
   * Default false: prompt text sent over HTTP is agent input, never bridge
   * administration.
   */
  commands?: boolean;
  /**
   * Hostnames accepted as `callbackUrl` targets beyond public ones —
   * loopback/private hosts are rejected by default (SSRF guard).
   */
  callbackAllow?: string[];
  forwardHeaders?: boolean;
  maxBodySize?: number;
  rateLimit?: number;
}

export interface MediaConfig {
  uploadsDir?: string;
}

export interface ToolsConfig {
  /**
   * Extra directories the agent may send files from via the acp-tools
   * `send_file` tool. The agent cwd, media uploads dir and OS tmpdir are
   * always allowed — this extends the set. Paths are resolved against
   * the bridge cwd.
   */
  allowedPaths?: string[];
  /** Max file size in MB for `send_file` (default 45 — Telegram's ~50MB bot limit). */
  maxFileSizeMb?: number;
}

/**
 * One webhook target for event replay. `events` is an allowlist:
 * "*" for everything, "prefix.*" for a namespace, or exact event names.
 * `secret` enables the `x-acp-signature` HMAC-SHA256 header.
 */
export interface WebhookConfig {
  url: string;
  events: string[];
  secret?: string;
  headers?: Record<string, string>;
}

export interface TranscriptionConfig {
  /** Transcribe voice notes to text before sending to the agent (default true). */
  enabled?: boolean;
  /** Delete the audio file after transcription, success or failure (default true). */
  deleteAfterTranscribe?: boolean;
  /** Shared cache dir for the speech runtime + model (default: audio-transcription's XDG cache). */
  cacheDir?: string;
  /** ONNX threads for decoding (default: min(8, CPU count) inside the lib). */
  numThreads?: number;
  /** Max wait for the machine-wide decode lock (default 10min inside the lib). */
  lockTimeoutMs?: number;
  /**
   * How long the transcription worker stays alive without requests before
   * exiting and releasing the speech model (~2GB) back to the OS.
   * Default 10min — covers the voice-note bursts of an active conversation.
   * Lower values trade colder starts (~5s model load) for less idle memory.
   */
  idleTimeoutMs?: number;
}

export interface A2aSkill {
  id: string;
  name?: string;
  description: string;
  tags?: string[];
  examples?: string[];
}

export interface A2aCardConfig {
  name: string;
  description: string;
  version?: string;
  provider?: { organization?: string; url?: string };
  skills?: A2aSkill[];
  policies?: { requiresApproval?: string[] };
  securitySchemes?: Record<string, unknown>;
}

export interface A2aConfig {
  enabled?: boolean;
  /** Port for the A2A JSON-RPC endpoint (default 7741). */
  port?: number;
  /** Bind address (default 127.0.0.1). Use 0.0.0.0 for LAN/container exposure. */
  host?: string;
  /** Stable agent id used in peer lists and delegation chains (default: card.name lowercased). */
  id?: string;
  /** Agent Card fields served at /.well-known/agent-card.json. */
  card?: A2aCardConfig;
  /** Explicit registry URL for curated-registry discovery. */
  registry?: string;
  /** Declaratively trusted peer ids. */
  trustedPeers?: string[];
  /** Act as a network registry (directory only, never sees task content). */
  registryMode?: boolean;
  /** Require HMAC peer signatures on inbound A2A requests (0.14 will default this to true). */
  secure?: boolean;
}

export interface TelegramPlatformConfig {
  token: string;
  allowedChatIds: number[];
  /**
   * Telegram user IDs allowed to approve agent permissions and use the
   * reconnect button inside group chats. Private chats are always allowed
   * (the chat has a single human member). Empty/omitted = no group member
   * can approve permissions.
   */
  allowedUserIds?: number[];
}

export interface DiscordPlatformConfig {
  token: string;
  allowedChannelIds: string[];
  /**
   * Discord user IDs (snowflakes) allowed to approve agent permissions and
   * use the reconnect button inside guild channels. DMs are always allowed.
   * Empty/omitted = no guild member can approve permissions.
   */
  allowedUserIds?: string[];
}

export interface PlatformsConfig {
  telegram?: TelegramPlatformConfig;
  discord?: DiscordPlatformConfig;
}

export interface BridgeConfig {
  agentCmd: string;
  agentCwd?: string;
  /** @deprecated use platforms.telegram.token */
  telegramToken?: string;
  /** @deprecated use platforms.telegram.allowedChatIds */
  allowedChatIds?: number[];
  platforms?: PlatformsConfig;
  /**
   * @deprecated Moved to state.json (`state.sessionId`) — auto-managed
   * when `restoreLastSession` is on. Still honored once at migration.
   */
  sessionId?: string;
  /**
   * When true (default), the bridge keeps the active sessionId in
   * state.json on every session change (/sessions new, /sessions <n>,
   * restart), so the next startup resumes the last session via
   * session/resume|load. Set false for manual control.
   */
  restoreLastSession?: boolean;
  sessionMode?: string;
  sessionConfigPath?: string;
  showThoughts?: boolean;
  showTools?: boolean;
  showPlan?: boolean;
  /** Telegram native streaming drafts in private chats (default true).
   * Ephemeral Thinking…/tools/plan/progress bubble; the persisted message
   * is the clean final response only. */
  nativeDrafts?: boolean;
  /** Show Telegram's native Stop button on streaming drafts (default true). */
  nativeStopButton?: boolean;
  /** Enable Telegram's topic sidebar in private chats with the bot
   * (Bot API 10.5, default false). Users can then organize the private
   * chat into forum-style topics. */
  privateTopics?: boolean;
  streaming?: boolean;
  echoInjectedPrompts?: boolean;
  /**
   * Minutes before an unanswered permission request auto-cancels
   * (default 10; 0 disables). Permissions block the agent on the bridge's
   * RPC response — without a timeout a 3am job waiting for a button
   * nobody will click hangs the turn forever.
   */
  permissionTimeoutMinutes?: number;
  /**
   * Seconds to wait for the agent to honor /stop before the bridge
   * restarts the agent process (default 30). A turn that ignores
   * session/cancel would otherwise hold the busy flag forever.
   */
  cancelTimeoutSeconds?: number;
  logLevel?: LogLevel;
  /** Max chars of chat/agent previews written to the log (default 150). */
  logPreviewLength?: number;
  /**
   * IANA timezone used to parse absolute job times without an
   * explicit zone (e.g. "America/Argentina/Tucuman"). Required for
   * naive absolute times — unset means they are rejected rather than
   * guessed against the host's system zone. Written automatically by
   * `acp-connector setup`.
   */
  timezone?: string;
  /** @deprecated Migrated into state.json jobs on first boot. */
  cron?: CronJob[];
  /** @deprecated Migrated into state.json jobs (kind "manual") on first boot. */
  routines?: Routine[];
  http?: HttpConfig;
  media?: MediaConfig;
  tools?: ToolsConfig;
  transcription?: TranscriptionConfig;
  a2a?: A2aConfig;
  /** Outbound event webhooks — replay bridge/agent events to HTTP endpoints. */
  webhooks?: WebhookConfig[];
}

export const defaultConfigPath = resolve(process.cwd(), 'acp-connector.jsonc');

const REQUIRED_FIELDS: Record<string, string> = {
  agentCmd: 'string',
};

export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let stringChar = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === stringChar) inString = false;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      stringChar = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function validateConfig(config: unknown): asserts config is BridgeConfig {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('config must be a JSON object');
  }
  const obj = config as Record<string, unknown>;
  for (const [field, expectedType] of Object.entries(REQUIRED_FIELDS)) {
    if (obj[field] === undefined || obj[field] === null) {
      throw new Error(`config is missing required field: ${field}`);
    }
    if (typeof obj[field] !== expectedType) {
      throw new Error(`config field "${field}" must be of type ${expectedType}`);
    }
  }

  // Must have either a messaging platform or a headless channel
  // (HTTP API or A2A network) — otherwise the bridge has no inputs.
  const hasPlatforms = obj.platforms && typeof obj.platforms === 'object';
  const hasLegacy = typeof obj.telegramToken === 'string';
  const hasHeadless =
    (obj.http as Record<string, unknown> | undefined)?.enabled === true ||
    (obj.a2a as Record<string, unknown> | undefined)?.enabled === true;
  if (!hasPlatforms && !hasLegacy && !hasHeadless) {
    throw new Error(
      'config must have either platforms.telegram.token, telegramToken, http.enabled, or a2a.enabled'
    );
  }
}

function migrateLegacyConfig(config: BridgeConfig): BridgeConfig {
  if (config.telegramToken && !config.platforms?.telegram) {
    log.warn('⚠️ telegramToken at root is deprecated. Move to platforms.telegram.token.');
    config.platforms = config.platforms || {};
    config.platforms.telegram = {
      token: config.telegramToken,
      allowedChatIds: config.allowedChatIds || [],
    };
  }
  // Ensure allowedChatIds exists in platforms.telegram
  if (config.platforms?.telegram && !config.platforms.telegram.allowedChatIds) {
    config.platforms.telegram.allowedChatIds = [];
  }
  return config;
}

export function loadConfig(path: string = defaultConfigPath): BridgeConfig | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf8');
  const stripped = stripJsonc(raw);
  if (stripped.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new Error(`Invalid config JSON in ${path}: ${(err as Error).message}`);
  }
  validateConfig(parsed);
  return migrateLegacyConfig(parsed);
}

export function saveConfig(config: BridgeConfig, path: string = defaultConfigPath): void {
  if (config === null || config === undefined) {
    throw new Error('saveConfig: config cannot be null or undefined');
  }
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('saveConfig: config must be an object');
  }
  const json = JSON.stringify(config, null, 2);
  writeFileSync(path, `${json}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort: tighten pre-existing files; creation mode covers new ones
  }
}
