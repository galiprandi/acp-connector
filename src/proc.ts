import { type ChildProcess, spawn } from 'node:child_process';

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
 */
export const EDITOR_HOST_VARS = [
  'WINDSURF_EXT_HOST_PID',
  'VSCODE_PID',
  'ELECTRON_RUN_AS_NODE',
  'AI_AGENT',
] as const;

/** Copy of `base` with editor-host markers removed. */
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of EDITOR_HOST_VARS) delete env[key];
  return env;
}

/**
 * Spawn the agent command in its own process group.
 * `detached: true` makes the child a group leader on posix; group
 * signalling then reaches the shell, the agent and its children.
 */
export function spawnAgent(agentCmd: string, cwd: string): ChildProcess {
  return spawn(agentCmd, {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: true,
    cwd,
    detached: true,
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
 * Terminate the agent process tree: SIGTERM the process group, wait up
 * to `graceMs` for the group to empty, then SIGKILL the group. Never
 * throws — a missing or already-dead process is success. Resolves once
 * the process group is empty (or the final SIGKILL wait expires).
 */
export async function terminateProc(
  proc: ChildProcess,
  graceMs: number = TERMINATE_GRACE_MS
): Promise<void> {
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
