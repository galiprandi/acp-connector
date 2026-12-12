import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentEnv, EDITOR_HOST_VARS, spawnAgent, terminateProc } from '../src/proc.js';

const FIXTURE = join(__dirname, 'helpers', 'proc-fixture.mjs');

function pidOf(proc: ChildProcess): number {
  const pid = proc.pid;
  if (typeof pid !== 'number') throw new Error('process has no pid');
  return pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait until the fixture prints READY — handlers installed, children spawned. */
async function waitReady(proc: ChildProcess, timeoutMs = 5000): Promise<void> {
  let buf = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture READY timeout')), timeoutMs);
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      if (buf.includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

describe('proc process-group management', () => {
  const pidFiles: string[] = [];

  afterEach(() => {
    for (const f of pidFiles.splice(0)) rmSync(f, { force: true });
  });

  it('kills the whole process group including grandchildren', async () => {
    const pidFile = join(tmpdir(), `acp-proc-test-${Date.now()}.pid`);
    pidFiles.push(pidFile);
    const proc = spawnAgent(`${process.execPath} ${FIXTURE} tree ${pidFile}`, process.cwd());
    await waitReady(proc);
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(childPid)).toBe(true);

    await terminateProc(proc);

    expect(alive(pidOf(proc))).toBe(false);
    expect(alive(childPid)).toBe(false);
  });

  it('escalates to SIGKILL when the process ignores SIGTERM', async () => {
    const proc = spawnAgent(`${process.execPath} ${FIXTURE} termproof`, process.cwd());
    await waitReady(proc);

    const start = Date.now();
    await terminateProc(proc, 300);
    const elapsed = Date.now() - start;

    expect(alive(pidOf(proc))).toBe(false);
    // The full grace must elapse — proves SIGTERM was really ignored
    // and the SIGKILL escalation did the work.
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(4000);
  });

  it('returns promptly for an already-dead process group', async () => {
    const proc = spawnAgent(`${process.execPath} ${FIXTURE}`, process.cwd());
    await waitReady(proc);
    process.kill(-pidOf(proc), 'SIGKILL');
    await new Promise((r) => proc.once('exit', r));

    const start = Date.now();
    await terminateProc(proc);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('terminateProc resolves once the group is empty', async () => {
    const proc = spawnAgent(`${process.execPath} ${FIXTURE}`, process.cwd());
    await waitReady(proc);
    await expect(terminateProc(proc)).resolves.toBeUndefined();
    expect(alive(pidOf(proc))).toBe(false);
  });
});

describe('agentEnv editor-host scrub', () => {
  it('removes every editor-host marker and keeps the rest', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin', ACP_KEEP_ME: 'yes' };
    for (const key of EDITOR_HOST_VARS) base[key] = 'contaminated';

    const env = agentEnv(base);

    for (const key of EDITOR_HOST_VARS) expect(env[key]).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.ACP_KEEP_ME).toBe('yes');
    // The caller's object is never mutated.
    expect(base.WINDSURF_EXT_HOST_PID).toBe('contaminated');
  });

  it('spawned agents never inherit editor-host markers from the bridge env', async () => {
    const probe = `${process.execPath} -p "JSON.stringify([process.env.WINDSURF_EXT_HOST_PID ?? null, process.env.VSCODE_PID ?? null, process.env.ELECTRON_RUN_AS_NODE ?? null, process.env.AI_AGENT ?? null, process.env.ACP_KEEP_ME ?? null])"`;
    process.env.WINDSURF_EXT_HOST_PID = '999999';
    process.env.VSCODE_PID = '999999';
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.AI_AGENT = 'test';
    process.env.ACP_KEEP_ME = 'yes';
    try {
      const proc = spawnAgent(probe, process.cwd());
      let out = '';
      proc.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
      });
      await new Promise((r) => proc.once('exit', r));
      expect(JSON.parse(out.trim())).toEqual([null, null, null, null, 'yes']);
    } finally {
      delete process.env.WINDSURF_EXT_HOST_PID;
      delete process.env.VSCODE_PID;
      delete process.env.ELECTRON_RUN_AS_NODE;
      delete process.env.AI_AGENT;
      delete process.env.ACP_KEEP_ME;
    }
  });
});

describe('spawnAgent platform behavior', () => {
  it('spawns detached on posix (process group leader)', async () => {
    if (process.platform === 'win32') return;
    const proc = spawnAgent(`${process.execPath} -e "setInterval(()=>{},1000)"`, process.cwd());
    try {
      // A posix group leader has pgid === pid: kill(-pid, 0) must succeed.
      expect(() => process.kill(-pidOf(proc), 0)).not.toThrow();
    } finally {
      await terminateProc(proc);
    }
  });
});
