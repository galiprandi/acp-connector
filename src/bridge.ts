import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { A2aServer, signBody } from './a2a.js';
import { A2aManager } from './a2a-manager.js';
import { AcpClient } from './acp-client.js';
import { buildAgentCard } from './agent-card.js';
import { AliasDirectory } from './aliases.js';
import { BaseBot } from './base-bot.js';
import type { PlatformBot } from './bot.js';
import { BridgeBot } from './bot.js';
import { startBridgeApi } from './bridge-api.js';
import { type BridgeConfig, loadConfig } from './config.js';
import { DiscordBot } from './discord.js';
import { DiscoveryService } from './discovery.js';
import { HttpServer, isLoopbackHost } from './http.js';
import { JobManager } from './jobs.js';
import { log, setLogLevel } from './logger.js';
import { LoopbackBot } from './loopback.js';
import { defaultUploadsDir, MediaHandler } from './media.js';
import { AuditLog, NetworkStore } from './network.js';
import { routeTargets } from './routing.js';
import { migrateLegacyState, StateStore } from './state.js';
import { createTranscriber, deleteAfterTranscribe } from './transcriber.js';
import { createDiscordTransport } from './transport/discord.js';
import { createTelegramTransport } from './transport/telegram.js';
import { WebhookEmitter } from './webhooks.js';

function printBanner(): void {
  const title = 'acp-connector';
  const inner = `  ${title}  `;
  const top = `┌${'─'.repeat(inner.length)}┐`;
  const mid = `│${inner}│`;
  const bot = `└${'─'.repeat(inner.length)}┘`;
  log.info(top);
  log.info(mid);
  log.info(bot);
}

export async function run(): Promise<void> {
  let config: BridgeConfig | null;
  try {
    config = loadConfig();
  } catch (err) {
    log.error(`Invalid config: ${(err as Error).message}`);
    process.exit(1);
  }
  if (!config) {
    log.error('No acp-connector.jsonc found. Run: npx acp-connector setup');
    process.exit(1);
  }

  setLogLevel(config.logLevel);

  printBanner();

  const tg = config.platforms?.telegram;
  const dc = config.platforms?.discord;

  // Outbound event webhooks: fan-out bridge/agent events to configured
  // endpoints. Created before the bots so every component can emit.
  const webhooks = new WebhookEmitter(config.webhooks);

  // Collect active bots
  const bots: PlatformBot[] = [];
  let primaryBot: PlatformBot | null = null;

  // Unified runtime state: .acp-connector/state.json holds the session
  // id, chat aliases, scheduled jobs and A2A network peers. Legacy
  // per-feature files (aliases.json, reminders.json, network.json) and
  // config.cron/routines/sessionId are migrated on first boot.
  const stateDir = resolve(config.agentCwd ?? process.cwd(), '.acp-connector');
  const store = StateStore.load(resolve(stateDir, 'state.json'));
  migrateLegacyState(store, stateDir, config);

  // Use first bot's allowed IDs for job delivery (legacy: assumes
  // single platform). Discord channel IDs are strings (Snowflakes
  // exceed JS safe integer range).
  const jobAllowedIds: Array<number | string> = tg?.allowedChatIds || dc?.allowedChannelIds || [];

  // Chat alias directory: maps agent-facing aliases (`Telegram/Familia`)
  // to real platform chat ids. Fed by every inbound user message.
  const aliasDir = new AliasDirectory(store);

  // Delivery routing: pick the ONE bot owning a chat — never broadcast.
  // A Telegram chatId delivered to Discord (or vice versa) cross-posts
  // garbage and throws transport errors. Explicit platform wins, then
  // allowlist inference, then the first bot (legacy/headless fallback).
  const routeBots = (
    pool: PlatformBot[],
    chatId: string | number,
    platform?: string
  ): PlatformBot[] =>
    routeTargets(
      pool.map((b) => ({
        platform: b.platform ?? 'unknown',
        ownsChat: (id: string | number) => b.ownsChat?.(id) ?? false,
        bot: b,
      })),
      chatId,
      platform
    ).map((t) => t.bot);

  // Scheduled jobs: one-shot, recurring (cron) and manual — the unified
  // replacement for reminders + cron + routines. Agent-owned jobs fire
  // as remote content ('agent-job'); operator jobs keep authority.
  const jobManager = new JobManager({
    store,
    allowedChatIds: jobAllowedIds,
    timezone: config.timezone,
    // Interactive drill-downs render when a buttons-capable platform exists
    // (loopback-only deployments keep the text fallback).
    buttons: Boolean(tg ?? dc),
    canDeliver: () => !!acp?.session && jobAllowedIds.length > 0,
    enqueue: (text, chatId, source, platform) => {
      for (const bot of routeBots(bots, chatId, platform)) {
        // Contain per-bot failures: a rejecting enqueue (transport echo,
        // platform bug) must never surface as an unhandled rejection or
        // skip the remaining targets.
        void bot
          .enqueuePrompt(text, chatId, undefined, undefined, source)
          ?.catch((err: unknown) => {
            log.warn(`enqueue to ${bot.platform ?? 'unknown'} failed: ${(err as Error).message}`);
          });
      }
    },
    sendMessage: async (chatId, text, keyboard) => {
      for (const bot of routeBots(bots, chatId)) {
        try {
          await bot.sendMessage(chatId, text, keyboard);
        } catch (err) {
          log.warn(
            `sendMessage via ${bot.platform ?? 'unknown'} failed: ${(err as Error).message}`
          );
        }
      }
    },
  });
  jobManager.onEvent = (event, data) => webhooks.emit(event, data);

  // Loopback API backing the acp-tools MCP server (ephemeral port —
  // the agent learns it via BRIDGE_API_URL in the mcpServers entry).
  // `bots` is populated below; resolve/send run lazily at request time.
  const uploadsDir = config.media?.uploadsDir || defaultUploadsDir();
  const allowedFilePaths = [
    ...new Set(
      [
        resolve(config.agentCwd ?? process.cwd()),
        resolve(uploadsDir),
        tmpdir(),
        ...(config.tools?.allowedPaths ?? []).map((p) => resolve(p)),
      ].map((p) => {
        try {
          return realpathSync(p);
        } catch {
          return p;
        }
      })
    ),
  ];
  const bridgeApi = await startBridgeApi({
    jobs: jobManager,
    timezone: config.timezone,
    aliases: aliasDir,
    allowedPaths: allowedFilePaths,
    maxFileSizeBytes: config.tools?.maxFileSizeMb
      ? Math.floor(config.tools.maxFileSizeMb * 1024 * 1024)
      : undefined,
    fileSend: {
      resolve: (to) => {
        if (!to) {
          // Current chat = the prompt being processed; fall back to the
          // last chat that sent a user message.
          for (const bot of bots) {
            if (bot.hasActivePrompt()) {
              const t = bot.defaultChatTarget?.();
              if (t) return { platform: t.platform, chatId: t.chatId, alias: 'current chat' };
            }
          }
          for (const bot of bots) {
            const t = bot.defaultChatTarget?.();
            if (t) return { platform: t.platform, chatId: t.chatId, alias: 'last user chat' };
          }
          return { error: 'no chat context — pass "to" with a chat alias' };
        }
        const r = aliasDir.resolve(to);
        if (!r.ok) return { error: r.error };
        return { platform: r.entry.platform, chatId: r.entry.chatId, alias: r.entry.alias };
      },
      send: async (platform, chatId, filePath, caption) => {
        const bot = bots.find((b) => b.platform === platform);
        if (!bot?.sendFile) {
          throw new Error(`no messaging bot available for platform "${platform}"`);
        }
        await bot.sendFile(chatId, filePath, caption);
      },
    },
  });

  // A2A network MCP server: gives the agent list_remote_agents /
  // send_message tools (the reference A2A host-agent pattern). Agents
  // without MCP support simply never see these tools.
  const a2aMcpServers: unknown[] = [];
  if (config.a2a?.enabled) {
    const isTs = import.meta.url.endsWith('.ts');
    const mcpScript = fileURLToPath(new URL(`./a2a-mcp.${isTs ? 'ts' : 'js'}`, import.meta.url));
    a2aMcpServers.push({
      name: 'a2a-network',
      command: isTs ? 'npx' : process.execPath,
      args: isTs ? ['tsx', mcpScript] : [mcpScript],
      env: [
        {
          name: 'A2A_BASE_URL',
          value: `http://127.0.0.1:${config.a2a.port ?? 7741}`,
        },
      ],
    });
  }

  // Unified bridge-tools MCP server: send_file, list_aliases, reminder
  // and cron tools. Always injected so the agent can message chats and
  // schedule work. Agents without MCP support simply never see these.
  const isTs = import.meta.url.endsWith('.ts');
  const acpToolsScript = fileURLToPath(
    new URL(`./acp-tools.${isTs ? 'ts' : 'js'}`, import.meta.url)
  );
  a2aMcpServers.push({
    name: 'acp-tools',
    command: isTs ? 'npx' : process.execPath,
    args: isTs ? ['tsx', acpToolsScript] : [acpToolsScript],
    env: [
      { name: 'BRIDGE_API_URL', value: `http://127.0.0.1:${bridgeApi.port}` },
      // Platform names drive conditional tool registration inside acp-tools
      // (e.g. telegram_ui only exists when a Telegram platform is configured).
      {
        name: 'BRIDGE_PLATFORMS',
        value: [
          config.platforms?.telegram ? 'telegram' : '',
          config.platforms?.discord ? 'discord' : '',
        ]
          .filter(Boolean)
          .join(','),
      },
    ],
  });

  const acp = new AcpClient({
    agentCmd: config.agentCmd,
    agentCwd: config.agentCwd,
    sessionConfigPath: config.sessionConfigPath,
    sessionId: store.get('sessionId'),
    sessionMode: config.sessionMode,
    mcpServers: a2aMcpServers,
    // restoreLastSession (default on): keep state.sessionId in sync with
    // the active session so the next startup resumes it. Session changes
    // (/sessions new, /sessions <n>, restart) flow through here too.
    onSessionIdChange: (id) => {
      if (config.restoreLastSession !== false) store.set('sessionId', id);
      webhooks.emit('session.changed', { sessionId: id }, { sessionId: id });
    },
  });

  const headless = !tg && !dc;
  if (headless && !config.http?.enabled && !config.a2a?.enabled) {
    log.error('No platform configured. Run: npx acp-connector setup');
    process.exit(1);
  }

  // A2A handles are declared before the bots so /status callbacks can
  // close over them lazily (they stay null until the a2a block below).
  let a2aManager: A2aManager | null = null;
  let a2aNetwork: NetworkStore | null = null;
  let a2aAudit: AuditLog | null = null;
  let a2aSyncTimer: ReturnType<typeof setInterval> | null = null;

  // One-line summaries surfaced by /status. Evaluated lazily at command
  // time — a2aNetwork is still null when a2a is disabled.
  // Bridge-wide transport view for /status: the operator asks in ONE
  // chat and sees every platform's health, not just the answering bot's.
  const fmtAge = (at: number): string => {
    const mins = Math.floor((Date.now() - at) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };
  const transportsSummary = (): string | null => {
    const parts: string[] = [];
    for (const b of bots) {
      const h = b.transportHealth?.();
      if (!h) continue;
      const label = b.platform ?? 'unknown';
      if (h.ok) {
        parts.push(`${label} ok`);
      } else {
        const detail = h.lastError ? ` (${h.lastError.kind}, ${fmtAge(h.lastError.at)})` : '';
        parts.push(`${label} degraded${detail}`);
      }
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  };
  const jobsSummary = () => jobManager.summary();
  const networkSummary = () => {
    if (!a2aNetwork) return null;
    const approved = a2aNetwork.listPeers('approved').length;
    const pending = a2aNetwork.listPeers('pending').length;
    const parts = [`${approved} approved`];
    if (pending > 0) parts.push(`${pending} pending`);
    return parts.join(' · ');
  };

  // lastUserMessageAt — bridge-wide, persisted so /health and /status
  // survive restarts. Each bot seeds its in-memory value from the store
  // and write-throughs every inbound user message (allowed chats only).
  const lastUserMessageAtMs = Date.parse(store.get('lastUserMessageAt') ?? '') || null;
  const onUserMessageAt = (ms: number) => {
    store.set('lastUserMessageAt', new Date(ms).toISOString());
  };

  if (tg) {
    const bot = new BridgeBot({
      acp,
      transport: createTelegramTransport(tg.token),
      allowedChatIds: tg.allowedChatIds,
      allowedUserIds: tg.allowedUserIds ?? [],
      agentCmd: config.agentCmd,
      showThoughts: config.showThoughts,
      showTools: config.showTools,
      showPlan: config.showPlan,
      nativeDrafts: config.nativeDrafts,
      nativeStopButton: config.nativeStopButton,
      privateTopics: config.privateTopics,
      streaming: config.streaming,
      echoInjectedPrompts: config.echoInjectedPrompts,
      permissionTimeoutMs:
        config.permissionTimeoutMinutes === undefined
          ? undefined
          : config.permissionTimeoutMinutes * 60_000,
      cancelTimeoutMs:
        config.cancelTimeoutSeconds === undefined ? undefined : config.cancelTimeoutSeconds * 1000,
      logPreviewLength: config.logPreviewLength,
      aliases: aliasDir,
      timezone: config.timezone,
      jobs: jobManager,
      jobsSummary,
      networkSummary,
      transportsSummary,
      onUserMessageAt,
      lastUserMessageAtMs,
    });
    bots.push(bot);
    primaryBot = bot;
  }

  if (dc) {
    const bot = new DiscordBot({
      acp,
      transport: createDiscordTransport(dc.token),
      allowedChannelIds: dc.allowedChannelIds.map(String),
      allowedUserIds: dc.allowedUserIds ?? [],
      agentCmd: config.agentCmd,
      showThoughts: config.showThoughts,
      showTools: config.showTools,
      showPlan: config.showPlan,
      streaming: config.streaming,
      echoInjectedPrompts: config.echoInjectedPrompts,
      permissionTimeoutMs:
        config.permissionTimeoutMinutes === undefined
          ? undefined
          : config.permissionTimeoutMinutes * 60_000,
      cancelTimeoutMs:
        config.cancelTimeoutSeconds === undefined ? undefined : config.cancelTimeoutSeconds * 1000,
      logPreviewLength: config.logPreviewLength,
      aliases: aliasDir,
      timezone: config.timezone,
      jobs: jobManager,
      jobsSummary,
      networkSummary,
      transportsSummary,
      onUserMessageAt,
      lastUserMessageAtMs,
    });
    bots.push(bot);
    if (!primaryBot) primaryBot = bot;
  }

  // Headless mode: HTTP /prompt and A2A still need a queue processor.
  if (bots.length === 0) {
    const loopback = new LoopbackBot(acp);
    bots.push(loopback);
    primaryBot = loopback;
  }

  // A2A manager: pairing + /a2a commands (created early for command wiring)
  if (config.a2a?.enabled) {
    a2aNetwork = new NetworkStore(store);
    a2aAudit = new AuditLog(resolve(stateDir, 'audit.log'));
    const ownerChatIds: Array<number | string> = [
      ...(tg?.allowedChatIds ?? []),
      ...(dc?.allowedChannelIds ?? []),
    ];
    const a2aHost = config.a2a.host ?? '127.0.0.1';
    const a2aPort = config.a2a.port ?? 7741;
    const selfCardUrl = `http://${a2aHost}:${a2aPort}/.well-known/agent-card.json`;
    let selfCard: Record<string, unknown> | undefined;
    try {
      selfCard = buildAgentCard(config.a2a, `http://${a2aHost}:${a2aPort}`);
    } catch (err) {
      log.warn(`A2A card not configured: ${(err as Error).message}`);
    }
    a2aManager = new A2aManager({
      network: a2aNetwork,
      selfId: config.a2a.id ?? config.a2a.card?.name?.toLowerCase() ?? 'agent',
      selfCardUrl,
      selfCard,
      audit: a2aAudit ?? undefined,
      // Sign registry announces when we hold a pairing secret for the
      // registry peer (id 'registry' per discovery, or a peer whose
      // cardUrl matches the registry origin); unsigned otherwise.
      signer: (bodyStr) => {
        const registryUrl = config.a2a?.registry;
        if (!registryUrl) return undefined;
        const origin = new URL(registryUrl, 'http://127.0.0.1').origin;
        const originMatch = a2aNetwork?.listPeers().find((p) => {
          try {
            return p.cardUrl.length > 0 && new URL(p.cardUrl).origin === origin;
          } catch {
            return false;
          }
        });
        const match = originMatch ?? a2aNetwork?.getPeer('registry');
        const secret = match?.auth?.secret;
        return secret ? signBody(secret, bodyStr) : undefined;
      },
      notify: async (text) => {
        for (const bot of bots) {
          for (const chatId of ownerChatIds) {
            await bot.sendMessage(chatId, text);
          }
        }
      },
    });
    a2aManager.reply = async (chatId, text) => {
      for (const bot of bots) {
        await bot.sendMessage(chatId, text).catch(() => {});
      }
    };
  }

  // Wire bridge commands to all bots (routines first, then /a2a)
  // Only BaseBot subclasses honor the http command gate; LoopbackBot's
  // headless command handling is intentionally unchanged (operator-internal).
  const httpCommandsAllowed = config.http?.commands ?? false;
  for (const bot of bots) {
    if (bot instanceof BaseBot) bot.httpCommandsAllowed = httpCommandsAllowed;
    bot.setWebhooks?.(webhooks);
    bot.setCommandHandler((text, chatId) =>
      jobManager.handleCommand(text, chatId, bot.platform).then(async (handled) => {
        if (handled) return true;
        return a2aManager ? a2aManager.handleCommand(text, chatId) : false;
      })
    );
  }

  // ✅ HTTP auth gate, fail closed: a non-loopback bind without a token
  // would let anyone on the network inject prompts into the coding agent.
  const httpHost = config.http?.host ?? '127.0.0.1';
  const httpLoopback = isLoopbackHost(httpHost);
  if (config.http?.enabled && !httpLoopback && !config.http?.auth?.token) {
    throw new Error(
      'http.enabled with a non-loopback host requires http.auth.token — refusing to start (set http.auth.token or bind http.host to 127.0.0.1)'
    );
  }
  if (config.http?.enabled && httpLoopback && !config.http?.auth?.token) {
    log.warn(
      'HTTP server enabled without an auth token — any local process can inject prompts and run bridge commands'
    );
  }

  const httpServer = new HttpServer({
    enabled: config.http?.enabled || false,
    host: config.http?.host || '127.0.0.1',
    port: config.http?.port || 7780,
    authToken: config.http?.auth?.token || null,
    forwardHeaders: config.http?.forwardHeaders || false,
    maxBodySize: config.http?.maxBodySize || 1024 * 1024,
    rateLimit: config.http?.rateLimit || 60,
    callbackAllow: config.http?.callbackAllow || [],
    // chatId from the request body is only honored when present in the
    // platform allowlist — otherwise replies would go to channels outside
    // the operator's control.
    enqueue: (text, chatId, blocks, onComplete, onChunk) => {
      const allowedChatIds = new Set(tg?.allowedChatIds ?? []);
      let chatTarget = chatId;
      if (chatTarget !== undefined && !allowedChatIds.has(chatTarget)) {
        log.warn(`dropping /prompt chatId ${chatTarget} — not in allowedChatIds`);
        chatTarget = undefined;
      }
      // Route to exactly one bot: headless/invalid-chat prompts must not
      // fan out to every platform (duplicate turns and duplicate callbacks).
      const target =
        chatTarget !== undefined
          ? (routeBots(bots, chatTarget)[0] ?? primaryBot ?? bots[0])
          : (primaryBot ?? bots[0]);
      if (!target) return;
      const pending =
        onChunk !== undefined
          ? target.enqueuePrompt(text, chatTarget, blocks, onComplete, 'http', onChunk)
          : target.enqueuePrompt(text, chatTarget, blocks, onComplete, 'http');
      void pending?.catch((err: unknown) => {
        log.warn(`enqueue to ${target.platform ?? 'unknown'} failed: ${(err as Error).message}`);
      });
    },
    getHealth: () => {
      // Honest liveness: the agent is healthy only while its child
      // process runs — acp.session survives process death and reported
      // dead bridges as healthy (Docker kept the pod up, bots went mute).
      const alive = acp.agentAlive();
      const platforms = bots.map((b) => b.getHealthInfo?.()).filter(Boolean);
      // Overall status = worst of agent liveness and per-platform polling
      // supervision: a deaf poller is not 'ok' even while the agent runs.
      // Agent death stays 'degraded' (legacy contract); polling can reach
      // 'error' when unlatched > 5min or the token itself is broken.
      const rank: Record<string, number> = { ok: 0, degraded: 1, error: 2 };
      let status: string = alive ? 'ok' : 'degraded';
      for (const p of platforms) {
        const ps = (p as { pollingState?: string } | undefined)?.pollingState;
        if (ps && rank[ps] > rank[status]) status = ps;
      }
      return {
        status,
        agent: alive,
        agentPid: alive ? (acp.proc?.pid ?? null) : null,
        session: acp.sessionId,
        restartCount: acp.restartCount,
        busy: platforms.some((p) => p?.busy) ?? false,
        cancelPending: platforms.some((p) => p?.cancelPending) ?? false,
        queueLen: platforms.reduce((n, p) => n + (p?.queueLen ?? 0), 0),
        lastTurnEndAt:
          platforms
            .map((p) => p?.lastTurnEndAt)
            .filter(Boolean)
            .sort()
            .pop() ?? null,
        lastUserMessageAt:
          platforms
            .map((p) => p?.lastUserMessageAt)
            .filter(Boolean)
            .sort()
            .pop() ??
          store.get('lastUserMessageAt') ??
          null,
        platforms,
        // RSS never shrinks in Node — heapUsed is the leak signal, rss
        // the host footprint. Both in bytes, sampled per probe.
        memory: {
          heapUsed: process.memoryUsage().heapUsed,
          rss: process.memoryUsage().rss,
        },
      };
    },
  });

  // Notify all allowed chats when the agent process dies — each platform
  // bot sends a message with a "Reconnect" button that calls acp.restart()
  acp.onExit = (code) => {
    log.error(`⚠️ Agent process exited (code=${code})`);
    webhooks.emit('agent.exited', { code }, { sessionId: acp.sessionId ?? undefined });
    for (const bot of bots) {
      bot.notifyAgentExit(code).catch((err) => {
        log.error('Failed to send agent-exit notification:', (err as Error).message);
      });
    }
  };

  // Wire permission handler — route to the bot that has an active prompt
  // biome-ignore lint/suspicious/noExplicitAny: SDK permission types are complex
  acp.onPermission = async (params: any) => {
    webhooks.emit(
      'permission.request',
      {
        toolCall: params.toolCall,
        options: (params.options ?? []).map(
          // biome-ignore lint/suspicious/noExplicitAny: SDK option type
          (o: any) => ({ optionId: o.optionId, name: o.name, kind: o.kind })
        ),
      },
      { sessionId: acp.sessionId ?? undefined }
    );
    // Route to the bot with an active prompt (currentChatId/currentChannelId set)
    for (const bot of bots) {
      if (bot.hasActivePrompt()) {
        // biome-ignore lint/suspicious/noExplicitAny: PlatformBot doesn't expose _handlePermission
        const result = await (bot as any)._handlePermission(params);
        webhooks.emit(
          'permission.decision',
          { toolCall: params.toolCall, outcome: result?.outcome },
          { sessionId: acp.sessionId ?? undefined }
        );
        return result;
      }
    }
    // No active prompt — auto-approve or cancel as fallback
    const cancelled = { outcome: { outcome: 'cancelled' } };
    webhooks.emit(
      'permission.decision',
      { toolCall: params.toolCall, outcome: cancelled.outcome },
      { sessionId: acp.sessionId ?? undefined }
    );
    return cancelled;
  };

  const hadStoredSession = !!store.get('sessionId');
  try {
    await acp.start();
  } catch (err) {
    log.error('Failed to start ACP:', (err as Error).message);
    process.exit(1);
  }

  // Start scheduling/delivering jobs now that a session exists;
  // past-due once jobs flush through flushDue inside start().
  jobManager.start();

  // Graceful degradation: an agent without MCP support ignores the
  // injected servers — warn once so the silence is diagnosable.
  if (!acp.agentCapabilities?.mcpCapabilities) {
    log.warn('⚠️ Agent did not report MCP capabilities — jobs tools may be unavailable');
  }

  // Create media handler now that we know agent capabilities
  const supportsImage = acp.promptCapabilities?.image === true;
  const mediaHandler = new MediaHandler({
    uploadsDir: config.media?.uploadsDir || defaultUploadsDir(),
    supportsImage,
    transcriber: createTranscriber(config.transcription),
    deleteAfterTranscribe: deleteAfterTranscribe(config.transcription),
  });
  // Inject media handler into bots
  for (const bot of bots) {
    bot.setMediaHandler(mediaHandler);
  }

  // Start all bots
  for (const bot of bots) {
    await bot.start();
  }

  await httpServer.start();

  // A2A network layer: agent card + JSON-RPC endpoint for peer agents
  let a2aServer: A2aServer | null = null;
  let a2aDiscovery: DiscoveryService | null = null;
  if (config.a2a?.enabled && a2aNetwork && a2aManager) {
    const selfId = config.a2a.id ?? config.a2a.card?.name?.toLowerCase() ?? 'agent';
    for (const peerId of config.a2a.trustedPeers ?? []) {
      if (!a2aNetwork.getPeer(peerId)) {
        a2aNetwork.upsertPeer({ id: peerId, cardUrl: '', status: 'approved', source: 'declared' });
      }
    }
    if (config.a2a.registryMode) a2aNetwork.role = 'registry';
    a2aNetwork.save();

    a2aServer = new A2aServer({
      config: config.a2a,
      network: a2aNetwork,
      selfId,
      enqueue: (text, chatId, blocks, onComplete, onChunk) => {
        const target = primaryBot ?? bots[0];
        if (!target) return;
        const pending =
          onChunk !== undefined
            ? target.enqueuePrompt(text, chatId, blocks, onComplete, 'a2a', onChunk)
            : target.enqueuePrompt(text, chatId, blocks, onComplete, 'a2a');
        void pending?.catch((err: unknown) => {
          log.warn(`enqueue to ${target.platform ?? 'unknown'} failed: ${(err as Error).message}`);
        });
      },
      onJoin: (req) => a2aManager.handleJoinRequest(req),
      onConfirm: (peerId, peerSecret) => a2aManager.handleConfirm(peerId, peerSecret),
      audit: a2aAudit ?? undefined,
    });
    await a2aServer.start();

    // Peer discovery: shared-file + mDNS + static. New peers are
    // announced to the owner; membership still requires /a2a join.
    a2aDiscovery = new DiscoveryService({
      config: config.a2a,
      network: a2aNetwork,
      selfId,
      selfCardUrl: a2aServer.cardUrl(),
    });
    await a2aDiscovery.start();
    const discovery = a2aDiscovery;
    const syncNetwork = async () => {
      const found = await discovery.discover();
      await a2aManager.notifyDiscovered(found.map((p) => ({ id: p.id, cardUrl: p.cardUrl })));
      // Refresh real cards (well-known URI) for approved peers and announce
      // ourselves to the registry if one is configured.
      for (const p of a2aNetwork.listPeers('approved')) {
        await a2aManager.refreshPeerCard(p.id).catch(() => {});
      }
      if (config.a2a?.registry) {
        await a2aManager.announceToRegistry(config.a2a.registry).catch(() => {});
      }
      a2aNetwork.save();
    };
    await syncNetwork();
    await a2aManager.remindPending();
    a2aSyncTimer = setInterval(() => syncNetwork().catch(() => {}), 5 * 60 * 1000);
    a2aSyncTimer.unref?.();
  }

  const mode = acp.modes?.currentModeId || 'default';
  log.info('');
  log.info(`  🆔  Session:  ${acp.sessionId}${hadStoredSession ? ' (restored)' : ''}`);
  log.info(`  ⚙️  Mode:     ${mode}`);
  if (tg) {
    log.info(`  💬  TG Chats:    ${tg.allowedChatIds.join(', ') || 'none (setup mode)'}`);
  }
  if (dc) {
    log.info(`  💬  DC Channels: ${dc.allowedChannelIds.join(', ') || 'none (setup mode)'}`);
  }
  log.info(`  🖥️  Command:  ${config.agentCmd}`);
  const mcpNames = (a2aMcpServers as { name?: string }[]).map((s) => s.name).filter(Boolean);
  log.info(
    `  🔌  MCP:      ${mcpNames.length} server(s)${mcpNames.length ? ` [${mcpNames.join(', ')}]` : ''}`
  );
  if (config.sessionConfigPath) {
    log.info(`  📋  Config:   ${config.sessionConfigPath}`);
  }
  const jobCount = jobManager.list().filter((j) => j.enabled).length;
  if (jobCount > 0) {
    log.info(`  ⏰  Jobs:     ${jobCount} scheduled/manual`);
  }
  if (config.http?.enabled) {
    log.info(`  🌐  HTTP:     port ${config.http.port || 7780}`);
  }
  log.info('');
  log.info('  ─────────────────────────────────');
  log.info('');

  webhooks.emit(
    'bridge.started',
    {
      agentCmd: config.agentCmd,
      sessionId: acp.sessionId,
      sessionRestored: hadStoredSession,
      platforms: bots.map((b) => b.platform ?? 'loopback'),
    },
    { sessionId: acp.sessionId ?? undefined }
  );

  const shutdown = async (sig: string) => {
    log.info(`\n${sig} received, shutting down...`);
    webhooks.emit('bridge.stopping', { signal: sig }, { sessionId: acp.sessionId ?? undefined });
    await webhooks.drain();
    if (a2aSyncTimer) clearInterval(a2aSyncTimer);
    a2aDiscovery?.stop();
    a2aServer?.stop();
    httpServer.stop();
    bridgeApi.server.close();
    jobManager.stop();
    for (const bot of bots) {
      bot.stop();
    }
    await acp.kill();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.stdin.resume();
}
