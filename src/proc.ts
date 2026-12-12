import { type ChildProcess, execFile, spawn } from 'node:child_process';

/**
 * Process management for the agent subprocess.
 *
 * The agent is spawned `detached` so it becomes the leader of its own
 * process group — anything it forks (tools, browsers, daemons that don't
 * setsid themselves) shares the group and dies with it. `proc.kill()`
 * alone would only reach the shell wrapper (`shell: true`), orphaning
 * the real agent and its whole tree.
 */

/** Grace period between SIGTERM and the SIGKILL escalation. */
export const TERMINATE_GRACE_MS = 5000;

/**
 * Editor-host marker variables stripped from the agent environment.
 * They only exist when a parent shell was launched from an editor
 * (Windsurf/VSCode/Devin Desktop) and are always a lie for the agent:
 * the bridge spawned it, no editor did. Leaking them is actively
 * harmful — process supervisors (pm2) freeze the whole environment
 * into their dump file, so a stale `WINDSURF_EXT_HOST_PID` makes
 * editor-aware CLIs watchdog a long-dead PID and exit on startup.
 * `ELECTRON_RUN_AS_NODE` is equally poisonous: it makes any Electron
 * binary behave as plain Node.
 *
 * `AI_AGENT` is deliberately NOT scrubbed: it carries no watchdog PID
 * and agent CLIs legitimately use it to detect they are being driven
 * programmatically — stripping it regressed cancellation and session
 * resume in the real-agent matrix (opencode/dsh).
 */
export const EDITOR_HOST_VARS = [
  'WINDSURF_EXT_HOST_PID',
  'VSCODE_PID',
  'ELECTRON_RUN_AS_NODE',
] as const;

/** Copy of `base` with editor-host markers removed. */
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of EDITOR_HOST_VARS) delete env[key];
  return env;
}

/**
 * Spawn the agent command in its own process group.
 * On posix, `detached: true` makes the child a group leader; group
 * signalling then reaches the shell, the agent and its children.
 * On Windows there are no process groups — `detached` only detaches
 * the console and is known to break piped stdio with `shell: true`,
 * so it is disabled and tree termination uses `taskkill /T` instead.
 */
export function spawnAgent(agentCmd: string, cwd: string): ChildProcess {
  return spawn(agentCmd, {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: true,
    cwd,
    detached: process.platform !== 'win32',
    env: agentEnv(),
  });
}

function isDead(proc: ChildProcess): boolean {
  // Strict typing: real ChildProcess uses null while running, but test
  // doubles often leave both undefined — that must read as "running".
  return typeof proc.exitCode === 'number' || typeof proc.signalCode === 'string';
}

/**
 * Signal the whole process group; falls back to the direct child. The
 * group is signalled even when the shell wrapper is already dead — its
 * exit says nothing about surviving members.
 */
function signalGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (typeof pid === 'number') {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      // ESRCH: group already gone — nothing left to signal.
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
      // Anything else (e.g. platform quirks): try the direct child below.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Already dead — fine.
  }
}

/**
 * True when no member of the process group led by `proc` exists anymore.
 * The shell wrapper dies instantly on SIGTERM but says nothing about the
 * agent or its children — group emptiness is the real termination signal.
 * Falls back to the child exit state when there is no group to check.
 */
function groupGone(proc: ChildProcess): boolean {
  const pid = proc.pid;
  if (typeof pid !== 'number') return isDead(proc);
  try {
    process.kill(-pid, 0);
    return false;
  } catch (err) {
    // ESRCH: no such process group — empty. Anything else (EPERM…):
    // can't verify, conservatively treat as still alive.
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Windows tree termination via taskkill. There are no posix signals or
 * process groups on win32: `taskkill /T` walks the child tree in one
 * shot. The first attempt has no `/F` (graceful for GUI processes),
 * the escalation adds `/F`. Never throws — a missing or already-dead
 * process is success.
 */
async function terminateTreeWindows(pid: number, graceMs: number): Promise<void> {
  const taskkill = (args: string[]) =>
    new Promise<void>((resolve) => {
      execFile('taskkill', args, () => resolve()); // exit code irrelevant — dead is dead
    });

  const alive = (): boolean => {
    try {
      process.kill(pid, 0); // signal 0 liveness probe works on win32
      return true;
    } catch {
      return false;
    }
  };

  if (!alive()) return;
  await taskkill(['/pid', String(pid), '/T']);
  const graceEnd = Date.now() + graceMs;
  while (Date.now() < graceEnd) {
    if (!alive()) return;
    await sleep(25);
  }
  await taskkill(['/pid', String(pid), '/T', '/F']);
  const killEnd = Date.now() + 2000;
  while (Date.now() < killEnd) {
    if (!alive()) return;
    await sleep(25);
  }
}

/**
 * Terminate the agent process tree: SIGTERM the process group, wait up
 * to `graceMs` for the group to empty, then SIGKILL the group. Never
 * throws — a missing or already-dead process is success. Resolves once
 * the process group is empty (or the final SIGKILL wait expires).
 */
export async function terminateProc(
  proc: ChildProcess,
  graceMs: number = TERMINATE_GRACE_MS
): Promise<void> {
  // Windows has no process groups — taskkill owns tree termination.
  if (process.platform === 'win32') {
    if (typeof proc.pid !== 'number') return;
    await terminateTreeWindows(proc.pid, graceMs);
    return;
  }

  if (isDead(proc) && groupGone(proc)) return;

  // No pid — the process can't be group-tracked (spawn failure or a
  // test double). Best-effort direct signal, nothing to wait for.
  if (typeof proc.pid !== 'number') {
    try {
      proc.kill('SIGTERM');
    } catch {
      // already dead
    }
    return;
  }

  signalGroup(proc, 'SIGTERM');
  const graceEnd = Date.now() + graceMs;
  while (Date.now() < graceEnd) {
    if (groupGone(proc)) return;
    await sleep(25);
  }

  signalGroup(proc, 'SIGKILL');
  // SIGKILL can't be trapped, but reaping can lag — bound the final
  // wait so callers always make progress.
  const killEnd = Date.now() + 2000;
  while (Date.now() < killEnd) {
    if (groupGone(proc)) return;
    await sleep(25);
  }
}
