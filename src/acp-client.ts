import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import type {
  ActiveSession,
  ActiveSessionMessage,
  AgentCapabilities,
  AvailableCommand,
  ClientContext,
  ContentBlock,
  InitializeResponse,
  LoadSessionRequest,
  NewSessionRequest,
  NewSessionResponse,
  PermissionOption,
  PromptCapabilities,
  PromptResponse,
  ProtocolVersion,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  SessionConfigOption,
  SessionInfo,
  SessionModeState,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  Stream,
} from '@agentclientprotocol/sdk';
import * as acp from '@agentclientprotocol/sdk';
import { stripJsonc } from './config.js';
import { log } from './logger.js';
import { spawnAgent, terminateProc } from './proc.js';

const require = createRequire(import.meta.url);
// Standalone bun-compiled binaries have no package.json on disk — fall back to
// the version embedded at build time (ACP_CONNECTOR_VERSION) or 'unknown'.
let pkgVersion = 'unknown';
try {
  pkgVersion = (require('../package.json') as { version: string }).version;
} catch {
  pkgVersion = process.env.ACP_CONNECTOR_VERSION ?? 'unknown';
}
const pkg = { version: pkgVersion };

/** Bridge version reported to agents and shown by /status. */
export const BRIDGE_VERSION = pkgVersion;

/** Callback invoked when the agent requests permission for a tool call. */
type PermissionCallback = (
  params: RequestPermissionRequest
) => Promise<RequestPermissionResponse> | RequestPermissionResponse;

/** Constructor options for {@link AcpClient}. */
interface AcpClientOptions {
  /** Full command to launch the agent (e.g. "acp-agent serve"). */
  agentCmd: string;
  /** Working directory for the subprocess. */
  agentCwd?: string;
  /** Path to MCP/session config jsonc. */
  sessionConfigPath?: string;
  /** Session ID to load/resume. */
  sessionId?: string;
  /** Initial session mode to set after session creation/load. */
  sessionMode?: string;
  /** Extra MCP servers to attach to every session (merged into session params). */
  mcpServers?: unknown[];
  /** Permission request callback. */
  onPermission?: PermissionCallback;
  /** Called when the agent process exits unexpectedly (not via kill()). */
  onExit?: (code: number | null, signal: string | null) => void;
  /** Called whenever the active session id changes (create/load/resume). */
  onSessionIdChange?: (sessionId: string) => void;
}

/**
 * Subset of {@link ClientContext} used during session setup.
 *
 * `attachSession` is private on the public type, so we re-declare the shape we
 * rely on here and cast the context to it.
 */
interface SessionClientContext {
  request: ClientContext['request'];
  notify: ClientContext['notify'];
  buildSession: ClientContext['buildSession'];
  attachSession: (response: NewSessionResponse) => ActiveSession;
}

/**
 * ACP client using the official @agentclientprotocol/sdk.
 *
 * Spawns any ACP-compatible agent, initializes the protocol,
 * and exposes an active session for prompting and reading updates.
 */
export class AcpClient {
  agentCmd: string;
  agentCwd: string;
  sessionConfigPath: string | null;
  extraMcpServers: unknown[];
  resumeSessionId: string | null;
  initialSessionMode: string | null;
  onPermission: PermissionCallback | null;
  onExit: ((code: number | null, signal: string | null) => void) | null;
  onSessionIdChange: ((sessionId: string) => void) | null;
  proc: ChildProcess | null;
  restartCount: number;
  session: ActiveSession | null;
  protocolVersion: ProtocolVersion | null;
  /** Agent identity from the initialize handshake (name/title/version). */
  agentInfo: { name: string; title?: string | null; version: string } | null;
  sessionId: string | null;
  modes: SessionModeState | null | undefined;
  configOptions: SessionConfigOption[] | null;
  availableCommands: AvailableCommand[] | null;
  promptCapabilities: PromptCapabilities | null;
  agentCapabilities: AgentCapabilities | null;
  private _ctx: SessionClientContext | null;
  private _keepAlive: Promise<void> | null;
  private _disconnect: (() => void) | null;
  private _sessionReady: Promise<void> | null;
  private _sessionResolve: (() => void) | null;
  private _sessionReject: ((reason?: unknown) => void) | null;
  private _started: boolean;
  private _killed: boolean;
  /** FIFO shared turn lock across bots sharing this single ACP session. */
  private _turnQueue: Array<() => void> = [];
  private _turnHeld = false;

  /**
   * @param opts - Constructor options.
   */
  constructor({
    agentCmd,
    agentCwd,
    sessionConfigPath,
    sessionId,
    sessionMode,
    mcpServers,
    onPermission,
    onExit,
    onSessionIdChange,
  }: AcpClientOptions) {
    this.agentCmd = agentCmd;
    this.agentCwd = agentCwd || process.cwd();
    this.sessionConfigPath = sessionConfigPath || null;
    this.extraMcpServers = mcpServers || [];
    this.resumeSessionId = sessionId || null;
    this.initialSessionMode = sessionMode || null;
    this.onPermission = onPermission || null;
    this.onExit = onExit || null;
    this.onSessionIdChange = onSessionIdChange || null;
    this.proc = null;
    this.restartCount = 0;
    this.session = null;
    this.protocolVersion = null;
    this.agentInfo = null;
    this.sessionId = null;
    this.modes = null;
    this.configOptions = null;
    this.availableCommands = null;
    this.promptCapabilities = null;
    this.agentCapabilities = null;
    this._ctx = null;
    this._keepAlive = null;
    this._disconnect = null;
    this._sessionReady = null;
    this._sessionResolve = null;
    this._sessionReject = null;
    this._started = false;
    this._killed = false;
  }

  _loadSessionConfig(): Record<string, unknown> | null {
    if (!this.sessionConfigPath) return null;
    try {
      const raw = readFileSync(this.sessionConfigPath, 'utf-8');
      return JSON.parse(stripJsonc(raw)) as Record<string, unknown>;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error(`Failed to read session config from ${this.sessionConfigPath}: ${message}`);
      return null;
    }
  }

  /**
   * Session params for session/new|load|resume: user session config plus
   * any extra MCP servers injected by the bridge (e.g. the A2A network).
   */
  _sessionParams(fallback: Record<string, unknown>): Record<string, unknown> {
    const config = this._loadSessionConfig();
    const params: Record<string, unknown> = config
      ? { ...config, ...fallback }
      : { cwd: this.agentCwd, ...fallback };
    const existing = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    // mcpServers is always present: some agents (devin acp) validate it as a
    // required field on session/load — omitting it breaks session resume.
    params.mcpServers = [...existing, ...this.extraMcpServers];
    return params;
  }

  async start(): Promise<void> {
    if (this._started) return;
    this._started = true;

    this.proc = spawnAgent(this.agentCmd, this.agentCwd);

    this.proc.stderr?.on('data', (data: Buffer) => {
      const line = data.toString().trim();
      if (line && /\bERROR\b|\bFATAL\b|\berror:\b|\bfatal:\b|Invalid params/.test(line)) {
        log.error(`⚠️  ${line.slice(0, 200)}`);
      }
    });

    const proc = this.proc;
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return; // stale process after restart()
      if (this._disconnect) this._disconnect();
      if (!this._killed && this.onExit) this.onExit(code, signal);
    });

    this.proc.on('error', (err: Error) => {
      if (this._sessionReject) this._sessionReject(err);
    });

    const input = Writable.toWeb(this.proc.stdin as Writable);
    const output = Readable.toWeb(this.proc.stdout as Readable);
    const stream: Stream = acp.ndJsonStream(
      input as WritableStream<Uint8Array>,
      output as ReadableStream<Uint8Array>
    );

    this._keepAlive = new Promise<void>((resolve) => {
      this._disconnect = resolve;
    });
    this._sessionReady = new Promise<void>((resolve, reject) => {
      this._sessionResolve = resolve;
      this._sessionReject = reject;
    });
    acp
      .client({ name: 'acp-connector', version: pkg.version } as acp.AppOptions)
      .onRequest(acp.methods.client.session.requestPermission, (ctx) =>
        this._handlePermission(ctx.params)
      )
      .connectWith(stream, async (rawCtx) => {
        const ctx = rawCtx as unknown as SessionClientContext;
        this._ctx = ctx;
        const initResult: InitializeResponse = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        this.protocolVersion = initResult.protocolVersion;
        this.agentInfo = initResult.agentInfo ?? null;
        this.promptCapabilities = initResult.agentCapabilities?.promptCapabilities || null;
        this.agentCapabilities = initResult.agentCapabilities || null;

        const caps: AgentCapabilities = initResult.agentCapabilities || {};
        const canResume = caps.sessionCapabilities?.resume !== undefined;
        const canLoad = caps.loadSession === true;

        let session: ActiveSession | null = null;
        if (this.resumeSessionId) {
          if (!canResume && !canLoad) {
            log.warn(
              `⚠️ Agent does not support session/resume or session/load — starting a new session (was asked to resume ${this.resumeSessionId}).`
            );
            this.resumeSessionId = null;
          } else {
            const loadParams = this._sessionParams({
              sessionId: this.resumeSessionId,
            }) as ResumeSessionRequest | LoadSessionRequest;
            try {
              if (canResume) {
                const resumeResponse = await ctx.request(
                  acp.methods.agent.session.resume,
                  loadParams as ResumeSessionRequest
                );
                session = ctx.attachSession({
                  sessionId: this.resumeSessionId,
                  ...(resumeResponse as Partial<NewSessionResponse>),
                } as NewSessionResponse);
              } else {
                const loadResponse = await ctx.request(
                  acp.methods.agent.session.load,
                  loadParams as LoadSessionRequest
                );
                session = ctx.attachSession({
                  sessionId: this.resumeSessionId,
                  ...(loadResponse as Partial<NewSessionResponse>),
                } as NewSessionResponse);
              }
            } catch (err) {
              log.warn(
                `⚠️ Could not resume session ${this.resumeSessionId}: ${(err as Error).message}. Starting a new session.`
              );
              this.resumeSessionId = null;
            }
          }
        }
        if (!session) {
          const builder = ctx.buildSession(this._sessionParams({}) as NewSessionRequest);
          session = await builder.start();
        }
        this.session = session;
        this.sessionId = session.sessionId;
        this.onSessionIdChange?.(session.sessionId);
        this.modes = session.modes;
        this.configOptions = session.newSessionResponse?.configOptions ?? null;
        if (this.initialSessionMode) {
          try {
            await this.setSessionMode(this.initialSessionMode);
          } catch (err) {
            log.warn(
              `⚠️ Failed to set initial session mode "${this.initialSessionMode}": ${(err as Error).message}`
            );
          }
        }
        this._sessionResolve?.();

        await this._keepAlive;
      })
      .catch((err: unknown) => {
        if (this._sessionReject) this._sessionReject(err);
      });

    await this._sessionReady;
  }

  async _handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (this.onPermission) {
      return this.onPermission(params);
    }
    const allowOpt = params.options?.find((o: PermissionOption) => o.kind.startsWith('allow'));
    if (allowOpt) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  /**
   * Acquire the shared turn lock for this ACP session. Every bot sharing
   * one AcpClient has its own queue, but the protocol exposes one update
   * stream per session — Turns must be serialized bridge-wide so a bot's
   * drain loop can't steal another bot's updates. Resolves with an
   * idempotent release function; waiters are granted in FIFO order.
   */
  acquireTurn(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        this._turnHeld = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this._turnHeld = false;
          const next = this._turnQueue.shift();
          if (next) next();
        });
      };
      if (!this._turnHeld && this._turnQueue.length === 0) {
        grant();
      } else {
        this._turnQueue.push(grant);
      }
    });
  }

  async prompt(text: string | ContentBlock | ContentBlock[]): Promise<PromptResponse> {
    if (!this.session) throw new Error('ACP session not started');
    return this.session.prompt(text);
  }

  async nextUpdate(): Promise<ActiveSessionMessage> {
    if (!this.session) throw new Error('ACP session not started');
    return this.session.nextUpdate();
  }

  async cancel(): Promise<void> {
    if (!this.session) throw new Error('ACP session not started');
    if (!this._ctx) throw new Error('ACP context not available');
    await this._ctx.notify(acp.methods.agent.session.cancel, {
      sessionId: this.session.sessionId,
    });
  }

  /**
   * Close the current session cleanly via `session/close`.
   * Not all agents support this method — failures are non-fatal.
   */
  async closeSession(): Promise<void> {
    if (!this._ctx) return;
    if (!this.sessionId) return;
    try {
      await this._ctx.request(acp.methods.agent.session.close, {
        sessionId: this.sessionId,
      });
    } catch {
      // Agent doesn't support session/close — non-fatal, dispose instead
    }
  }

  /**
   * Delete a session from the agent's session list via `session/delete`.
   * Requires `sessionCapabilities.delete` capability.
   * @param sessionId - The session ID to delete.
   */
  async deleteSession(sessionId: string): Promise<void> {
    if (!this._ctx) throw new Error('ACP context not available');
    const caps = this.agentCapabilities;
    if (!caps?.sessionCapabilities?.delete) {
      throw new Error('Agent does not support session/delete');
    }
    await this._ctx.request(acp.methods.agent.session.delete, {
      sessionId,
    });
  }

  /**
   * Close the current session and create a new one with fresh context.
   * Attempts `session/close` before disposing (non-fatal if unsupported).
   * @returns The new session ID.
   */
  async newSession(): Promise<string> {
    if (!this._ctx) throw new Error('ACP context not available');
    const previous = this.session;
    const builder = this._ctx.buildSession(this._sessionParams({}) as NewSessionRequest);
    const session = await builder.start();
    // The new session is live — only now retire the old one. Closing and
    // disposing before creation succeeded left the client with a dead
    // session whenever session/new failed.
    await this.closeSession();
    if (previous && previous !== session) {
      try {
        previous.dispose();
      } catch {
        // session may already be disposed
      }
    }
    this.session = session;
    this.sessionId = session.sessionId;
    this.onSessionIdChange?.(session.sessionId);
    this.modes = session.modes;
    this.configOptions = session.newSessionResponse?.configOptions ?? null;
    if (this.initialSessionMode) {
      try {
        await this.setSessionMode(this.initialSessionMode);
      } catch (err) {
        log.warn(
          `⚠️ Failed to set initial session mode "${this.initialSessionMode}": ${(err as Error).message}`
        );
      }
    }
    return session.sessionId;
  }

  /**
   * List available sessions from the agent.
   * Requires `sessionCapabilities.list` capability.
   * @returns Array of session info objects.
   */
  async listSessions(): Promise<SessionInfo[]> {
    if (!this._ctx) throw new Error('ACP context not available');
    const caps = this.agentCapabilities;
    if (!caps?.sessionCapabilities?.list) {
      throw new Error('Agent does not support session/list');
    }
    const response = await this._ctx.request(acp.methods.agent.session.list, {});
    return (response as { sessions: SessionInfo[] }).sessions;
  }

  /**
   * Switch to an existing session by ID.
   * Uses `session/resume` if available, falls back to `session/load`.
   * @param sessionId - The session ID to switch to.
   * @returns The session ID (same as input).
   */
  async loadSession(sessionId: string): Promise<string> {
    if (!this._ctx) throw new Error('ACP context not available');
    const caps = this.agentCapabilities || {};
    const canResume = caps.sessionCapabilities?.resume !== undefined;
    const canLoad = caps.loadSession === true;
    if (!canResume && !canLoad) {
      throw new Error('Agent does not support session/resume or session/load');
    }

    const previous = this.session;
    const loadParams = this._sessionParams({ sessionId }) as
      | ResumeSessionRequest
      | LoadSessionRequest;

    let response: Partial<NewSessionResponse>;
    if (canResume) {
      response = await this._ctx.request(
        acp.methods.agent.session.resume,
        loadParams as ResumeSessionRequest
      );
    } else {
      response = await this._ctx.request(
        acp.methods.agent.session.load,
        loadParams as LoadSessionRequest
      );
    }

    const session = this._ctx.attachSession({
      sessionId,
      ...(response as Partial<NewSessionResponse>),
    } as NewSessionResponse);
    // Only dispose the old session after the switch actually succeeded —
    // a failed load must leave the active session untouched and usable.
    if (previous && previous !== session) {
      try {
        previous.dispose();
      } catch {
        // session may already be disposed
      }
    }
    this.session = session;
    this.sessionId = session.sessionId;
    this.onSessionIdChange?.(session.sessionId);
    this.modes = session.modes;
    this.configOptions = session.newSessionResponse?.configOptions ?? null;
    if (this.initialSessionMode) {
      try {
        await this.setSessionMode(this.initialSessionMode);
      } catch (err) {
        log.warn(
          `⚠️ Failed to set initial session mode "${this.initialSessionMode}": ${(err as Error).message}`
        );
      }
    }
    return session.sessionId;
  }

  /**
   * Set the current session mode via `session/set_mode`.
   * @param modeId - The mode ID to set (must be one of availableModes).
   * @returns void
   */
  async setSessionMode(modeId: string): Promise<void> {
    if (!this._ctx) throw new Error('ACP context not available');
    if (!this.sessionId) throw new Error('No active session');
    await this._ctx.request(acp.methods.agent.session.setMode, {
      sessionId: this.sessionId,
      modeId,
    } as SetSessionModeRequest);
    if (this.modes) {
      this.modes.currentModeId = modeId;
    }
  }

  /**
   * Set a session configuration option via `session/set_config_option`.
   * Select-type options take a value ID; boolean options take 'true'/'false'.
   * @param configId - The config option ID (e.g. "model").
   * @param value - The value ID, or 'true'/'false' for boolean options.
   * @returns The updated full set of config options.
   */
  async setConfigOption(configId: string, value: string): Promise<SessionConfigOption[]> {
    if (!this._ctx) throw new Error('ACP context not available');
    if (!this.sessionId) throw new Error('No active session');
    const option = this.configOptions?.find((o) => o.id === configId);
    const params: SetSessionConfigOptionRequest =
      option?.type === 'boolean'
        ? { sessionId: this.sessionId, configId, type: 'boolean', value: value === 'true' }
        : { sessionId: this.sessionId, configId, value };
    const response = (await this._ctx.request(
      acp.methods.agent.session.setConfigOption,
      params
    )) as SetSessionConfigOptionResponse;
    if (response.configOptions) {
      this.configOptions = response.configOptions;
    }
    return this.configOptions ?? [];
  }

  /**
   * Restart the agent process and re-initialize the protocol.
   * Resumes the current session if one exists (session/resume or
   * session/load), otherwise creates a fresh session.
   */
  /**
   * True when the agent child process is running right now. `session`
   * alone lies — it is never cleared when the process dies, which made
   * /health report a dead bridge as healthy.
   */
  agentAlive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  async restart(): Promise<void> {
    this.restartCount++;
    if (this.sessionId) this.resumeSessionId = this.sessionId;
    this._killed = true; // suppress onExit for the intentional kill
    // Terminate the whole process group and WAIT for it before
    // respawning — killing the shell wrapper alone orphans the agent,
    // and respawning early leaks two agents side by side.
    if (this.proc) await terminateProc(this.proc);
    if (this.session) {
      try {
        this.session.dispose();
      } catch {
        // session may already be disposed
      }
      this.session = null;
    }
    this.proc = null;
    this._ctx = null;
    this.agentInfo = null;
    this.modes = null;
    this.configOptions = null;
    this.availableCommands = null;
    this._started = false;
    this._killed = false;
    try {
      await this.start();
    } catch (err) {
      if (!this.resumeSessionId) throw err;
      // Resume failed (session gone or agent can't load it) — start fresh
      log.warn(
        `⚠️ Could not resume session ${this.resumeSessionId}: ${(err as Error).message}. Starting a new session.`
      );
      this.resumeSessionId = null;
      this.sessionId = null;
      // Spawned before connect failed — kill it if present
      if (this.proc) await terminateProc(this.proc);
      this.proc = null;
      this._started = false;
      this._killed = false;
      await this.start();
    }
  }

  async kill(): Promise<void> {
    if (this._killed) return;
    this._killed = true;
    if (this.session) this.session.dispose();
    if (this._disconnect) this._disconnect();
    if (this.proc) await terminateProc(this.proc);
  }
}
