import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpClient } from '../../../src/acp-client.js';
import { type AgentSpec, selectedAgents } from './agents.js';
import { type AgentRuntime, bootAgent, CHAT_ID, MatrixBot, shutdownAgent } from './harness.js';

/**
 * E2E agent matrix — runs the real bridge command surface against real
 * ACP agents. Opt-in only (never part of `pnpm test`):
 *
 *   pnpm test:matrix                          # all detected agents
 *   ACP_MATRIX_AGENTS=devin,opencode pnpm test:matrix
 *
 * Agents that fail to boot are reported as skipped; agents whose LLM
 * credentials are missing run every check except prompt round-trips
 * (e.g. dsh acp without its OpenRouter/DeepSeek credential patch).
 */

const RUN = process.env.ACP_MATRIX === '1' || process.env.ACP_MATRIX === 'true';
const agents = selectedAgents();
const cwd = mkdtempSync(join(tmpdir(), 'acp-matrix-cwd-'));

interface Cell {
  spec: AgentSpec;
  rt: AgentRuntime | null;
  bootError?: string;
}

const cells = new Map<string, Cell>();

async function setup() {
  for (const spec of agents) {
    const rt = await bootAgent(spec.agentCmd, cwd);
    cells.set(spec.id, rt ? { spec, rt } : { spec, rt: null, bootError: 'agent failed to start' });
    console.log(
      `[matrix] ${spec.id}: ${rt ? `up (prompt=${rt.promptCapable ? 'yes' : 'NO — creds?'})` : 'UNAVAILABLE'}`
    );
  }
}

function cell(id: string): Cell {
  const c = cells.get(id);
  if (!c) throw new Error(`unknown agent ${id}`);
  return c;
}

describe.skipIf(!RUN)('e2e agent matrix', () => {
  beforeAll(setup, 600_000);
  afterAll(() => {
    for (const c of cells.values()) {
      if (c.rt) shutdownAgent(c.rt);
    }
    rmSync(cwd, { recursive: true, force: true });
  }, 120_000);

  for (const spec of agents) {
    describe(spec.id, () => {
      it('boots with an ACP session and reports its id', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        expect(c.rt.sessionId).toBeTruthy();
        expect(c.rt.acp.sessionId).toBe(c.rt.sessionId);
      });

      it('answers a trivial prompt', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        if (!c.rt.promptCapable) return ctx.skip();
        const res = await c.rt.bot.prompt('Reply with exactly: MATRIX_OK', 90_000);
        expect(res).toContain('MATRIX_OK');
      }, 120_000);

      it('/sessions lists and /sessions <n> resolves against the cached list', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const list = await c.rt.bot.cmd('/sessions');
        const text = list.map((m) => m.text ?? '').join('\n');
        // Either a numbered list or a graceful capability message.
        expect(text).toMatch(/Sessions \(|No sessions|Cannot list sessions/);
        // Numeric ref resolves against the cached list — success or a
        // graceful resolution error, never a crash.
        const out = await c.rt.bot.cmd('/sessions 1');
        expect(out.map((m) => m.text ?? '').join('\n').length).toBeGreaterThan(0);
      }, 120_000);

      it('/sessions new starts a fresh session', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const before = c.rt.acp.sessionId;
        const fresh = await c.rt.bot.cmd('/sessions new');
        const freshText = fresh.map((m) => m.text ?? '').join('\n');
        expect(freshText).toMatch(/new session|Session|started/i);
        expect(c.rt.acp.sessionId).toBeTruthy();
        expect(c.rt.acp.sessionId).not.toBe(before);
      }, 120_000);

      it('/settings lists options and /settings <id> shows detail', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const list = await c.rt.bot.cmd('/settings');
        const text = list.map((m) => m.text ?? '').join('\n');
        if (c.rt.configOptionIds.length === 0) {
          expect(text).toContain('No config options');
          return;
        }
        expect(text).toContain('⚙️ Config');
        for (const id of c.rt.configOptionIds) {
          expect(text).toContain(`\`${id}\``);
        }
        const detail = await c.rt.bot.cmd(`/settings ${c.rt.configOptionIds[0]}`);
        const detailText = detail.map((m) => m.text ?? '').join('\n');
        expect(detailText.length).toBeGreaterThan(0);
      }, 60_000);

      it('/settings mode resolves per capability profile', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/settings mode');
        const text = out.map((m) => m.text ?? '').join('\n');
        if (c.rt.modeOptionKind === 'none') {
          expect(text).toContain('Unknown option');
        } else {
          // Real config option or synthetic — either way `mode` must resolve.
          expect(text).not.toContain('Unknown option');
          expect(text.length).toBeGreaterThan(0);
        }
      }, 60_000);

      it('/time shows host, config and UTC clocks', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/time');
        const text = out.map((m) => m.text ?? '').join('\n');
        expect(text).toContain('Host ·');
        expect(text).toContain('UTC ·');
      });

      it('/status reports the monitoring layout', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/status');
        const text = out.map((m) => m.text ?? '').join('\n');
        // bridge version + uptime, state right below, then the
        // model/agent/memory/session lines of the monitoring layout
        expect(text).toMatch(/📊 acp-connector v\d+\.\d+\.\d+ · up /);
        expect(text).toMatch(/[🟢🔴] (idle|busy)/u);
        expect(text).toMatch(/[🧠🧭💭]/u);
        expect(text).toContain('🤖');
        expect(text).toContain('ACP v1');
        expect(text).toMatch(/💾 heap \d+MB \/ rss \d+MB · restarts \d+/);
        expect(text).toContain('💬');
      });

      it('/queue lists the pending queue', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/queue');
        const text = out.map((m) => m.text ?? '').join('\n');
        expect(text.length).toBeGreaterThan(0);
      });

      it('/stop with nothing running reports idle', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/stop');
        const text = out.map((m) => m.text ?? '').join('\n');
        expect(text).toContain('Nothing to stop');
      });

      it('/stop during a long prompt cancels and the bot recovers', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        if (!c.rt.promptCapable) return ctx.skip();
        const bot = c.rt.bot;
        bot.drain();
        // A prompt long enough to still be running when /stop arrives.
        const pending = bot
          .prompt('Count from 1 to 500, one number per line, no commentary', 120_000)
          .catch(() => 'cancelled');
        for (let i = 0; i < 200 && !bot.busy; i++) await new Promise((r) => setTimeout(r, 100));
        expect(bot.busy).toBe(true);

        // Queue a second prompt behind the running turn — /stop must cancel
        // it and resolve its callback instead of dropping it silently.
        let queuedFinished = false;
        let queuedError: string | undefined;
        await bot.enqueuePrompt(
          'Reply with exactly: SHOULD_NOT_RUN',
          CHAT_ID,
          undefined,
          (_response, error) => {
            queuedFinished = true;
            queuedError = error;
          }
        );

        // cmd() drains captured messages — read the command's own output.
        const stopOut = await bot.cmd('/stop');
        expect(stopOut.map((m) => m.text ?? '').join('\n')).toContain('Stop requested');
        expect(queuedFinished).toBe(true);
        expect(queuedError).toBe('cancelled');

        // However it ends (cooperative cancel or escalation), the turn
        // must settle, confirm the stop, and free the queue.
        await pending;
        // busy flips before the confirmation send — wait for the message
        // itself, not just the flag.
        for (let i = 0; i < 600 && !bot.transcript().includes('⏹ Stopped.'); i++)
          await new Promise((r) => setTimeout(r, 100));
        expect(bot.busy).toBe(false);
        expect(bot.transcript()).toContain('⏹ Stopped.');

        const res = await bot.prompt('Reply with exactly: MATRIX_OK', 90_000);
        expect(res).toContain('MATRIX_OK');
      }, 240_000);

      it('failed loadSession preserves the active session and the bot still answers', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const acp = c.rt.acp;
        const before = acp.sessionId;
        await expect(acp.loadSession('matrix-missing-session-probe')).rejects.toThrow();
        expect(acp.sessionId).toBe(before);
        if (!c.rt.promptCapable) return;
        const res = await c.rt.bot.prompt('Reply with exactly: MATRIX_OK', 90_000);
        expect(res).toContain('MATRIX_OK');
      }, 120_000);

      it('serializes headless prompts across bots sharing the ACP session', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        if (!c.rt.promptCapable) return ctx.skip();
        const acp = c.rt.acp;
        const botA = c.rt.bot;
        const botB = new MatrixBot(acp, spec.agentCmd);
        const originalPrompt = acp.prompt.bind(acp);
        let active = 0;
        let maxActive = 0;
        acp.prompt = async (payload) => {
          active++;
          if (active > maxActive) maxActive = active;
          try {
            return await originalPrompt(payload);
          } finally {
            active--;
          }
        };
        const runHeadless = (bot: MatrixBot, text: string) =>
          new Promise<{ response: string; error?: string; chunks: string[] }>((resolve, reject) => {
            const chunks: string[] = [];
            const timer = setTimeout(
              () => reject(new Error(`headless prompt timeout: ${text}`)),
              120_000
            );
            void bot.enqueuePrompt(
              text,
              undefined,
              undefined,
              (response, error) => {
                clearTimeout(timer);
                resolve({ response, error, chunks });
              },
              'http',
              (chunk) => chunks.push(chunk)
            );
          });
        try {
          const historyABefore = botA.history.length;
          const historyBBefore = botB.history.length;
          const [resA, resB] = await Promise.all([
            runHeadless(botA, 'Reply with exactly: LOCK_A'),
            runHeadless(botB, 'Reply with exactly: LOCK_B'),
          ]);
          // The shared turn lock must prevent concurrent prompts and
          // cross-delivered updates across bots sharing one ACP session.
          expect(maxActive).toBe(1);
          expect(resA.error).toBeUndefined();
          expect(resB.error).toBeUndefined();
          expect(resA.response).toContain('LOCK_A');
          expect(resB.response).toContain('LOCK_B');
          expect(resA.chunks.join('')).toContain('LOCK_A');
          expect(resB.chunks.join('')).toContain('LOCK_B');
          // Headless prompts have no chat surface — no outbound messages.
          expect(botA.history.slice(historyABefore)).toHaveLength(0);
          expect(botB.history.slice(historyBBefore)).toHaveLength(0);
        } finally {
          acp.prompt = originalPrompt;
          botB.stop();
          rmSync(botB.stateDir, { recursive: true, force: true });
        }
      }, 240_000);

      it('/help lists the unified command surface', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/help');
        const text = out.map((m) => m.text ?? '').join('\n');
        expect(text).toContain('acp-connector');
        for (const cmd of ['/sessions', '/settings', '/queue', '/jobs', '/time', '/status']) {
          expect(text).toContain(cmd);
        }
        // /help only lists bridge commands — removed bridge commands and
        // agent-advertised commands (e.g. agy's own /mode, /model) must not
        // appear.
        expect(text).not.toContain('Agent commands');
        for (const gone of ['/cron', '/routine', '/reminder', '/run ', '/model', '/mode ']) {
          expect(text).not.toContain(gone);
        }
      });

      it('/jobs manual job lifecycle: add → list → rm', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const name = `mx-${spec.id}-${Date.now() % 100000}`;
        const add = await c.rt.bot.cmd(`/jobs add as ${name} manual matrix probe`);
        expect(add.map((m) => m.text ?? '').join('\n')).not.toContain('Could not parse');
        const list = await c.rt.bot.cmd('/jobs');
        expect(list.map((m) => m.text ?? '').join('\n')).toContain(name);
        const rm = await c.rt.bot.cmd(`/jobs rm ${name}`);
        expect(rm.map((m) => m.text ?? '').join('\n').length).toBeGreaterThan(0);
        const after = await c.rt.bot.cmd('/jobs');
        expect(after.map((m) => m.text ?? '').join('\n')).not.toContain(name);
      }, 60_000);

      it('/jobs add rejects multi-day intervals and accepts cron-expressible ones', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const bot = c.rt.bot;
        const bad = await bot.cmd('/jobs add every 3d matrix multi-day probe');
        const badText = bad.map((m) => m.text ?? '').join('\n');
        expect(badText).toContain('Cannot express');
        expect(bot.jobs.list().some((j) => j.prompt === 'matrix multi-day probe')).toBe(false);

        const name = `mx-every-${spec.id}-${Date.now() % 100000}`;
        const good = await bot.cmd(`/jobs add as ${name} every 1h matrix hourly probe`);
        expect(good.map((m) => m.text ?? '').join('\n')).not.toContain('Cannot express');
        const created = bot.jobs.list().find((j) => j.name === name);
        expect(created?.trigger).toEqual({ kind: 'cron', expr: '0 */1 * * *' });
        if (created) bot.jobs.remove(created.id);
      }, 60_000);

      it('/jobs once job is listed with a fire time', async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        const out = await c.rt.bot.cmd('/jobs add in 1h matrix once probe');
        const text = out.map((m) => m.text ?? '').join('\n');
        expect(text.length).toBeGreaterThan(0);
        const list = await c.rt.bot.cmd('/jobs');
        const listText = list.map((m) => m.text ?? '').join('\n');
        expect(listText).toContain('⏰ Jobs');
        // prompts live in the detail sheet, not the list — once jobs sort first
        const detail = await c.rt.bot.cmd('/jobs 1');
        expect(detail.map((m) => m.text ?? '').join('\n')).toContain('matrix once probe');
        // cleanup: remove the probe job by name-less ref — find its id via state
        const jobs = (c.rt.bot.store.get('jobs') as Array<{ id: string; prompt: string }>) ?? [];
        const probe = jobs.find((j) => j.prompt === 'matrix once probe');
        if (probe) c.rt.bot.jobs.remove(probe.id);
      }, 60_000);
    });
  }

  // Session restore is a cross-boot property — one check per agent.
  describe('session restore', () => {
    for (const spec of agents) {
      it(`${spec.id}: resume restores the stored sessionId`, async (ctx) => {
        const c = cell(spec.id);
        if (!c.rt) return ctx.skip();
        // Ensure the session has real content: some agents (devin) only
        // persist sessions that completed a turn — an empty session made
        // by '/sessions new' is legitimately unresumable after restart.
        if (c.rt.promptCapable) {
          await c.rt.bot.prompt('Reply with exactly: RESUME_PROBE', 90_000);
        }
        const stored = c.rt.acp.sessionId;
        // Simulate a bridge restart: kill the old agent process before
        // the new one resumes — some agents (devin) refuse to resume a
        // session still open in another process, and flush the session
        // record asynchronously after exit. NOTE: do NOT session/close
        // first — devin removes closed sessions from the resumable set.
        c.rt.acp.kill();
        await new Promise((r) => setTimeout(r, 1500));
        // 'yes'-resume agents get retries: the agent may still be
        // flushing the closed session when the first resume arrives.
        const attempts = spec.resume === 'yes' ? 3 : 1;
        let acp2: AcpClient | null = null;
        try {
          for (let i = 0; i < attempts; i++) {
            acp2?.kill();
            acp2 = new AcpClient({ agentCmd: spec.agentCmd, agentCwd: cwd, sessionId: stored });
            await acp2.start();
            if (spec.resume !== 'yes' || acp2.sessionId === stored) break;
            await new Promise((r) => setTimeout(r, 3000));
          }
          if (spec.resume === 'fallback') {
            // No resume support — must degrade to a fresh session, not crash.
            expect(acp2?.sessionId).toBeTruthy();
          } else {
            expect(acp2?.sessionId).toBe(stored);
          }
        } finally {
          acp2?.kill();
        }
      }, 120_000);
    }
  });
});
