/**
 * OCR runs only on this host. Images are passed through stdin, never stored
 * with the library. Return normalized PDF-style boxes for the existing layout
 * and header/footer cleanup in the reader.
 */
import express from 'express';
import { execFile, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pngSize(data) {
  if (!Buffer.isBuffer(data) || data.length < 33 ||
      !data.subarray(0, 8).equals(pngSignature) ||
      data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (!width || !height || width > 3072 || height > 3072 || width * height > 4_000_000) return null;
  return { width, height };
}

export function parseTesseractTsv(tsv, { width, height }) {
  const lines = new Map();
  for (const line of tsv.split(/\r?\n/)) {
    const fields = line.split('\t');
    if (fields[0] !== '5' || fields.length < 12) continue; // Word rows only
    const [left, top, w, h] = fields.slice(6, 10).map(Number);
    const str = fields.slice(11).join(' ').trim();
    if (!str || !(left >= 0 && top >= 0 && w > 0 && h > 0 &&
      left + w <= width && top + h <= height)) continue;
    // Honor the engine's line breaks and word spacing even when letter
    // descenders or narrow spaces make the geometric baselines ambiguous.
    const key = fields.slice(1, 5).join('-');
    const row = lines.get(key);
    if (!row) {
      lines.set(key, { str, left, top, right: left + w, bottom: top + h });
    } else {
      row.str += ' ' + str;
      row.left = Math.min(left, row.left);
      row.top = Math.min(top, row.top);
      row.right = Math.max(left + w, row.right);
      row.bottom = Math.max(top + h, row.bottom);
    }
  }
  return Array.from(lines.values(), ({ str, left, top, right, bottom }) => ({
    str, x: left / width, y: 1 - bottom / height,
    width: (right - left) / width, height: (bottom - top) / height,
  }));
}

async function runOcr(path, args, data, signal) {
  const task = run(path, args, {
    timeout: 90_000, killSignal: 'SIGKILL', signal,
    maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  // A failed launch or early exit can also close stdin (EPIPE).
  task.child.stdin.on('error', () => {});
  task.child.stdin.end(data);
  return (await task).stdout;
}

async function compileVision() {
  const dir = await mkdtemp(join(tmpdir(), 'auditory-ocr-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* OS temp directory */ }
  });
  const path = join(dir, 'vision');
  await run('/usr/bin/clang', [
    '-fobjc-arc', '-framework', 'Foundation', '-framework', 'Vision',
    fileURLToPath(new URL('./ocr-vision.m', import.meta.url)), '-o', path,
  ], { timeout: 30_000 });
  return path;
}

// Reuse a warmed process across consecutive pages. There is one active page
// per helper, bounded by the router's admission limit across all clients.
function startVision(path, workers) {
  const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let idleTimer;
  let complete;
  function stop() {
    if (!workers.delete(worker)) return;
    clearTimeout(idleTimer);
    child.kill('SIGKILL');
    complete?.(null);
  }
  const worker = {
    get busy() { return Boolean(complete); },
    recognize(data, signal) {
      clearTimeout(idleTimer);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(stop, 90_000);
        signal.addEventListener('abort', stop, { once: true });
        complete = (items) => {
          complete = null;
          clearTimeout(timeout);
          signal.removeEventListener('abort', stop);
          if (workers.has(worker)) idleTimer = setTimeout(stop, 30_000);
          if (Array.isArray(items)) resolve(items);
          else reject(new Error('Vision worker failed.'));
        };
        const header = Buffer.alloc(4);
        header.writeUInt32BE(data.length);
        child.stdin.write(header);
        child.stdin.write(data);
      });
    },
  };
  workers.add(worker);
  child.once('error', stop);
  child.once('close', stop);
  child.stdin.on('error', stop);
  lines.on('line', line => {
    try { complete?.(JSON.parse(line)); } catch { stop(); }
  });
  return worker;
}

export async function detectOcrEngine(preference = process.env.OCR_ENGINE || 'auto') {
  let tesseract;
  if (preference === 'auto' || preference === 'tesseract') {
    for (const path of ['tesseract', '/opt/homebrew/bin/tesseract', '/usr/local/bin/tesseract']) {
      try {
        const { stdout } = await run(path, ['--list-langs'], { timeout: 3000, windowsHide: true });
        if (!/^eng\s*$/m.test(stdout)) continue;
        tesseract = {
          name: 'tesseract',
          recognize: async (data, size, signal) => parseTesseractTsv(
            await runOcr(path, ['stdin', 'stdout', '-l', 'eng', 'tsv'], data, signal), size,
          ),
        };
        break;
      } catch { /* optional local tool */ }
    }
  }

  if (process.platform === 'darwin' && (preference === 'auto' || preference === 'vision')) {
    try {
      // Avoid prompting for developer tools on Macs without a compiler.
      await run('/usr/bin/xcode-select', ['-p'], { timeout: 3000 });
      let helper;
      const workers = new Set();
      return {
        name: 'vision',
        async recognize(data, size, signal) {
          try {
            helper ??= compileVision();
            const path = await helper;
            signal.throwIfAborted();
            const worker = [...workers].find(w => !w.busy) ?? startVision(path, workers);
            return await worker.recognize(data, signal);
          } catch (error) {
            if (!tesseract || signal.aborted) throw error;
            return tesseract.recognize(data, size, signal);
          }
        },
      };
    } catch { /* try Tesseract */ }
  }
  return tesseract ?? null;
}

export function createOcrRouter(engine) {
  const router = express.Router();
  let inflight = 0;
  router.post('/', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!engine) return res.status(503).json({ error: 'Local OCR is unavailable.' });
    if (!req.is('image/png')) return res.status(415).json({ error: 'Expected an image/png page.' });
    if (inflight >= 2) return res.set('Retry-After', '1').status(429).json({ error: 'OCR busy.' });
    inflight++;
    res.on('close', () => { inflight--; });
    next();
  }, express.raw({ type: 'image/png', limit: '16mb', inflate: false }), async (req, res) => {
    const size = pngSize(req.body);
    if (!size) return res.status(400).json({ error: 'Invalid or oversized PNG page.' });
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const items = await engine.recognize(req.body, size, controller.signal);
      res.json({ items });
    } catch {
      if (!res.destroyed) res.status(502).json({ error: 'Local text recognition failed.' });
    }
  });
  router.use((err, _req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'PNG exceeds 16 MB.' });
    if (err.type === 'encoding.unsupported') return res.status(415).json({ error: 'Send raw PNG bytes.' });
    next(err);
  });
  return router;
}
