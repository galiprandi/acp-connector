// Fake transcription worker for tests — speaks the same newline-JSON
// protocol as src/transcription-worker.ts without loading any model.
//
// Behavior driven by the requested path:
//   contains 'error' → respond { id, error }
//   contains 'crash' → die mid-request with no response
//   contains 'slow'  → respond after 300ms
//   otherwise        → respond { id, text: 'fake:<path>' }
//
// argv[2] is the idle timeout in ms; stdin close exits, exactly like the
// real worker.

const readline = require('node:readline');

const idleMs = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 60000;
let timer = setTimeout(() => process.exit(0), idleMs);
timer.unref();

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  clearTimeout(timer);
  timer = setTimeout(() => process.exit(0), idleMs);
  timer.unref();
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  if (req.path.includes('crash')) {
    process.exit(1);
  }
  if (req.path.includes('error')) {
    write({ id: req.id, error: 'fake transcription failure' });
    return;
  }
  const respond = () => write({ id: req.id, text: `fake:${req.path}` });
  if (req.path.includes('slow')) setTimeout(respond, 300);
  else respond();
});

rl.on('close', () => process.exit(0));
