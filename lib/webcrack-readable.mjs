// Readable stage, enhanced: webcrack (MIT) deobfuscate/unminify/unpack/JSX
// first, then DEA semantic rename (lib/readable.mjs), then JSX rebuild so
// renamed bindings survive into JSX. Readable copy only — shipped code,
// dist build and verify never read this. Any webcrack failure (missing
// optional dep, unsupported Node, native isolated-vm unavailable, timeout,
// size cap) falls back to the plain readable copy with a note; decode
// success is never affected.
import { Worker } from 'node:worker_threads';
import { makeReadable } from './readable.mjs';

export const WEBCRACK_MAX_BYTES = 2 * 1024 * 1024;
export const WEBCRACK_TIMEOUT_MS = 30000;

const nodeSupported = () => {
  const major = Number(process.versions.node.split('.')[0]);
  return major === 22 || major === 24; // webcrack 2.16.0 engines
};

function runWebcrack(code, { jsx = true, timeoutMs = WEBCRACK_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL('./webcrack-worker.mjs', import.meta.url), {
        workerData: { code, jsx },
      });
    } catch (e) { return resolve({ ok: false, error: String(e.message || e) }); }
    const timer = setTimeout(() => {
      worker.terminate().catch(() => {});
      resolve({ ok: false, error: `timeout after ${timeoutMs}ms` });
    }, timeoutMs);
    worker.once('message', (m) => { clearTimeout(timer); worker.terminate().catch(() => {}); resolve(m); });
    worker.once('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e.message || e).slice(0, 300) }); });
    worker.once('exit', (c) => { if (c !== 0) { clearTimeout(timer); resolve({ ok: false, error: `worker exited ${c}` }); } });
  });
}

const composeBundle = (modules) => modules
  .map((m) => `// ---- unpacked module: ${m.path} ----\n${m.code}`)
  .join('\n\n');

// Returns makeReadable's shape plus webcrack: {applied, bundleModules, notes}.
export async function makeReadableEnhanced(src, opts = {}) {
  const fallback = (reason) => {
    const rd = makeReadable(src);
    return { ...rd, webcrack: { applied: false, bundleModules: 0,
      notes: [`webcrack fallback: ${reason}; plain readable copy used`] } };
  };
  if (opts.forceFail || process.env.DEA_DISABLE_WEBCRACK === '1') return fallback('disabled');
  if (!nodeSupported()) return fallback(`unsupported Node ${process.versions.node} (webcrack needs 22 or 24)`);
  const maxBytes = opts.maxBytes ?? WEBCRACK_MAX_BYTES;
  if (Buffer.byteLength(src) > maxBytes) return fallback(`size cap ${maxBytes} bytes exceeded`);
  const timeoutMs = opts.timeoutMs ?? WEBCRACK_TIMEOUT_MS;

  // Pass 1: deobfuscate/unminify/unpack without JSX so the rename AST parses.
  const first = await runWebcrack(src, { jsx: false, timeoutMs });
  if (!first.ok) return fallback(first.error);
  const unpacked = first.modules?.length ? composeBundle(first.modules) : null;
  const cleaned = unpacked || first.code;
  if (!cleaned || typeof cleaned !== 'string') return fallback('empty webcrack output');

  // Pass 2: DEA semantic rename on the cleaned code.
  const rd = makeReadable(cleaned);

  // Pass 3: JSX rebuild on the renamed code (only if it can contain JSX
  // sources); keep the renamed code if this pass fails or changes nothing.
  let code = rd.code;
  const notes = [];
  if (/createElement|jsx\(|jsxs\(|_jsx/.test(rd.code)) {
    const jsxPass = await runWebcrack(rd.code, { jsx: true, timeoutMs });
    if (jsxPass.ok && jsxPass.code && jsxPass.code !== rd.code) code = jsxPass.code;
    else if (!jsxPass.ok) notes.push(`JSX rebuild skipped: ${jsxPass.error}`);
  }
  return { ...rd, code, notes: [...rd.notes, ...notes],
    webcrack: { applied: true, bundleModules: first.modules?.length || 0,
      bundleType: first.bundleType || null, notes } };
}
