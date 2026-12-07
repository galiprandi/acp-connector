/**
 * Transcription worker — a short-lived child process that owns the
 * speech-recognition singleton (parakeet model + onnx runtime, ~2GB
 * resident) so the bridge process never pays that cost.
 *
 * Protocol: newline-delimited JSON over stdio.
 *   in:  { id: number, path: string, opts?: { cacheDir?, numThreads?, lockTimeoutMs? } }
 *   out: { id: number, text: string } | { id: number, error: string }
 *
 * Lifecycle: the worker exits on its own after `idleMs` without requests
 * (argv[2], default 10min) or when stdin closes (parent death — the pipe
 * closing is the orphan detector, no heartbeats needed). When the process
 * exits the OS reclaims the whole model footprint, guaranteed.
 */

import { createInterface } from 'node:readline';

interface WorkerRequest {
  id: number;
  path: string;
  opts?: {
    cacheDir?: string;
    numThreads?: number;
    lockTimeoutMs?: number;
  };
}

const idleMs = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 10 * 60 * 1000;

let idleTimer: NodeJS.Timeout;

function resetIdleTimer(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    process.stderr.write('worker: idle timeout reached, exiting\n');
    process.exit(0);
  }, idleMs);
  // Never let the timer itself keep the process alive.
  idleTimer.unref();
}

function writeLine(msg: object): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req: WorkerRequest): Promise<void> {
  try {
    // Lazy import: the model + runtime load inside THIS process, and only
    // when the first audio actually arrives.
    const mod = await import('audio-transcription');
    const text = await mod.transcribeAudio(req.path, {
      cacheDir: req.opts?.cacheDir,
      numThreads: req.opts?.numThreads,
      lockTimeoutMs: req.opts?.lockTimeoutMs,
      onProgress: (e: { stage: string; message: string }) =>
        process.stderr.write(`worker: [${e.stage}] ${e.message}\n`),
    });
    writeLine({ id: req.id, text });
  } catch (err) {
    writeLine({ id: req.id, error: err instanceof Error ? err.message : String(err) });
  } finally {
    // A long decode must not count as idle — the clock restarts when the
    // transcription finishes, so the timeout measures true inactivity.
    resetIdleTimer();
  }
}

// Serialize decodes: sherpa-onnx decoding is CPU-heavy and not built for
// concurrent streams in one recognizer — one transcription at a time.
let chain: Promise<void> = Promise.resolve();

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  resetIdleTimer();
  let req: WorkerRequest;
  try {
    req = JSON.parse(line) as WorkerRequest;
  } catch {
    process.stderr.write(`worker: ignoring malformed request line\n`);
    return;
  }
  if (typeof req?.id !== 'number' || typeof req?.path !== 'string') {
    process.stderr.write(`worker: ignoring request missing id/path\n`);
    return;
  }
  chain = chain.then(() => handle(req));
});

// Parent death or deliberate shutdown closes stdin — die with it so no
// orphaned 2GB processes survive the bridge.
rl.on('close', () => {
  process.exit(0);
});

resetIdleTimer();
process.stderr.write(`worker: ready (idle timeout ${Math.round(idleMs / 1000)}s)\n`);
