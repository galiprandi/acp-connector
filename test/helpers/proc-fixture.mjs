// Test fixture for src/proc.ts process-group management.
// usage: node proc-fixture.mjs [termproof] [childPidFile]
// - termproof: ignores SIGTERM (only SIGKILL can end it)
// - childPidFile: spawns a grandchild sleeper and writes its pid here
// Prints READY on stdout once handlers are installed and the grandchild
// (if any) exists — consumers must wait for it before signalling.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [mode, childPidFile] = process.argv.slice(2);

if (mode === 'termproof') {
  process.on('SIGTERM', () => {});
}

if (childPidFile) {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    stdio: 'ignore',
  });
  writeFileSync(childPidFile, String(child.pid));
  child.unref();
}

process.stdout.write('READY\n');
setInterval(() => {}, 1000);
