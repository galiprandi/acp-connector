import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTranscriber,
  DEFAULT_IDLE_TIMEOUT_MS,
  WorkerTranscriber,
} from '../src/transcriber.js';

const fakeWorker = fileURLToPath(
  new URL('./helpers/fake-transcription-worker.cjs', import.meta.url)
);

function makeTranscriber(idleTimeoutMs = 60000): WorkerTranscriber {
  return new WorkerTranscriber({
    idleTimeoutMs,
    spawnSpec: { command: process.execPath, args: [fakeWorker] },
  });
}

const active: WorkerTranscriber[] = [];
function tracked(idleTimeoutMs = 60000): WorkerTranscriber {
  const t = makeTranscriber(idleTimeoutMs);
  active.push(t);
  return t;
}

afterEach(() => {
  for (const t of active.splice(0)) t.stop();
});

describe('WorkerTranscriber lifecycle', () => {
  it('spawns the worker lazily on the first transcription, not at construction', () => {
    const t = tracked();
    expect(t.workerRunning).toBe(false);
    void t.transcribe('/tmp/x.ogg').catch(() => {});
    expect(t.workerRunning).toBe(true);
  });

  it('transcribe returns the worker response text', async () => {
    const t = tracked();
    await expect(t.transcribe('/tmp/hello.ogg')).resolves.toBe('fake:/tmp/hello.ogg');
  });

  it('matches concurrent responses to their requests by id', async () => {
    const t = tracked();
    const [slow, fast] = await Promise.all([
      t.transcribe('/tmp/slow-audio.ogg'),
      t.transcribe('/tmp/fast.ogg'),
    ]);
    expect(slow).toBe('fake:/tmp/slow-audio.ogg');
    expect(fast).toBe('fake:/tmp/fast.ogg');
  });

  it('rejects with the worker error message on failure', async () => {
    const t = tracked();
    await expect(t.transcribe('/tmp/error.ogg')).rejects.toThrow('fake transcription failure');
  });

  it('a worker crash rejects in-flight requests and the next one respawns', async () => {
    const t = tracked();
    await expect(t.transcribe('/tmp/crash.ogg')).rejects.toThrow(/exited/);
    // give the exit event a tick to land
    await new Promise((r) => setTimeout(r, 100));
    const crashedPid = t.workerPid;
    await expect(t.transcribe('/tmp/fresh.ogg')).resolves.toBe('fake:/tmp/fresh.ogg');
    expect(t.workerPid).not.toBe(crashedPid);
  });

  it('worker self-exits after the idle timeout and respawns on demand', async () => {
    const t = tracked(300); // 300ms idle
    await t.transcribe('/tmp/x.ogg');
    const firstPid = t.workerPid;
    expect(firstPid).toBeDefined();
    // wait past the idle timeout
    await new Promise((r) => setTimeout(r, 700));
    expect(t.workerRunning).toBe(false);
    // next transcription transparently spawns a fresh worker
    await expect(t.transcribe('/tmp/y.ogg')).resolves.toBe('fake:/tmp/y.ogg');
    expect(t.workerPid).not.toBe(firstPid);
  }, 10000);

  it('stop() shuts the worker down and rejects pending requests', async () => {
    const t = tracked();
    const pending = t.transcribe('/tmp/slow-x.ogg');
    // attach the rejection expectation before stopping
    const assertion = expect(pending).rejects.toThrow(/stopped/);
    t.stop();
    await assertion;
    expect(t.workerRunning).toBe(false);
  });

  it('worker dies when the parent closes stdin (no orphans)', async () => {
    const t = tracked();
    await t.transcribe('/tmp/x.ogg');
    const pid = t.workerPid;
    expect(pid).toBeDefined();
    t.stop();
    // the child exits once stdin closes — reaping is async, give it a moment
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(pid as number, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});

describe('createTranscriber config plumbing', () => {
  it('returns null when disabled, a WorkerTranscriber otherwise', () => {
    expect(createTranscriber({ enabled: false })).toBeNull();
    expect(createTranscriber(undefined)).toBeInstanceOf(WorkerTranscriber);
  });

  it('defaults the idle timeout to 10 minutes', () => {
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(10 * 60 * 1000);
  });
});
