// Wakaru (Apache-2.0, pionxzh/wakaru) readable transform: unpack modern
// bundlers (webpack/esbuild/Vite/Rollup/Turbopack/browserify), recover
// transpiler helpers, and recover identifier names from a source map.
// Runs the pinned optional @wakaru/cli binary on temp files with a timeout;
// no network. Any failure returns {ok:false} and the caller falls back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

export const WAKARU_TIMEOUT_MS = 30000;
export const WAKARU_MAX_BYTES = 4 * 1024 * 1024;

function wakaruBin() {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('@wakaru/cli/package.json');
    const bin = path.join(path.dirname(pkg), 'bin', 'wakaru');
    return fs.existsSync(bin) ? bin : null;
  } catch { return null; }
}

const run = (bin, args, timeoutMs) => new Promise((resolve) => {
  execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

function compose(dir) {
  const files = [];
  const walk = (d, rel = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(d, e.name), path.join(rel, e.name));
      else if (/\.(m?js|jsx|tsx?|vue)$/.test(e.name)) files.push(path.join(rel, e.name));
    }
  };
  walk(dir);
  files.sort((a, b) => (path.basename(a) === 'entry.js' ? -1 : path.basename(b) === 'entry.js' ? 1 : a.localeCompare(b)));
  return files.map((rel) => ({ path: rel, code: fs.readFileSync(path.join(dir, rel), 'utf8') }));
}

// Returns {ok, code, modules, notes} — code is composed unpacked modules
// (or the single decompiled file). Never throws.
export async function runWakaru(code, opts = {}) {
  const fail = (reason) => ({ ok: false, code: null, modules: 0, notes: [`wakaru fallback: ${reason}`] });
  if (opts.forceFail || process.env.DEA_DISABLE_WAKARU === '1') return fail('disabled');
  const maxBytes = opts.maxBytes ?? WAKARU_MAX_BYTES;
  if (Buffer.byteLength(code) > maxBytes) return fail(`size cap ${maxBytes} bytes exceeded`);
  const bin = wakaruBin();
  if (!bin) return fail('@wakaru/cli optional dependency unavailable on this platform');
  const timeoutMs = opts.timeoutMs ?? WAKARU_TIMEOUT_MS;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-wakaru-'));
  try {
    const input = path.join(tmp, 'input.js');
    fs.writeFileSync(input, code);
    const args = [input, '--unpack', '-o', path.join(tmp, 'out')];
    if (opts.sourceMap) {
      const mapPath = path.join(tmp, 'input.js.map');
      fs.writeFileSync(mapPath, typeof opts.sourceMap === 'string' ? opts.sourceMap : JSON.stringify(opts.sourceMap));
      args.push('-m', mapPath);
    }
    const { err, stderr } = await run(bin, args, timeoutMs);
    if (err) return fail(err.killed ? `timeout after ${timeoutMs}ms` : String(stderr || err.message).slice(0, 300));
    const outDir = path.join(tmp, 'out');
    if (!fs.existsSync(outDir)) return fail('no output produced');
    const modules = compose(outDir);
    if (!modules.length) return fail('no modules produced');
    const composed = modules.length === 1 ? modules[0].code
      : modules.map((m) => `// ---- unpacked module: ${m.path} ----\n${m.code}`).join('\n\n');
    return { ok: true, code: composed, modules: modules.length, notes: [] };
  } catch (e) {
    return fail(String(e.message || e).slice(0, 300));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
