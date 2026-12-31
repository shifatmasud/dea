// Readable stage, enhanced: webcrack (MIT) deobfuscate/unminify/unpack/JSX
// first, then DEA semantic rename (lib/readable.mjs), then JSX rebuild so
// renamed bindings survive into JSX. Readable copy only — shipped code,
// dist build and verify never read this. Any webcrack failure (missing
// optional dep, unsupported Node, native isolated-vm unavailable, timeout,
// size cap) falls back to the plain readable copy with a note; decode
// success is never affected.
import { Worker } from 'node:worker_threads';
import { makeReadable } from './readable.mjs';
import { runWakaru } from './wakaru-readable.mjs';

export const WEBCRACK_MAX_BYTES = 2 * 1024 * 1024;
export const WEBCRACK_TIMEOUT_MS = 30000;

const nodeSupported = () => {
  const major = Number(process.versions.node.split('.')[0]);
  return major === 22 || major === 24; // webcrack 2.16.0 engines
};

function runWebcrack(code, { jsx = true, unpack = true, timeoutMs = WEBCRACK_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL('./webcrack-worker.mjs', import.meta.url), {
        workerData: { code, jsx, unpack },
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

// Signal gate (fast path): webcrack/Wakaru spawn+import costs ~0.5-1s per
// module regardless of size, so plain modules must not pay it. Webcrack
// runs only on obfuscation signals (or JSX createElement for the rebuild
// pass); Wakaru only on bundle/transpiler signals or a supplied sourcemap.
// Plain minified code goes straight to DEA rename. Force with
// opts.forceReadableTools / forceWebcrack / forceWakaru or
// DEA_FORCE_READABLE_TOOLS=1. Skips are recorded in the rename-map notes.
export function detectReadableSignals(code) {
  const hexEscapes = (code.match(/\\x[0-9a-fA-F]{2}/g) || []).length;
  const uniEscapes = (code.match(/\\u[0-9a-fA-F]{4}/g) || []).length;
  const obfuscation =
    (code.match(/_0x[0-9a-fA-F]{3,}/g) || []).length >= 2 ||
    /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k/.test(code) || // Dean Edwards packer
    /\bFunction\s*\(\s*['"][^'"]{200,}['"]\s*\)\s*\(/.test(code) ||
    hexEscapes >= 12 || uniEscapes >= 12 ||
    (hexEscapes + uniEscapes >= 6 && (hexEscapes + uniEscapes) * 4 > code.length / 100);
  const bundle =
    /__webpack_(require|modules|module_cache|exports)__|webpackChunk|__webpack_require__/.test(code) ||
    /__commonJS|__esm\b|__toESM|__toCommonJS|__export\s*\(|__defProp|__copyProps|__reExport/.test(code) ||
    /regeneratorRuntime|_asyncToGenerator|asyncGeneratorStep|_classCallCheck|_createClass|_interopRequire|_slicedToArray|_defineProperty\s*\(\s*exports/.test(code) ||
    /parcelRequire|System\.register\s*\(|__turbopack|turbopack/.test(code) ||
    (code.match(/function\s*\(\s*require\s*,\s*module\s*,\s*exports\s*\)/g) || []).length >= 2; // browserify
  const jsx = /createElement\s*\(|\bjsx\s*\(|\bjsxs\s*\(|_jsx\b|_jsxs\b/.test(code);
  return { obfuscation, bundle, jsx };
}

// Returns makeReadable's shape plus webcrack/wakaru stage info.
// Pipeline: sourcemap name recovery (Wakaru -m, when a map is supplied) ->
// webcrack deobfuscate/unminify (no unpack; Wakaru unpacks modern bundlers)
// -> Wakaru unpack/decompile -> DEA semantic rename -> JSX rebuild.
// Each stage falls back independently with a note; never throws.
export async function makeReadableEnhanced(src, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? WEBCRACK_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? WEBCRACK_MAX_BYTES;
  const webcrackInfo = { applied: false, bundleModules: 0, notes: [] };
  const wakaruInfo = { applied: false, modules: 0, notes: [] };
  const gateNotes = [];
  const forceAll = opts.forceReadableTools || process.env.DEA_FORCE_READABLE_TOOLS === '1';
  const signals = detectReadableSignals(src);
  let code = src;

  // Stage 0: sourcemap identifier recovery (whole-file groups only, caller
  // passes the map only when the slice aligns with the shipped file).
  if (opts.sourceMap && !opts.forceWakaruFail) {
    const rec = await runWakaru(code, { sourceMap: opts.sourceMap, timeoutMs, maxBytes: Math.max(maxBytes, code.length) });
    if (rec.ok) { code = rec.code; wakaruInfo.applied = true; wakaruInfo.modules = rec.modules; wakaruInfo.notes.push('sourcemap identifier recovery applied'); }
    else wakaruInfo.notes.push(...rec.notes);
  }

  // Stage 1: webcrack deobfuscate/unminify (unpack left to Wakaru).
  if (!signals.obfuscation && !forceAll && !opts.forceWebcrack) {
    const n = 'webcrack skipped by gate: no obfuscation signals; plain readable copy used';
    webcrackInfo.notes.push(n); gateNotes.push(n);
  } else if (opts.forceFail || process.env.DEA_DISABLE_WEBCRACK === '1') {
    webcrackInfo.notes.push('webcrack fallback: disabled; plain readable copy used');
  } else if (!nodeSupported()) {
    webcrackInfo.notes.push(`webcrack fallback: unsupported Node ${process.versions.node} (webcrack needs 22 or 24); plain readable copy used`);
  } else if (Buffer.byteLength(code) > maxBytes) {
    webcrackInfo.notes.push(`webcrack fallback: size cap ${maxBytes} bytes exceeded; plain readable copy used`);
  } else {
    const first = await runWebcrack(code, { jsx: false, unpack: false, timeoutMs });
    if (first.ok && first.code) { code = first.code; webcrackInfo.applied = true; }
    else webcrackInfo.notes.push(`webcrack fallback: ${first.error || 'empty output'}; plain readable copy used`);
  }

  // Stage 2: Wakaru unpack/decompile, bundle/transpiler signals only
  // (sourcemap recovery above already ran when a map was supplied).
  // On failure, webcrack unpack is the fallback for webpack/browserify.
  const bundleSignal = signals.bundle || detectReadableSignals(code).bundle;
  const wak = (!bundleSignal && !forceAll && !opts.forceWakaru)
    ? null
    : await runWakaru(code, { timeoutMs, forceFail: opts.forceWakaruFail });
  if (!wak) {
    const n = 'wakaru skipped by gate: no bundle/transpiler signals; plain readable copy used';
    wakaruInfo.notes.push(n); gateNotes.push(n);
  } else if (wak.ok) {
    code = wak.code; wakaruInfo.applied = true; wakaruInfo.modules = wak.modules;
  } else {
    wakaruInfo.notes.push(...wak.notes);
    if (webcrackInfo.applied || nodeSupported()) {
      const unpackPass = await runWebcrack(code, { jsx: false, unpack: true, timeoutMs });
      if (unpackPass.ok && unpackPass.modules?.length) {
        code = composeBundle(unpackPass.modules);
        webcrackInfo.applied = true;
        webcrackInfo.bundleModules = unpackPass.modules.length;
        webcrackInfo.bundleType = unpackPass.bundleType || null;
      }
    }
  }

  // Stage 3: DEA semantic rename.
  const rd = makeReadable(code);

  // Stage 4: JSX rebuild on the renamed code.
  let finalCode = rd.code;
  const notes = [];
  if (detectReadableSignals(rd.code).jsx && nodeSupported() && !opts.forceFail
      && process.env.DEA_DISABLE_WEBCRACK !== '1' && Buffer.byteLength(rd.code) <= maxBytes) {
    const jsxPass = await runWebcrack(rd.code, { jsx: true, unpack: false, timeoutMs });
    if (jsxPass.ok && jsxPass.code && jsxPass.code !== rd.code) {
      finalCode = jsxPass.code;
      if (!webcrackInfo.applied) { webcrackInfo.applied = true; webcrackInfo.notes.push('webcrack JSX rebuild applied'); }
    } else if (!jsxPass.ok) notes.push(`JSX rebuild skipped: ${jsxPass.error}`);
  }
  return { ...rd, code: finalCode, notes: [...rd.notes, ...gateNotes, ...notes],
    webcrack: webcrackInfo, wakaru: wakaruInfo };
}
