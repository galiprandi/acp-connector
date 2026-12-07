import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TranscriptionConfig } from './config.js';
import { log } from './logger.js';

/**
 * Voice-note transcription seam. Transcription runs in a detached worker
 * PROCESS (`transcription-worker.ts`): the speech model + onnx runtime
 * cost ~2GB resident, so they must never load in the bridge process. The
 * worker self-exits after `idleTimeoutMs` without requests (default 10min,
 * covering conversation bursts) or when the bridge dies, and the OS
 * reclaims the whole footprint on exit — no reliance on native libs
 * releasing memory gracefully.
 */
export interface Transcriber {
  /** Transcribe an audio file at `path`; returns plain text. Throws on failure. */
  transcribe(path: string): Promise<string>;
}

export function transcriptionEnabled(config?: TranscriptionConfig): boolean {
  return config?.enabled !== false;
}

export function deleteAfterTranscribe(config?: TranscriptionConfig): boolean {
  return config?.deleteAfterTranscribe !== false;
}

/** Default worker idle timeout: covers a conversation's voice-note bursts. */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export interface SpawnSpec {
  command: string;
  args: string[];
}

function workerScript(): SpawnSpec {
  const isTs = import.meta.url.endsWith('.ts');
  const script = fileURLToPath(
    new URL(`./transcription-worker.${isTs ? 'ts' : 'js'}`, import.meta.url)
  );
  return isTs
    ? { command: 'npx', args: ['tsx', script] }
    : { command: process.execPath, args: [script] };
}

interface PendingRequest {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
}

/**
 * Transcriber backed by the worker process. Requests are newline-delimited
 * JSON on the child's stdin, responses come back on stdout keyed by id.
 * The worker serializes decodes internally, so concurrent requests are
 * safe — they just queue inside the child.
 */
export class WorkerTranscriber implements Transcriber {
  private child: ChildProcess | null = null;
  private stdoutBuf = '';
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();

  constructor(
    private opts: {
      cacheDir?: string;
      numThreads?: number;
      lockTimeoutMs?: number;
      idleTimeoutMs: number;
      /** Test seam: override what process is spawned as the worker. */
      spawnSpec?: SpawnSpec;
    }
  ) {}

  async transcribe(path: string): Promise<string> {
    this.ensureWorker();
    const id = this.nextId++;
    return await new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const line = `${JSON.stringify({ id, path, opts: this.requestOpts() })}\n`;
      this.child?.stdin?.write(line, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(new Error(`transcription worker write failed: ${err.message}`));
        }
      });
    });
  }

  /** Test seam: whether a worker process is currently running. */
  get workerRunning(): boolean {
    return this.child !== null;
  }

  /** Test seam: pid of the current worker, if any. */
  get workerPid(): number | undefined {
    return this.child?.pid;
  }

  /** Shut the worker down now (test seam + bridge shutdown). */
  stop(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try {
      child.stdin?.end();
    } catch {
      // already closed
    }
    this.failAll(new Error('transcription worker stopped'));
  }

  private requestOpts() {
    return {
      cacheDir: this.opts.cacheDir,
      numThreads: this.opts.numThreads,
      lockTimeoutMs: this.opts.lockTimeoutMs,
    };
  }

  private ensureWorker(): void {
    if (this.child) return;
    const { command, args } = this.opts.spawnSpec ?? workerScript();
    const child = spawn(command, [...args, String(this.opts.idleTimeoutMs)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) log.info(`🎙️ [transcription] ${trimmed.replace(/^worker: /, '')}`);
      }
    });
    child.on('error', (err) => {
      log.warn(`🎙️ transcription worker spawn error: ${err.message}`);
      this.dropWorker(new Error(`transcription worker error: ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      // Idle self-exit is routine (code 0); anything else is worth surfacing
      // because in-flight transcriptions just died with it.
      if (code !== 0 || signal) {
        log.warn(`🎙️ transcription worker exited unexpectedly (code ${code}, signal ${signal})`);
      }
      this.dropWorker(new Error('transcription worker exited before responding'));
    });
    log.info('🎙️ transcription worker started');
  }

  private dropWorker(err: Error): void {
    if (!this.child) return;
    this.child = null;
    this.failAll(err);
  }

  private failAll(err: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(err);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx = this.stdoutBuf.indexOf('\n');
    while (idx >= 0) {
      const line = this.stdoutBuf.slice(0, idx);
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      this.handleLine(line);
      idx = this.stdoutBuf.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let msg: { id?: number; text?: string; error?: string };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      log.warn(`🎙️ transcription worker emitted a non-JSON line`);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const req = this.pending.get(msg.id);
    if (!req) return;
    this.pending.delete(msg.id);
    if (typeof msg.text === 'string') req.resolve(msg.text);
    else req.reject(new Error(msg.error ?? 'transcription failed'));
  }
}

/**
 * Build a Transcriber backed by a worker process.
 * Returns null when transcription is disabled — callers keep the legacy
 * resource_link path.
 */
export function createTranscriber(config?: TranscriptionConfig): Transcriber | null {
  if (!transcriptionEnabled(config)) return null;
  return new WorkerTranscriber({
    cacheDir: config?.cacheDir,
    numThreads: config?.numThreads,
    lockTimeoutMs: config?.lockTimeoutMs,
    idleTimeoutMs: config?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  });
}
