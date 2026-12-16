import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EnqueueFn,
  GetHealthFn,
  HttpServerOptions,
  HttpServer as HttpServerType,
} from '../src/http';

const { HttpServer } = await import('../src/http.ts');

type TestableHttpServer = HttpServerType & {
  _server: Server | null;
  _requestTimes: number[];
};

function createServer(overrides: Partial<HttpServerOptions> = {}) {
  const enqueue = vi.fn();
  const getHealth = vi.fn(() => ({ status: 'ok', agent: true, session: 'test-session' }));
  const server = new HttpServer({
    enabled: true,
    port: 0,
    enqueue: enqueue as unknown as EnqueueFn,
    getHealth: getHealth as unknown as GetHealthFn,
    // Deterministic public DNS for callbackUrl hostnames (no network).
    callbackLookup: async () => ['93.184.216.34'],
    ...overrides,
  });
  return { server: server as unknown as TestableHttpServer, enqueue, getHealth };
}

async function fetchServer(
  server: TestableHttpServer,
  method: string,
  path: string,
  body: string | Record<string, unknown> | null = null,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: unknown; raw: string; headers: Headers }> {
  const port = server._server?.address()?.port;
  if (!port) throw new Error('server not started');
  const url = `http://localhost:${port}${path}`;
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
  };
  if (body !== null) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, raw: text, headers: res.headers };
}

describe('HttpServer security tests', () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup) fn();
    cleanup.length = 0;
  });

  // Auth bypass attempts

  it('rejects lowercase bearer scheme', async () => {
    const { server, enqueue } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: 'bearer my-secret',
      }
    );
    expect(res.status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects Basic auth scheme even with correct token', async () => {
    const { server } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: 'Basic my-secret',
      }
    );
    expect(res.status).toBe(401);
  });

  it('rejects empty bearer token', async () => {
    const { server } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: 'Bearer ',
      }
    );
    expect(res.status).toBe(401);
  });

  it('rejects token with extra spaces', async () => {
    const { server } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: 'Bearer  my-secret',
      }
    );
    expect(res.status).toBe(401);
  });

  it('accepts token with special characters', async () => {
    const token = 'my-secret!@#$%^&*()_+-=';
    const { server, enqueue } = createServer({ authToken: token });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: `Bearer ${token}`,
      }
    );
    expect(res.status).toBe(200);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('rejects very long token (DoS attempt)', async () => {
    const { server, enqueue } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const longToken = 'x'.repeat(100000);
    const res = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      {
        Authorization: `Bearer ${longToken}`,
      }
    );
    // Node may reject with 431 (header too large) or our code with 401
    expect([401, 431]).toContain(res.status);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Path traversal

  it('rejects path traversal in URL', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt/../../../etc/passwd');
    expect(res.status).toBe(404);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('handles URL-encoded query params', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt?from=boss%40company.com', {
      text: 'hi',
    });
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toContain('boss@company.com');
  });

  it('handles empty query param values', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt?origin=&from=boss', {
      text: 'hi',
    });
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toContain('origin=');
    expect(enqueue.mock.calls[0][0]).toContain('from=boss');
  });

  it('handles many query params', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const params = 'a=1&b=2&c=3&d=4&e=5&f=6&g=7&h=8&i=9&j=10';
    const res = await fetchServer(server, 'POST', `/prompt?${params}`, { text: 'hi' });
    expect(res.status).toBe(200);
    const prompt = enqueue.mock.calls[0][0];
    expect(prompt).toContain('a=1');
    expect(prompt).toContain('j=10');
  });

  // Body edge cases

  it('handles body with unicode', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', { text: 'hola 🇦🇷 café naïve' });
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toContain('🇦🇷');
  });

  it('handles JSON array body as raw prompt', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', '[1, 2, 3]');
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toBe('[1, 2, 3]');
  });

  it('handles JSON string body as raw prompt', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', '"just a string"');
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toBe('"just a string"');
  });

  it('handles JSON number body as raw prompt', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', '42');
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toBe('42');
  });

  it('handles JSON null body as raw prompt', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', 'null');
    // null is valid JSON but trim() is "null" which is not empty
    expect(res.status).toBe(200);
  });

  it('handles body with newlines', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', { text: 'line1\nline2\nline3' });
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toContain('line1\nline2');
  });

  // Rate limit edge cases

  it('rate limit counts all requests including /health', async () => {
    const { server } = createServer({ rateLimit: 3 });
    await server.start();
    cleanup.push(() => server.stop());
    // 2 health checks + 1 prompt = 3 requests
    await fetchServer(server, 'GET', '/health');
    await fetchServer(server, 'GET', '/health');
    const res = await fetchServer(server, 'POST', '/prompt', { text: 'hi' });
    expect(res.status).toBe(200);
    // 4th request should be rate limited
    const res2 = await fetchServer(server, 'GET', '/health');
    expect(res2.status).toBe(429);
  });

  it('rate limit resets after entries expire', async () => {
    const { server } = createServer({ rateLimit: 2 });
    await server.start();
    cleanup.push(() => server.stop());
    // Use 2 requests
    await fetchServer(server, 'POST', '/prompt', { text: 'msg1' });
    await fetchServer(server, 'POST', '/prompt', { text: 'msg2' });
    // 3rd should fail
    const blocked = await fetchServer(server, 'POST', '/prompt', { text: 'msg3' });
    expect(blocked.status).toBe(429);
    // Manually expire entries (simulates time passing)
    server._requestTimes = [];
    // Should work again
    const res = await fetchServer(server, 'POST', '/prompt', { text: 'msg4' });
    expect(res.status).toBe(200);
  });

  it('rate limit does not count unauthorized requests', async () => {
    const { server, enqueue } = createServer({ rateLimit: 2, authToken: 'secret' });
    await server.start();
    cleanup.push(() => server.stop());
    // Unauthorized requests are rejected before consuming rate-limit budget.
    for (let i = 0; i < 5; i++) {
      const res = await fetchServer(server, 'POST', '/prompt', { text: 'hi' });
      expect(res.status).toBe(401);
    }
    // Authorized requests still get the full budget.
    const ok1 = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      { Authorization: 'Bearer secret' }
    );
    expect(ok1.status).toBe(200);
    const ok2 = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      { Authorization: 'Bearer secret' }
    );
    expect(ok2.status).toBe(200);
    const blocked = await fetchServer(
      server,
      'POST',
      '/prompt',
      { text: 'hi' },
      { Authorization: 'Bearer secret' }
    );
    expect(blocked.status).toBe(429);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  // Integration: combined features

  it('auth + query params + forward headers all work together', async () => {
    const { server, enqueue } = createServer({
      authToken: 'my-secret',
      forwardHeaders: true,
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(
      server,
      'POST',
      '/prompt?origin=outlook&priority=high',
      { text: 'urgent email' },
      {
        Authorization: 'Bearer my-secret',
        'X-Webhook-Id': 'wh-123',
        'X-Custom': 'val',
      }
    );
    expect(res.status).toBe(200);
    const prompt = enqueue.mock.calls[0][0];
    // Query params in context
    expect(prompt).toContain('origin=outlook');
    expect(prompt).toContain('priority=high');
    // Body text
    expect(prompt).toContain('urgent email');
    // Custom headers forwarded
    expect(prompt).toContain('x-webhook-id');
    expect(prompt).toContain('wh-123');
    // Authorization NOT forwarded
    expect(prompt).not.toContain('my-secret');
    expect(prompt).not.toContain('Bearer');
  });

  it('raw body + query params + auth all work together', async () => {
    const { server, enqueue } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const rawPayload = JSON.stringify({
      from: 'boss@company.com',
      subject: 'URGENT',
      body: 'need report ASAP',
    });
    const res = await fetchServer(server, 'POST', '/prompt?source=outlook&type=email', rawPayload, {
      Authorization: 'Bearer my-secret',
    });
    expect(res.status).toBe(200);
    const prompt = enqueue.mock.calls[0][0];
    expect(prompt).toContain('source=outlook');
    expect(prompt).toContain('type=email');
    expect(prompt).toContain('boss@company.com');
    expect(prompt).toContain('URGENT');
  });

  // Content-Type edge cases

  it('handles text/plain content type', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const port = server._server?.address()?.port;
    const res = await fetch(`http://localhost:${port}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'plain text message',
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(enqueue.mock.calls[0][0]).toBe('plain text message');
  });

  it('handles no content type', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const port = server._server?.address()?.port;
    const res = await fetch(`http://localhost:${port}/prompt`, {
      method: 'POST',
      body: 'no content type body',
    });
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0][0]).toBe('no content type body');
  });

  // HTTP method edge cases

  it('GET /prompt returns 404 (not 405)', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'GET', '/prompt');
    expect(res.status).toBe(404);
  });

  it('PUT /prompt returns 404', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const port = server._server?.address()?.port;
    const res = await fetch(`http://localhost:${port}/prompt`, {
      method: 'PUT',
      body: '{"text":"hi"}',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(404);
  });

  it('DELETE /prompt returns 404', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const port = server._server?.address()?.port;
    const res = await fetch(`http://localhost:${port}/prompt`, { method: 'DELETE' });
    expect(res.status).toBe(404);
  });

  // /prompt with subpath

  it('POST /prompt/extra returns 404', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt/extra', { text: 'hi' });
    expect(res.status).toBe(404);
  });

  // /health with auth

  it('GET /health with correct auth returns 200', async () => {
    const { server } = createServer({ authToken: 'my-secret' });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'GET', '/health', null, {
      Authorization: 'Bearer my-secret',
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  // Response format

  it('all responses are JSON', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'GET', '/health');
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('error responses include error field', async () => {
    const { server } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'GET', '/unknown');
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
  });

  // callbackUrl validation (SSRF guard)

  it('rejects callbackUrl pointing to loopback', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'http://127.0.0.1:9999/hook',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('callbackUrl rejected');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects callbackUrl to localhost and 127.x', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    for (const host of ['localhost', '127.0.0.1', '127.5.5.5', '[::1]']) {
      const res = await fetchServer(server, 'POST', '/prompt', {
        text: 'hi',
        callbackUrl: `http://${host}:9999/hook`,
      });
      expect(res.status, host).toBe(400);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects malformed and non-http callbackUrl schemes', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res1 = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'not a url',
    });
    expect(res1.status).toBe(400);
    const res2 = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'ftp://example.com/hook',
    });
    expect(res2.status).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('allows callbackUrl to public hosts and rejects loopback only when not listed', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://example.com/hook',
    });
    expect(res.status).toBe(200);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('allows callbackUrl when the host is listed in callbackAllow', async () => {
    const { server, enqueue } = createServer({
      callbackAllow: ['127.0.0.1'],
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'http://127.0.0.1:9999/hook',
    });
    expect(res.status).toBe(200);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('callbackAllow matching is case-insensitive and ignores trailing dots', async () => {
    const { server, enqueue } = createServer({
      callbackAllow: ['Example.COM'],
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://example.com./hook',
    });
    expect(res.status).toBe(200);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('rejects callbackUrl to private, link-local, reserved and IPv6 special addresses', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const urls = [
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.1/hook',
      'http://172.16.5.4/hook',
      'http://192.168.1.1/hook',
      'http://100.64.0.1/hook',
      'http://0.0.0.0/hook',
      'http://[::]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::ffff:10.0.0.1]/hook',
      'http://[fc00::1]/hook',
      'http://[fe80::1]/hook',
      'http://[2001:db8::1]/hook',
      'http://[64:ff9b::7f00:1]/hook',
      // Non-canonical IPv4 forms normalized by URL to 127.0.0.1
      'http://2130706433/hook',
      'http://0x7f000001/hook',
      'http://127.1/hook',
    ];
    for (const callbackUrl of urls) {
      const res = await fetchServer(server, 'POST', '/prompt', { text: 'hi', callbackUrl });
      expect(res.status, callbackUrl).toBe(400);
      expect(res.body.error, callbackUrl).toBe('callbackUrl rejected');
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects localhost aliases and subdomains', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    for (const host of ['localhost.', 'foo.localhost', 'a.b.localhost']) {
      const res = await fetchServer(server, 'POST', '/prompt', {
        text: 'hi',
        callbackUrl: `http://${host}:9999/hook`,
      });
      expect(res.status, host).toBe(400);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects callbackUrl hostnames that resolve to private addresses', async () => {
    for (const addresses of [['10.0.0.7'], ['93.184.216.34', '127.0.0.1'], ['::1']]) {
      const { server, enqueue } = createServer({
        callbackLookup: async () => addresses,
      });
      await server.start();
      cleanup.push(() => server.stop());
      const res = await fetchServer(server, 'POST', '/prompt', {
        text: 'hi',
        callbackUrl: 'https://internal.example/hook',
      });
      expect(res.status, addresses.join(',')).toBe(400);
      expect(enqueue).not.toHaveBeenCalled();
    }
  });

  it('rejects callbackUrl hostnames when DNS resolution fails', async () => {
    const { server, enqueue } = createServer({
      callbackLookup: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://missing.example/hook',
    });
    expect(res.status).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('resolves normalized hostnames and allows hostnames resolving to public IPs', async () => {
    const lookup = vi.fn(async () => ['93.184.216.34']);
    const { server, enqueue } = createServer({ callbackLookup: lookup });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://Example.COM./hook',
    });
    expect(res.status).toBe(200);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledWith('example.com');
  });

  it('callback fetch uses manual redirects and a timeout', async () => {
    const { server, enqueue } = createServer();
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://example.com/hook',
    });
    expect(res.status).toBe(200);
    const onComplete = enqueue.mock.calls[0][3] as (response: string, error?: string) => void;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
    try {
      onComplete('agent response');
      await vi.waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://example.com/hook',
          expect.objectContaining({
            method: 'POST',
            redirect: 'manual',
            signal: expect.any(AbortSignal),
          })
        )
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('revalidates the callbackUrl destination before delivering (DNS rebinding)', async () => {
    const answers = [['93.184.216.34'], ['127.0.0.1']];
    let calls = 0;
    const { server, enqueue } = createServer({
      callbackLookup: async () => answers[Math.min(calls++, answers.length - 1)],
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', {
      text: 'hi',
      callbackUrl: 'https://rebind.example/hook',
    });
    expect(res.status).toBe(200);
    const onComplete = enqueue.mock.calls[0][3] as (response: string, error?: string) => void;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));
    try {
      onComplete('agent response');
      await vi.waitFor(() => expect(calls).toBe(2));
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns a generic error when prompt handling fails internally', async () => {
    const { server, enqueue } = createServer();
    enqueue.mockImplementation(() => {
      throw new Error('secret internals: db password hunter2');
    });
    await server.start();
    cleanup.push(() => server.stop());
    const res = await fetchServer(server, 'POST', '/prompt', { text: 'hi' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('internal error');
    expect(res.raw).not.toContain('hunter2');
  });
});
