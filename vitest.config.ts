import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.js'],
    // Cap parallelism at half the cores: the e2e suites spawn real bridge
    // processes, and on a busy dev machine full-core parallelism starves
    // their startup enough to time out and flake. Slightly longer wall
    // time, dramatically less contention.
    maxWorkers: Math.max(2, Math.floor(availableParallelism() / 2)),
    // e2e tests boot real processes — generous budget for loaded machines.
    testTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.js'],
    },
  },
});
