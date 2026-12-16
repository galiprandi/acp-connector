import { timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { log } from './logger.js';

/**
 * True when `host` is a loopback address (IPv4 127.0.0.0/8, IPv6 `::1`,
 * or the name `localhost`). IPv6 literals may carry brackets.
 */
export function isLoopbackHost(host: string): boolean {
  const bare = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return bare === '::1' || bare === 'localhost' || bare.startsWith('127.');
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.+$/, '');
}

function parseIPv4(input: string): number[] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIPv6(input: string): number[] | null {
  let host = input.toLowerCase().split('%')[0];
  // Embedded dotted-quad tail (e.g. ::ffff:127.0.0.1) -> two hextets.
  const tailStart = host.lastIndexOf(':');
  if (tailStart !== -1 && host.slice(tailStart + 1).includes('.')) {
    const ipv4 = parseIPv4(host.slice(tailStart + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    host = `${host.slice(0, tailStart + 1)}${hi}:${lo}`;
  }
  const parseHextet = (part: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    return Number.parseInt(part, 16);
  };
  let hextets: Array<number | null>;
  const doubleColon = host.indexOf('::');
  if (doubleColon !== -1) {
    if (host.indexOf('::', doubleColon + 2) !== -1) return null;
    const left = host.slice(0, doubleColon);
    const right = host.slice(doubleColon + 2);
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    hextets = [
      ...head.map(parseHextet),
      ...Array.from({ length: missing }, () => 0),
      ...tail.map(parseHextet),
    ];
  } else {
    const parts = host.split(':');
    if (parts.length !== 8) return null;
    hextets = parts.map(parseHextet);
  }
  if (hextets.some((h) => h === null)) return null;
  return hextets as number[];
}

function isBlockedIPv4(p: number[]): boolean {
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (192 === a && b === 168) return true; // private 192.168/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return false;
}

function isBlockedIPv6(h: number[]): boolean {
  // ::, ::1 and IPv4-compatible ::a.b.c.d
  if (h.slice(0, 5).every((x) => x === 0)) {
    if (h[5] === 0xffff) {
      return isBlockedIPv4([h[6] >> 8, h[6] & 0xff, h[7] >> 8, h[7] & 0xff]);
    }
    return true;
  }
  // IPv4-translated ::ffff:0:a.b.c.d
  if (h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0) return true;
  if ((h[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo
  if (h[0] === 0x2002) return true; // 6to4
  if (h[0] === 0x0064 && h[1] === 0xff9b) return true; // NAT64 64:ff9b::/96
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard 100::/64
  return false;
}

/** True for non-global/private/reserved IPv4 and IPv6 literals. */
function isBlockedIp(host: string): boolean {
  const bare = host.split('%')[0].toLowerCase();
  const version = isIP(bare);
  if (version === 4) {
    const parsed = parseIPv4(bare);
    return parsed === null || isBlockedIPv4(parsed);
  }
  if (version === 6) {
    const parsed = parseIPv6(bare);
    return parsed === null || isBlockedIPv6(parsed);
  }
  return false;
}

function isBlockedHostname(host: string): boolean {
  const bare = normalizeHost(host);
  return bare === 'localhost' || bare.endsWith('.localhost');
}

async function defaultCallbackLookup(hostname: string): Promise<string[]> {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((e) => e.address);
}

const DEFAULT_MAX_BODY = 1024 * 1024; // 1MB
const DEFAULT_RATE_LIMIT = 60; // requests per minute

/**
 * Health object returned by the `getHealth` callback.
 */
export interface HealthStatus {
  status: string;
  [key: string]: unknown;
}

/**
 * Callback invoked when the agent finishes processing a prompt.
 * @param response - The agent's final response text (empty if error).
 * @param error - Error message if the prompt failed, undefined otherwise.
 */
export type OnCompleteFn = (response: string, error?: string) => void;

/**
 * Enqueue callback signature: `(text, chatId?, blocks?, onComplete?) => void`.
 */
export type EnqueueFn = (
  text: string,
  chatId?: number,
  blocks?: ContentBlock[],
  onComplete?: OnCompleteFn,
  onChunk?: (chunk: string) => void
) => void;

/**
 * Health callback signature: `() => HealthStatus`.
 */
export type GetHealthFn = () => HealthStatus;

/**
 * Options for constructing an {@link HttpServer}.
 */
export interface HttpServerOptions {
  /** Whether the server is enabled. */
  enabled?: boolean;
  /** Bind address (default 127.0.0.1). */
  host?: string;
  /** Port to listen on. */
  port?: number;
  /** Bearer token for auth. */
  authToken?: string | null;
  /** Forward headers to agent (Authorization always stripped). */
  forwardHeaders?: boolean;
  /** Max body size in bytes. */
  maxBodySize?: number;
  /** Max requests per minute. */
  rateLimit?: number;
  /**
   * Hostnames accepted as `callbackUrl` targets beyond public ones —
   * loopback/private hosts are rejected by default (SSRF guard).
   */
  callbackAllow?: string[];
  /** Injectable DNS resolver for callbackUrl hostnames (tests/offline). */
  callbackLookup?: (hostname: string) => Promise<string[]>;
  /** `(text, chatId?) => void` — enqueue a prompt. */
  enqueue: EnqueueFn;
  /** `() => HealthStatus` — provide health info. */
  getHealth?: GetHealthFn | null;
}

/**
 * Optional HTTP server for external prompt injection and health checks.
 *
 * Security:
 * - Defaults to 127.0.0.1 (localhost only)
 * - Optional bearer token auth
 * - Authorization header is never forwarded to the agent
 * - Body size limit (default 1MB)
 * - Rate limit (default 60 req/min)
 */
export class HttpServer {
  enabled: boolean;
  host: string;
  port: number;
  authToken: string | null;
  forwardHeaders: boolean;
  maxBodySize: number;
  rateLimit: number;
  callbackAllow: string[];
  callbackLookup: (hostname: string) => Promise<string[]>;
  enqueue: EnqueueFn;
  getHealth: GetHealthFn;
  private _server: Server | null = null;
  private _requestTimes: number[] = [];

  /**
   * @param opts Constructor options. See {@link HttpServerOptions}.
   */
  constructor({
    enabled = false,
    host = '127.0.0.1',
    port = 7780,
    authToken = null,
    forwardHeaders = false,
    maxBodySize = DEFAULT_MAX_BODY,
    rateLimit = DEFAULT_RATE_LIMIT,
    callbackAllow = [],
    callbackLookup = defaultCallbackLookup,
    enqueue,
    getHealth = null,
  }: HttpServerOptions) {
    this.enabled = enabled;
    this.host = host;
    this.port = port;
    this.authToken = authToken;
    this.forwardHeaders = forwardHeaders;
    this.maxBodySize = maxBodySize;
    this.rateLimit = rateLimit;
    this.callbackAllow = callbackAllow;
    this.callbackLookup = callbackLookup;
    this.enqueue = enqueue;
    this.getHealth = getHealth || (() => ({ status: 'ok' }));
  }

  start(): Promise<void> {
    if (!this.enabled) return Promise.resolve();

    this._server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('Content-Type', 'application/json');

      try {
        // Auth check first — unauthorized requests must not consume the
        // rate-limit budget (otherwise anyone can lock out the operator).
        // Fail closed: with no token configured, the compare accepts
        // unauthenticated local clients (deprecated loopback setup,
        // warned about at startup); with a token, every request is verified.
        if (!this._checkAuth(req)) {
          res.writeHead(401);
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        // Rate limit check (global bucket, includes /health)
        if (this._isRateLimited()) {
          res.writeHead(429);
          res.end(JSON.stringify({ error: 'rate limit exceeded' }));
          return;
        }

        const parsedUrl = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);

        if (req.method === 'GET' && parsedUrl.pathname === '/health') {
          const health = this.getHealth() as { status?: string; agent?: boolean };
          // 503 = intervention plausibly needed: persistent failure
          // ('error') or a dead agent. Self-healing degradation (polling
          // retry backoff) stays 200 — restarting the pod mid-backoff is
          // what causes 409 polling races in the first place, and the
          // supervisor recovers on its own. Watchdogs parsing the JSON
          // body still see the degraded status either way.
          const unhealthy = health.status === 'error' || health.agent === false;
          res.writeHead(unhealthy ? 503 : 200);
          res.end(JSON.stringify(health));
          return;
        }

        if (req.method === 'POST' && parsedUrl.pathname === '/prompt') {
          await this._handlePrompt(req, res, parsedUrl);
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
      } catch (err) {
        log.error(`HTTP request failed: ${(err as Error).message}`);
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'internal error' }));
      }
    });

    return new Promise<void>((resolve) => {
      this._server?.listen(this.port, this.host, () => {
        const addr = this._server?.address();
        const actualPort =
          (addr && typeof addr === 'object' && 'port' in addr ? addr.port : null) ?? this.port;
        log.info(`🌐 HTTP server on ${this.host}:${actualPort}`);
        resolve();
      });
    });
  }

  async _handlePrompt(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      // Check Content-Length before reading
      const contentLength = parseInt(req.headers['content-length'] || '0', 10);
      if (contentLength > this.maxBodySize) {
        res.writeHead(413);
        res.end(JSON.stringify({ error: 'body too large' }));
        return;
      }

      const body = await this._readBody(req);
      if (body.trim() === '') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'empty request body' }));
        return;
      }

      // Try to parse as JSON for backward compat (text + chatId + files fields)
      let promptText = body;
      let chatId: number | undefined;
      let blocks: ContentBlock[] | undefined;
      let callbackUrl: string | undefined;

      try {
        const data = JSON.parse(body) as {
          text?: string;
          chatId?: number | string;
          callbackUrl?: string;
          callback_url?: string;
          files?: Array<{ data: string; mimeType: string; filename?: string }>;
        };
        if (typeof data.text === 'string') {
          promptText = data.text;
          chatId = typeof data.chatId === 'number' ? data.chatId : undefined;
          callbackUrl = data.callbackUrl || data.callback_url;

          // Build ContentBlocks from files
          if (data.files && Array.isArray(data.files) && data.files.length > 0) {
            const fileBlocks: ContentBlock[] = [];
            for (const file of data.files) {
              if (!file.data || !file.mimeType) continue;
              if (file.mimeType.startsWith('image/')) {
                fileBlocks.push({
                  type: 'image',
                  data: file.data,
                  mimeType: file.mimeType,
                  // biome-ignore lint/suspicious/noExplicitAny: ContentBlock union type narrowing
                } as any);
              } else {
                fileBlocks.push({
                  type: 'resource_link',
                  uri: `data:${file.mimeType};base64,${file.data}`,
                  name: file.filename || 'file',
                  mimeType: file.mimeType,
                  // biome-ignore lint/suspicious/noExplicitAny: ContentBlock union type narrowing
                } as any);
              }
            }
            if (fileBlocks.length > 0) {
              blocks = fileBlocks;
              // Add text as last block
              if (promptText.trim()) {
                blocks.push({ type: 'text', text: promptText } as ContentBlock);
              }
            }
          }
        }
      } catch {
        // Not JSON — use raw body as prompt
      }

      // SSRF guard: reject callbackUrl targets that are not well-formed
      // http(s) URLs or that point at loopback/private/reserved addresses
      // (including hostnames resolving to them).
      if (callbackUrl && !(await this._isCallbackAllowedAsync(callbackUrl))) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'callbackUrl rejected' }));
        return;
      }

      if (promptText.trim() === '' && (!blocks || blocks.length === 0)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'empty prompt' }));
        return;
      }

      // Build prompt with query params as context
      const params = url.searchParams;
      const paramEntries = [...params.entries()];

      let fullPrompt = promptText;
      if (paramEntries.length > 0) {
        const context = paramEntries.map(([k, v]) => `${k}=${v}`).join(', ');
        fullPrompt = `[${context}] ${promptText}`;
      }

      // Forward headers if enabled (Authorization always stripped)
      if (this.forwardHeaders) {
        const headers = { ...req.headers };
        delete headers.authorization;
        delete headers['content-length'];
        delete headers['content-type'];
        delete headers.host;
        const headerStr = JSON.stringify(headers);
        if (headerStr !== '{}') {
          fullPrompt = `${fullPrompt}\nheaders: ${headerStr}`;
        }
      }

      // Build onComplete callback if callbackUrl provided
      let onComplete: OnCompleteFn | undefined;
      if (callbackUrl) {
        const target = callbackUrl;
        onComplete = (response: string, error?: string) => {
          void (async () => {
            // Revalidate right before delivery: the hostname may have been
            // re-pointed at a private address since the request was accepted
            // (DNS rebinding).
            if (!(await this._isCallbackAllowedAsync(target))) {
              log.warn('Webhook callback skipped: callbackUrl no longer allowed');
              return;
            }
            try {
              await fetch(target, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ response, error: error || null }),
                redirect: 'manual',
                signal: AbortSignal.timeout(10_000),
              });
            } catch (err) {
              log.error(`Webhook callback failed: ${(err as Error).message}`);
            }
          })();
        };
      }

      this.enqueue(fullPrompt, chatId, blocks, onComplete);
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      if ((err as Error).message === 'body too large') {
        res.writeHead(413);
        res.end(JSON.stringify({ error: 'body too large' }));
        return;
      }
      log.error(`HTTP /prompt failed: ${(err as Error).message}`);
      res.writeHead(500);
      res.end(JSON.stringify({ error: 'internal error' }));
    }
  }

  _checkAuth(req: IncomingMessage): boolean {
    if (!this.authToken) return true;
    const auth = req.headers.authorization ?? '';
    const expected = `Bearer ${this.authToken}`;
    const a = Buffer.from(auth);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  _parseCallbackUrl(callbackUrl: string): URL | null {
    let url: URL;
    try {
      url = new URL(callbackUrl);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  }

  _isCallbackAllowlisted(host: string): boolean {
    const normalized = normalizeHost(host);
    return this.callbackAllow.some((h) => normalizeHost(h) === normalized);
  }

  /**
   * Synchronous SSRF guard for `callbackUrl`: validates scheme/syntax,
   * hostname shape, literal IP ranges and the allowlist. Hostnames that
   * need DNS resolution are checked in `_isCallbackAllowedAsync`.
   */
  _isCallbackAllowed(callbackUrl: string): boolean {
    const url = this._parseCallbackUrl(callbackUrl);
    if (!url) return false;
    const host = normalizeHost(url.hostname);
    if (this._isCallbackAllowlisted(host)) return true;
    if (isBlockedHostname(host)) return false;
    if (isIP(host) !== 0) return !isBlockedIp(host);
    return true;
  }

  /**
   * Full SSRF guard: runs the synchronous checks, then resolves hostnames
   * and rejects when any resolved address is loopback/private/reserved or
   * DNS fails. `callbackAllow` entries bypass DNS checks by design.
   */
  async _isCallbackAllowedAsync(callbackUrl: string): Promise<boolean> {
    const url = this._parseCallbackUrl(callbackUrl);
    if (!url) return false;
    const host = normalizeHost(url.hostname);
    if (this._isCallbackAllowlisted(host)) return true;
    if (isBlockedHostname(host)) return false;
    if (isIP(host) !== 0) return !isBlockedIp(host);
    let addresses: string[];
    try {
      addresses = await this.callbackLookup(host);
    } catch {
      return false;
    }
    if (!Array.isArray(addresses) || addresses.length === 0) return false;
    return addresses.every((addr) => {
      const bare = normalizeHost(addr).split('%')[0];
      return isIP(bare) !== 0 && !isBlockedIp(bare);
    });
  }

  _isRateLimited(): boolean {
    const now = Date.now();
    const oneMinuteAgo = now - 60000;

    // Clean old entries
    this._requestTimes = this._requestTimes.filter((t) => t > oneMinuteAgo);

    if (this._requestTimes.length >= this.rateLimit) {
      return true;
    }

    this._requestTimes.push(now);
    return false;
  }

  _readBody(req: IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let data = '';
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.maxBodySize) {
          tooLarge = true;
          // Drain instead of destroying so the 413 response can be written.
          req.removeAllListeners('data');
          req.resume();
          reject(new Error('body too large'));
          return;
        }
        data += chunk;
      });
      req.on('end', () => {
        if (!tooLarge) resolve(data);
      });
      req.on('error', reject);
    });
  }

  stop(): void {
    if (this._server) {
      this._server.close();
      this._server = null;
    }
  }
}
