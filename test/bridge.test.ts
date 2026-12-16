import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeConfig } from '../src/config';
import type { JobManagerOptions } from '../src/jobs';
import { log } from '../src/logger';

const validConfig: BridgeConfig = {
  agentCmd: 'acp-agent serve',
  platforms: {
    telegram: {
      token: 'test-token',
      allowedChatIds: [123],
    },
  },
};

let mockConfig: BridgeConfig | null = null;

vi.mock('../src/config.ts', () => ({
  loadConfig: () => mockConfig,
  defaultConfigPath: '/tmp/acp-connector-test.jsonc',
  saveConfig: vi.fn(),
}));

interface MockAcpClient {
  start: vi.Mock;
  kill: vi.Mock;
  prompt: vi.Mock;
  nextUpdate: vi.Mock;
  sessionId: string;
  modes: { currentModeId: string };
  session: Record<string, unknown>;
  onPermission: ((params: unknown) => Promise<unknown>) | null;
}

// Mock all modules
const mockAcpClient: MockAcpClient = {
  start: vi.fn(async () => {}),
  kill: vi.fn(),
  prompt: vi.fn(async () => {}),
  nextUpdate: vi.fn(),
  sessionId: 'test-session',
  modes: { currentModeId: 'default' },
  session: {},
  onPermission: null,
};

interface MockBot {
  start: vi.Mock;
  stop: vi.Mock;
  enqueuePrompt: vi.Mock;
  sendMessage: vi.Mock;
  onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null;
  hasActivePrompt: vi.Mock;
  setMediaHandler: vi.Mock;
  setCommandHandler: vi.Mock;
  _handlePermission: vi.Mock;
}

const mockBot: MockBot = {
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  enqueuePrompt: vi.fn(),
  sendMessage: vi.fn(async () => ({})),
  onCommand: null,
  hasActivePrompt: vi.fn(() => false),
  setMediaHandler: vi.fn(),
  setCommandHandler: vi.fn(),
  _handlePermission: vi.fn(async () => ({ outcome: { outcome: 'cancelled' } })),
};

const mockDiscordBot: MockBot = {
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  enqueuePrompt: vi.fn(),
  sendMessage: vi.fn(async () => ({})),
  onCommand: null,
  hasActivePrompt: vi.fn(() => false),
  setMediaHandler: vi.fn(),
  setCommandHandler: vi.fn(),
  _handlePermission: vi.fn(async () => ({ outcome: { outcome: 'cancelled' } })),
};

let lastJobManagerArgs: JobManagerOptions | null = null;

interface MockJobManager {
  start: vi.Mock;
  stop: vi.Mock;
  list: vi.Mock;
  create: vi.Mock;
  update: vi.Mock;
  remove: vi.Mock;
  toggle: vi.Mock;
  run: vi.Mock;
  handleCommand: vi.Mock;
}

const mockJobManager: MockJobManager = {
  start: vi.fn(),
  stop: vi.fn(),
  list: vi.fn(() => []),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  toggle: vi.fn(),
  run: vi.fn(),
  handleCommand: vi.fn(async () => false),
};

interface MockHttpServer {
  start: vi.Mock;
  stop: vi.Mock;
}

interface MockHttpOptions {
  authToken?: string | null;
  callbackAllow?: string[];
  enqueue: (
    text: string,
    chatId?: number | string,
    blocks?: unknown,
    onComplete?: unknown,
    onChunk?: (chunk: string) => void
  ) => void;
}

interface MockA2aServerOptions {
  enqueue: (
    text: string,
    chatId?: number | string,
    blocks?: unknown,
    onComplete?: unknown,
    onChunk?: (chunk: string) => void
  ) => void;
}

let lastA2aServerArgs: MockA2aServerOptions | null = null;

const mockHttpServer: MockHttpServer = {
  start: vi.fn(),
  stop: vi.fn(),
};

let lastHttpServerArgs: MockHttpOptions | null = null;

interface MockAcpInstance {
  onPermission: ((params: unknown) => Promise<unknown>) | null;
}

interface MockBotInstance {
  onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null;
}

let lastAcpInstance: MockAcpInstance | null = null;
let lastAcpConstructorOpts: unknown;
let lastBotInstance: MockBotInstance | null = null;
let lastBotOpts: { transportsSummary?: () => string | null } | null = null;

vi.mock('../src/acp-client.ts', () => ({
  AcpClient: class MockAcpClient {
    start = mockAcpClient.start;
    kill = mockAcpClient.kill;
    prompt = mockAcpClient.prompt;
    nextUpdate = mockAcpClient.nextUpdate;
    sessionId = mockAcpClient.sessionId;
    modes = mockAcpClient.modes;
    session = mockAcpClient.session;
    proc: { exitCode: number | null; pid?: number } | null = { exitCode: null, pid: 4321 };
    restartCount = 0;
    agentAlive(): boolean {
      return this.proc !== null && this.proc.exitCode === null;
    }
    onPermission: ((params: unknown) => Promise<unknown>) | null = null;
    constructor(opts?: unknown) {
      lastAcpConstructorOpts = opts;
      lastAcpInstance = this as unknown as MockAcpInstance & {
        proc: { exitCode: number | null; pid?: number } | null;
      };
    }
  },
}));
vi.mock('../src/bot.ts', () => ({
  BridgeBot: class MockBridgeBot {
    start = mockBot.start;
    stop = mockBot.stop;
    enqueuePrompt = mockBot.enqueuePrompt;
    sendMessage = mockBot.sendMessage;
    onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null = null;
    hasActivePrompt = mockBot.hasActivePrompt;
    setMediaHandler = mockBot.setMediaHandler;
    platform = 'telegram';
    getHealthInfo() {
      return {
        platform: 'telegram',
        busy: false,
        busySince: null,
        queueLen: 0,
        lastTurnEndAt: null,
        cancelPending: false,
      };
    }
    private ids: Set<number>;
    ownsChat(chatId: string | number): boolean {
      return this.ids.has(Number(chatId));
    }
    setCommandHandler(fn: (text: string, chatId: number | string) => Promise<boolean>): void {
      this.onCommand = fn;
      mockBot.setCommandHandler(fn);
    }
    _handlePermission = mockBot._handlePermission;
    constructor(opts: { allowedChatIds: number[]; transportsSummary?: () => string | null }) {
      this.ids = new Set(opts.allowedChatIds);
      lastBotOpts = opts;
      lastBotInstance = this as unknown as MockBotInstance;
    }
  },
}));
vi.mock('../src/discord.ts', () => ({
  DiscordBot: class MockDiscordBot {
    start = mockDiscordBot.start;
    stop = mockDiscordBot.stop;
    enqueuePrompt = mockDiscordBot.enqueuePrompt;
    sendMessage = mockDiscordBot.sendMessage;
    onCommand: ((text: string, chatId: number | string) => Promise<boolean>) | null = null;
    hasActivePrompt = mockDiscordBot.hasActivePrompt;
    setMediaHandler = mockDiscordBot.setMediaHandler;
    platform = 'discord';
    getHealthInfo() {
      return {
        platform: 'discord',
        busy: false,
        busySince: null,
        queueLen: 0,
        lastTurnEndAt: null,
        cancelPending: false,
      };
    }
    private ids: Set<string>;
    ownsChat(chatId: string | number): boolean {
      return this.ids.has(String(chatId));
    }
    setCommandHandler(fn: (text: string, chatId: number | string) => Promise<boolean>): void {
      this.onCommand = fn;
      mockDiscordBot.setCommandHandler(fn);
    }
    _handlePermission = mockDiscordBot._handlePermission;
    constructor(opts: { allowedChannelIds: string[]; transportsSummary?: () => string | null }) {
      this.ids = new Set(opts.allowedChannelIds.map(String));
      lastBotOpts = opts;
      lastBotInstance = this as unknown as MockBotInstance;
    }
  },
}));
vi.mock('../src/jobs.ts', () => ({
  JobManager: class MockJobManager {
    start = mockJobManager.start;
    stop = mockJobManager.stop;
    list = mockJobManager.list;
    create = mockJobManager.create;
    update = mockJobManager.update;
    remove = mockJobManager.remove;
    toggle = mockJobManager.toggle;
    run = mockJobManager.run;
    handleCommand = mockJobManager.handleCommand;
    constructor(args: JobManagerOptions) {
      lastJobManagerArgs = args;
    }
  },
}));
vi.mock('../src/bridge-api.ts', () => ({
  startBridgeApi: vi.fn(async () => ({
    server: { close: vi.fn() },
    port: 7790,
  })),
}));
vi.mock('../src/http.js', () => ({
  // Mirror of src/http.ts isLoopbackHost — keeps the mock self-contained.
  isLoopbackHost: (host: string) => {
    const bare = host
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    return bare === '::1' || bare === 'localhost' || bare.startsWith('127.');
  },
  HttpServer: class MockHttpServer {
    start = mockHttpServer.start;
    stop = mockHttpServer.stop;
    constructor(opts: MockHttpOptions) {
      lastHttpServerArgs = opts;
    }
  },
}));

vi.mock('../src/a2a.ts', () => ({
  A2aServer: class MockA2aServer {
    start = vi.fn(async () => {});
    stop = vi.fn();
    cardUrl = () => 'http://127.0.0.1:7741/.well-known/agent-card.json';
    constructor(opts: MockA2aServerOptions) {
      lastA2aServerArgs = opts;
    }
  },
  signBody: vi.fn(() => 'sig'),
}));
vi.mock('../src/a2a-manager.ts', () => ({
  A2aManager: class MockA2aManager {
    reply = null;
    handleCommand = vi.fn(async () => false);
    handleJoinRequest = vi.fn();
    handleConfirm = vi.fn();
    notifyDiscovered = vi.fn(async () => {});
    refreshPeerCard = vi.fn(async () => {});
    announceToRegistry = vi.fn(async () => {});
    remindPending = vi.fn(async () => {});
  },
}));
vi.mock('../src/discovery.ts', () => ({
  DiscoveryService: class MockDiscoveryService {
    start = vi.fn(async () => {});
    stop = vi.fn();
    discover = vi.fn(async () => []);
  },
}));
vi.mock('../src/network.ts', () => ({
  AuditLog: class MockAuditLog {
    write = vi.fn();
  },
  NetworkStore: class MockNetworkStore {
    role = 'peer';
    listPeers() {
      return [];
    }
    getPeer() {
      return undefined;
    }
    upsertPeer() {}
    save() {}
  },
}));

const { run } = await import('../src/bridge.js');

describe('bridge', () => {
  let intervalSpy: ReturnType<typeof vi.spyOn>;
  let onSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAcpClient.start.mockResolvedValue(undefined);
    mockConfig = null;
    lastJobManagerArgs = null;
    lastHttpServerArgs = null;
    lastA2aServerArgs = null;
    lastBotOpts = null;
    intervalSpy = vi.spyOn(global, 'setInterval').mockImplementation(() => 0);
    onSpy = vi.spyOn(process, 'on').mockImplementation(() => process);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
  });

  afterEach(() => {
    intervalSpy.mockRestore();
    onSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('exits with error when no config found', async () => {
    mockConfig = null;
    await expect(run()).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('starts ACP, bot, jobs, and HTTP', async () => {
    mockConfig = { ...validConfig };
    await run();
    expect(mockAcpClient.start).toHaveBeenCalled();
    expect(mockBot.start).toHaveBeenCalled();
    expect(mockJobManager.start).toHaveBeenCalled();
    expect(mockHttpServer.start).toHaveBeenCalled();
  });

  it('exits with error when ACP fails to start', async () => {
    mockConfig = { ...validConfig };
    mockAcpClient.start.mockRejectedValueOnce(new Error('agent crashed'));
    await expect(run()).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('wires onCommand to the jobs handler', async () => {
    mockConfig = { ...validConfig };
    await run();
    expect(lastBotInstance?.onCommand).toBeDefined();
    expect(typeof lastBotInstance?.onCommand).toBe('function');
  });

  it('wires onPermission to bot', async () => {
    mockConfig = { ...validConfig };
    await run();
    expect(lastAcpInstance?.onPermission).toBeDefined();
    expect(typeof lastAcpInstance?.onPermission).toBe('function');
  });

  it('preserves Discord Snowflake channel IDs for job allowedChatIds', async () => {
    const snowflake: string = '123456789012345678';
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        discord: {
          token: 'discord-token',
          allowedChannelIds: [snowflake],
        },
      },
    };
    await run();
    expect(lastJobManagerArgs).not.toBeNull();
    expect(lastJobManagerArgs?.allowedChatIds).toContain(snowflake);
  });

  it('routes job delivery only to the owning platform bot, never broadcast', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['123456789012345678'] },
      },
    };
    await run();
    mockBot.enqueuePrompt.mockClear();
    mockDiscordBot.enqueuePrompt.mockClear();

    // Explicit platform (job created in a telegram chat)
    lastJobManagerArgs?.enqueue('job prompt', 123, 'job', 'telegram');
    expect(mockBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockDiscordBot.enqueuePrompt).not.toHaveBeenCalled();
    mockBot.enqueuePrompt.mockClear();

    // Explicit discord platform
    lastJobManagerArgs?.enqueue('job prompt', '123456789012345678', 'job', 'discord');
    expect(mockDiscordBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockBot.enqueuePrompt).not.toHaveBeenCalled();
    mockDiscordBot.enqueuePrompt.mockClear();

    // Legacy job without platform — inferred by allowlist ownership
    lastJobManagerArgs?.enqueue('job prompt', '123456789012345678', 'job');
    expect(mockDiscordBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockBot.enqueuePrompt).not.toHaveBeenCalled();
    mockDiscordBot.enqueuePrompt.mockClear();

    lastJobManagerArgs?.enqueue('job prompt', 123, 'job');
    expect(mockBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockDiscordBot.enqueuePrompt).not.toHaveBeenCalled();
  });

  it('routes job sendMessage only to the owning platform bot', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['123456789012345678'] },
      },
    };
    await run();
    mockBot.sendMessage.mockClear();
    mockDiscordBot.sendMessage.mockClear();

    await lastJobManagerArgs?.sendMessage('123456789012345678', 'reply');
    expect(mockDiscordBot.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockBot.sendMessage).not.toHaveBeenCalled();
  });

  it('routes permission to the bot with an active prompt (Discord), not the first bot (TG)', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['999'] },
      },
    };
    await run();
    // Simulate Discord having an active prompt, TG idle
    mockBot.hasActivePrompt.mockReturnValue(false);
    mockDiscordBot.hasActivePrompt.mockReturnValue(true);
    mockBot._handlePermission.mockClear();
    mockDiscordBot._handlePermission.mockClear();

    await lastAcpInstance?.onPermission?.({ options: [{ kind: 'allow', optionId: 'a1' }] });

    expect(mockDiscordBot._handlePermission).toHaveBeenCalledTimes(1);
    expect(mockBot._handlePermission).not.toHaveBeenCalled();
  });

  it('injects an aggregated transports summary into every bot', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['999'] },
      },
    };
    await run();
    expect(lastBotOpts?.transportsSummary).toBeTypeOf('function');
    // mock bots expose no transportHealth — aggregate degrades to null
    expect(lastBotOpts?.transportsSummary?.()).toBeNull();
  });

  it('wires lastUserMessageAt: persistence hook stamps state and health aggregates it', async () => {
    mockConfig = { ...validConfig };
    await run();
    const opts = lastBotOpts as {
      onUserMessageAt?: (ms: number) => void;
      lastUserMessageAtMs?: number | null;
    } | null;
    expect(typeof opts?.onUserMessageAt).toBe('function');
    const stamp = Date.parse('2026-12-11T03:00:00.000Z');
    opts?.onUserMessageAt?.(stamp);
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.lastUserMessageAt).toBe('2026-12-11T03:00:00.000Z');
  });

  it('health reports agent alive with pid and ok status while the process runs', async () => {
    mockConfig = { ...validConfig };
    await run();
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.status).toBe('ok');
    expect(health.agent).toBe(true);
    expect(health.agentPid).toBe(4321);
    expect(health.restartCount).toBe(0);
    expect(Array.isArray(health.platforms)).toBe(true);
    const memory = health.memory as { heapUsed: number; rss: number };
    expect(typeof memory.heapUsed).toBe('number');
    expect(typeof memory.rss).toBe('number');
    expect(memory.heapUsed).toBeGreaterThan(0);
    expect(memory.rss).toBeGreaterThan(memory.heapUsed);
  });

  it('health reports degraded when the agent process is dead', async () => {
    mockConfig = { ...validConfig };
    await run();
    const acp = lastAcpInstance as unknown as {
      proc: { exitCode: number | null; pid?: number } | null;
    };
    if (acp.proc) acp.proc.exitCode = 134;
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.agent).toBe(false);
    expect(health.status).toBe('degraded');
  });

  it('health reports degraded when there is no agent process at all', async () => {
    mockConfig = { ...validConfig };
    await run();
    const acp = lastAcpInstance as unknown as { proc: unknown };
    acp.proc = null;
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.agent).toBe(false);
    expect(health.status).toBe('degraded');
  });

  it('health overall status degrades when a platform is retrying polling', async () => {
    mockConfig = { ...validConfig };
    await run();
    const bot = lastBotInstance as unknown as {
      getHealthInfo(): Record<string, unknown>;
    };
    const orig = bot.getHealthInfo.bind(bot);
    bot.getHealthInfo = () => ({
      ...orig(),
      pollingState: 'degraded',
      lastSuccessfulPollAt: null,
      consecutiveFailures: 2,
      lastError: '409 Conflict',
    });
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.agent).toBe(true);
    expect(health.status).toBe('degraded');
    const platforms = health.platforms as Array<Record<string, unknown>>;
    const tg = platforms.find((p) => p.platform === 'telegram') as Record<string, unknown>;
    expect(tg.pollingState).toBe('degraded');
    expect(tg.lastSuccessfulPollAt).toBeNull();
    expect(tg.consecutiveFailures).toBe(2);
    expect(tg.lastError).toBe('409 Conflict');
  });

  it('health overall status is error when polling is unlatched or auth-fatal', async () => {
    mockConfig = { ...validConfig };
    await run();
    const bot = lastBotInstance as unknown as {
      getHealthInfo(): Record<string, unknown>;
    };
    const orig = bot.getHealthInfo.bind(bot);
    bot.getHealthInfo = () => ({
      ...orig(),
      pollingState: 'error',
      lastSuccessfulPollAt: null,
      consecutiveFailures: 8,
      lastError: '401 Unauthorized',
    });
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.status).toBe('error');
  });

  it('polling error outranks a dead agent in the overall status', async () => {
    mockConfig = { ...validConfig };
    await run();
    const acp = lastAcpInstance as unknown as {
      proc: { exitCode: number | null } | null;
    };
    if (acp.proc) acp.proc.exitCode = 134;
    const bot = lastBotInstance as unknown as {
      getHealthInfo(): Record<string, unknown>;
    };
    const orig = bot.getHealthInfo.bind(bot);
    bot.getHealthInfo = () => ({ ...orig(), pollingState: 'error' });
    const health = lastHttpServerArgs?.getHealth?.() as Record<string, unknown>;
    expect(health.status).toBe('error');
  });

  // --- HTTP hardening (plan 003) ---

  it('refuses to start when http is enabled on a non-loopback host without an auth token', async () => {
    mockConfig = {
      ...validConfig,
      http: { enabled: true, host: '0.0.0.0' },
    };
    await expect(run()).rejects.toThrow('http.auth.token');
    expect(mockHttpServer.start).not.toHaveBeenCalled();
  });

  it('starts when http runs on a non-loopback host with an auth token', async () => {
    mockConfig = {
      ...validConfig,
      http: { enabled: true, host: '0.0.0.0', auth: { token: 'secret' } },
    };
    await expect(run()).resolves.toBeUndefined();
    expect(lastHttpServerArgs?.authToken).toBe('secret');
  });

  it('warns but starts when http is enabled without a token on a loopback host', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    mockConfig = {
      ...validConfig,
      http: { enabled: true, host: '127.0.0.1' },
    };
    try {
      await expect(run()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('any local process can inject prompts')
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('drops a /prompt chatId missing from the platform allowlist', async () => {
    mockConfig = {
      ...validConfig,
      http: { enabled: true, auth: { token: 't' } },
    };
    await run();
    const enqueue = lastHttpServerArgs?.enqueue;
    expect(typeof enqueue).toBe('function');
    enqueue?.('hello', 999, undefined, undefined);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith(
      'hello',
      undefined,
      undefined,
      undefined,
      'http'
    );
  });

  it('keeps a /prompt chatId present in the platform allowlist', async () => {
    mockConfig = {
      ...validConfig,
      http: { enabled: true, auth: { token: 't' } },
    };
    // validConfig allows chat 123 for telegram
    await run();
    const enqueue = lastHttpServerArgs?.enqueue;
    enqueue?.('hello', 123, undefined, undefined);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith('hello', 123, undefined, undefined, 'http');
  });

  it('routes a /prompt without chatId to a single bot (never broadcasts)', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['123456789012345678'] },
      },
      http: { enabled: true, auth: { token: 't' } },
    };
    await run();
    mockBot.enqueuePrompt.mockClear();
    mockDiscordBot.enqueuePrompt.mockClear();
    lastHttpServerArgs?.enqueue('hello', undefined, undefined, undefined);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockDiscordBot.enqueuePrompt).not.toHaveBeenCalled();
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith(
      'hello',
      undefined,
      undefined,
      undefined,
      'http'
    );
  });

  it('routes a /prompt with an allowed chatId only to the owning platform', async () => {
    mockConfig = {
      agentCmd: 'acp-agent serve',
      platforms: {
        telegram: { token: 'tg-token', allowedChatIds: [123] },
        discord: { token: 'dc-token', allowedChannelIds: ['123456789012345678'] },
      },
      http: { enabled: true, auth: { token: 't' } },
    };
    await run();
    mockBot.enqueuePrompt.mockClear();
    mockDiscordBot.enqueuePrompt.mockClear();
    lastHttpServerArgs?.enqueue('hello', 123, undefined, undefined);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockDiscordBot.enqueuePrompt).not.toHaveBeenCalled();
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith('hello', 123, undefined, undefined, 'http');
  });

  it('forwards onChunk for HTTP prompts when provided', async () => {
    mockConfig = {
      ...validConfig,
      http: { enabled: true, auth: { token: 't' } },
    };
    await run();
    const onChunk = vi.fn();
    lastHttpServerArgs?.enqueue('hello', 123, undefined, undefined, onChunk);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith(
      'hello',
      123,
      undefined,
      undefined,
      'http',
      onChunk
    );
  });

  it('forwards A2A chunks to a single target bot', async () => {
    mockConfig = {
      ...validConfig,
      a2a: {
        enabled: true,
        card: { name: 'test-agent', description: 'test' },
        secure: false,
      },
    };
    await run();
    expect(lastA2aServerArgs?.enqueue).toBeTypeOf('function');
    const onComplete = vi.fn();
    const onChunk = vi.fn();
    lastA2aServerArgs?.enqueue('remote task', 'peer-chat', undefined, onComplete, onChunk);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledTimes(1);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith(
      'remote task',
      'peer-chat',
      undefined,
      onComplete,
      'a2a',
      onChunk
    );
    mockBot.enqueuePrompt.mockClear();
    lastA2aServerArgs?.enqueue('remote task', 'peer-chat', undefined, onComplete);
    expect(mockBot.enqueuePrompt).toHaveBeenCalledWith(
      'remote task',
      'peer-chat',
      undefined,
      onComplete,
      'a2a'
    );
  });

  it('injects BRIDGE_PLATFORMS into the acp-tools MCP env for conditional tool registration', async () => {
    // telegram_ui must only exist when telegram is configured — the bridge
    // tells acp-tools which platforms are live through this env var.
    mockConfig = { ...validConfig };
    await run();
    const opts = lastAcpConstructorOpts as {
      mcpServers?: Array<{ name?: string; env?: Array<{ name: string; value: string }> }>;
    };
    const acpTools = opts.mcpServers?.find((s) => s.name === 'acp-tools');
    const platforms = acpTools?.env?.find((e) => e.name === 'BRIDGE_PLATFORMS');
    expect(platforms?.value).toBe('telegram');
  });
});
