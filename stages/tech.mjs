// Optional modern-tech stages. Each reads the per-page tech.json files written by collect,
// writes its own folder, and returns { skipped: true } when the site does not use that tech.
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { createRequire } from 'node:module';
import { write, writeJSON, readJSON, urlToRel, log } from '../lib/util.mjs';
import { chunkWat, unityMetadata } from '../lib/agent-readable.mjs';

const require = createRequire(import.meta.url);

function techFiles(out) {
  const rdir = path.join(out, 'runtime'); const res = [];
  for (const tag of fs.existsSync(rdir) ? fs.readdirSync(rdir) : []) {
    if (!fs.statSync(path.join(rdir, tag)).isDirectory()) continue;
    for (const vp of fs.readdirSync(path.join(rdir, tag))) { const t = readJSON(path.join(rdir, tag, vp, 'tech.json')); if (t) res.push({ tag, vp, t }); }
  }
  return res;
}

// Status rule (Shifat 2026-12-31): static WGSL extraction success counts done,
// with an honest note that no runtime adapter capture happened on the runner.
// Partial only when extraction is incomplete/failed or required capture is missing.
export function classifyWebgpu({ runtimeCount = 0, staticWgsl = 0, runtimeWgsl = 0, probe = [], splitProblems = [] } = {}) {
  const probeNote = probe.length ? ` (${probe.join(', ')})` : '';
  if (runtimeCount > 0) return { status: 'done', mode: 'runtime', wgsl: runtimeWgsl + staticWgsl };
  if (splitProblems.length) return { status: 'partial', mode: 'static-only', wgsl: staticWgsl, note: `WGSL extraction incomplete: ${splitProblems.length} module parse problem(s) may hide shaders; no WebGPU adapter capture on the runner${probeNote}` };
  if (staticWgsl > 0 || runtimeWgsl > 0) return { status: 'done', mode: 'static-only', wgsl: staticWgsl + runtimeWgsl, note: `no WebGPU adapter on the runner${probeNote}; WGSL extracted statically from JS` };
  return { status: 'partial', mode: 'static-only', wgsl: 0, note: `WebGPU used but no WGSL extracted statically or at runtime; no WebGPU adapter capture on the runner${probeNote}` };
}

export async function webgpu(out) {
  const tf = techFiles(out);
  const split = readJSON(path.join(out, 'modules', 'split.json'), {});
  const used = tf.filter(({ t }) => t.gpu && (t.gpu.requested || t.gpu.wgsl));
  if (!used.length && !split.wgslStatic) return { skipped: true, note: 'no WebGPU use found' };
  const probe = [...new Set(tf.map(({ t }) => t.gpuProbe))];
  const runtime = used.filter(({ t }) => t.gpu.adapter);
  const summary = { pages: used.map(({ tag, vp, t }) => ({ page: tag, viewport: vp, ...t.gpu })), runnerAdapter: probe, staticWgsl: split.wgslStatic || 0, runtimeWgsl: split.runtimeWgsl || 0 };
  writeJSON(path.join(out, 'runtime', 'webgpu.json'), summary);
  const verdict = classifyWebgpu({ runtimeCount: runtime.length, staticWgsl: split.wgslStatic || 0, runtimeWgsl: split.runtimeWgsl || 0, probe, splitProblems: split.problems || [] });
  if (runtime.length) return { ...verdict, pipelines: runtime.reduce((a, { t }) => a + t.gpu.renderPipelines + t.gpu.computePipelines, 0) };
  return verdict;
}

function langHints(buf) {
  const s = buf.toString('latin1');
  const h = [];
  if (/__wbindgen|wasm-bindgen/.test(s)) h.push('Rust (wasm-bindgen)');
  else if (/rustc|\/rustc\/|core::panicking|\.rs\b/.test(s)) h.push('Rust');
  if (/emscripten|_emscripten_|__em_js|EMSCRIPTEN/.test(s)) h.push('C/C++ (Emscripten)');
  if (/go\.buildid|runtime\.gopanic|syscall\/js/.test(s)) h.push('Go');
  if (/tinygo/i.test(s)) h.push('TinyGo');
  if (/~lib\/|AssemblyScript/.test(s)) h.push('AssemblyScript');
  if (/zig\b|std\.builtin/.test(s)) h.push('Zig');
  if (/clang version|\bLLVM\b/.test(s) && !h.length) h.push('C/C++ (clang)');
  if (/\.NET|mono_wasm|dotnet/.test(s)) h.push('.NET (Blazor/Mono)');
  const prod = s.match(/producers[\s\S]{0,200}/); if (prod) h.push('producers: ' + prod[0].replace(/[^\x20-\x7e]+/g, ' ').slice(0, 120));
  return [...new Set(h)];
}

export async function wasm(out) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  const tf = techFiles(out);
  const binaries = Object.entries(man.files).filter(([u, f]) => /\.wasm(\?|$)/i.test(u) || /wasm/.test(f.ct));
  const runtimeMods = tf.flatMap(({ tag, t }) => (t.wasm || []).map((w) => ({ page: tag, ...w })));
  if (!binaries.length && !runtimeMods.length) return { skipped: true, note: 'no WebAssembly found' };
  let wabt = null; try { wabt = await require('wabt')(); } catch (e) { log('wabt not available: ' + e.message); }
  const jsFiles = Object.entries(man.files).filter(([u, f]) => /javascript/.test(f.ct) || /\.m?js(\?|$)/.test(u));
  const rows = []; let wat = 0;
  for (const [u, f] of binaries) {
    const buf = fs.readFileSync(path.join(out, f.path));
    const name = path.basename(f.path).replace(/\.wasm.*$/, '');
    const row = { url: u, file: f.path, bytes: buf.length, hints: langHints(buf), imports: [], exports: [], memory: null, glue: [] };
    try { const m = new WebAssembly.Module(buf); row.imports = WebAssembly.Module.imports(m); row.exports = WebAssembly.Module.exports(m); row.customSections = ['name', 'producers', 'sourceMappingURL', '.debug_info', 'target_features'].filter((s) => WebAssembly.Module.customSections(m, s).length); } catch (e) { row.error = 'compile failed: ' + e.message; }
    const mem = row.imports.find((i) => i.kind === 'memory') || row.exports.find((i) => i.kind === 'memory'); if (mem) row.memory = mem;
    const base = path.basename(new URL(u).pathname);
    row.glue = jsFiles.filter(([, j]) => { try { return fs.readFileSync(path.join(out, j.path), 'utf8').includes(base); } catch (e) { return false; } }).map(([ju]) => ju);
    // Agent-readable WAT at any size: chunked into <=240 KB parts with a
    // function index (name -> part/line), so a 23 MB Unity binary is as
    // readable as a small module instead of being skipped over 4 MB.
    if (wabt) {
      try {
        const mod = wabt.readWasm(buf, { readDebugNames: true }); mod.applyNames?.();
        const text = mod.toText({ foldExprs: false, inlineExport: false }); mod.destroy();
        const { parts, index, totalBytes } = chunkWat(text);
        if (parts.length === 1) { write(path.join(out, 'wasm', name + '.wat'), text); row.wat = `wasm/${name}.wat`; }
        else {
          // Gzipped parts: WAT text compresses ~10x, so a Unity-class
          // binary stays repo-sized; INDEX.tsv stays plain for agents.
          parts.forEach((p, i) => write(path.join(out, 'wasm', name, `part-${String(i + 1).padStart(4, '0')}.wat.gz`), zlib.gzipSync(p)));
          write(path.join(out, 'wasm', name, 'INDEX.tsv'), 'function\tpart\tline\n' + index.map((f) => `${f.name}\t${f.part}\t${f.line}`).join('\n'));
          row.wat = `wasm/${name}/INDEX.tsv`;
        }
        row.watParts = parts.length; row.watBytes = totalBytes; row.functions = index.length; wat++;
      } catch (e) { row.watError = e.message.slice(0, 200); }
    } else row.watError = 'wabt unavailable';
    rows.push(row);
  }
  // Unity metadata (product/company/version/build files) when present.
  const allFiles = Object.values(man.files).map((f) => ({ path: f.path, bytes: f.bytes || 0 }));
  let loaderText = '';
  for (const [, f] of jsFiles) { try { const t = fs.readFileSync(path.join(out, f.path), 'utf8'); if (/createUnityInstance|UnityLoader/.test(t)) loaderText += t.slice(0, 200000); } catch (e) {} }
  // Unity config (companyName/productName) usually lives in index.html.
  for (const p of Object.values(man.pages || {})) { try { loaderText += fs.readFileSync(path.join(out, p.path), 'utf8').slice(0, 200000); } catch (e) {} }
  const unity = unityMetadata(allFiles, loaderText);
  if (unity) writeJSON(path.join(out, 'wasm', 'unity.json'), unity);
  writeJSON(path.join(out, 'wasm', 'wasm.json'), { binaries: rows, runtimeInstances: runtimeMods, unity });
  const partial = rows.some((r) => r.watError || r.error) || (!binaries.length && runtimeMods.length);
  return { status: partial ? 'partial' : 'done', binaries: rows.length, wat, runtimeInstances: runtimeMods.length, hints: [...new Set(rows.flatMap((r) => r.hints.filter((h) => !h.startsWith('producers'))))].join(', '), note: !binaries.length ? 'WebAssembly instantiated from bytes not saved as a file (inline/base64)' : '' };
}

export async function workers(out) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  const tf = techFiles(out);
  const list = [];
  for (const { tag, t } of tf) {
    for (const w of t.workers || []) list.push({ page: tag, kind: 'worker', url: w.url, type: w.opts?.type || 'classic' });
    for (const w of t.sharedWorkers || []) list.push({ page: tag, kind: 'shared', url: w.url });
    for (const w of t.serviceWorkers || []) list.push({ page: tag, kind: 'service', url: w.url, scope: w.opts?.scope });
    for (const w of t.serviceWorkerRegs || []) list.push({ page: tag, kind: 'service (registered)', url: w.script, scope: w.scope });
    for (const w of t.worklets || []) list.push({ page: tag, kind: 'worklet ' + w.kind, url: w.url });
    for (const u of t.cdpWorkers || []) list.push({ page: tag, kind: 'worker (seen by devtools)', url: u });
  }
  const uniq = [...new Map(list.filter((w) => w.url).map((w) => [w.kind + w.url, w])).values()];
  if (!uniq.length) return { skipped: true, note: 'no workers, service workers or worklets' };
  let saved = 0;
  for (const w of uniq) {
    if (/^blob:|^data:/.test(w.url)) { w.saved = 'inline (blob/data URL): code lives in the main bundle'; continue; }
    let abs; try { abs = new URL(w.url, man.origin).href; } catch (e) { continue; }
    if (man.files[abs]) { w.saved = man.files[abs].path; saved++; continue; }
    try { const r = await fetch(abs, { headers: { 'user-agent': 'Mozilla/5.0 DEA' } }); if (r.ok) { const rel = path.join('source', 'workers', urlToRel(abs)); write(path.join(out, rel), Buffer.from(await r.arrayBuffer())); w.saved = rel; saved++; } } catch (e) { w.saved = 'fetch failed'; }
  }
  writeJSON(path.join(out, 'runtime', 'workers.json'), uniq);
  return { workers: uniq.length, saved };
}

export async function audio(out) {
  const tf = techFiles(out);
  const used = tf.filter(({ t }) => t.audio && t.audio.contexts);
  if (!used.length) return { skipped: true, note: 'no Web Audio contexts created' };
  const nodes = {}; let conns = 0;
  for (const { t } of used) { for (const [k, v] of Object.entries(t.audio.nodes)) nodes[k] = Math.max(nodes[k] || 0, v); conns = Math.max(conns, t.audio.connections); }
  writeJSON(path.join(out, 'runtime', 'webaudio.json'), { pages: used.map(({ tag, vp, t }) => ({ page: tag, viewport: vp, ...t.audio })), nodes, connections: conns });
  return { contexts: used.length, nodeTypes: Object.keys(nodes).length, note: 'headless autoplay: graphs built on user gesture may be missing' };
}

export async function canvas(out) {
  const tf = techFiles(out);
  const c2d = {}; let offscreen = 0;
  for (const { t } of tf) { for (const [k, v] of Object.entries(t.c2d || {})) c2d[k] = Math.max(c2d[k] || 0, v); offscreen = Math.max(offscreen, t.offscreen || 0); }
  if (!Object.keys(c2d).length && !offscreen) return { skipped: true, note: 'no Canvas 2D drawing or OffscreenCanvas' };
  writeJSON(path.join(out, 'runtime', 'canvas2d.json'), { opsPerPageMax: c2d, offscreenTransfers: offscreen });
  return { ops: Object.values(c2d).reduce((a, b) => a + b, 0), offscreen };
}

export async function dom(out) {
  const tf = techFiles(out);
  const comps = new Set(); let shadows = 0; const frames = [];
  for (const { tag, t } of tf) { (t.customElements || []).forEach((c) => comps.add(c)); shadows = Math.max(shadows, t.shadowRoots || 0); (t.iframes || []).forEach((f) => frames.push({ page: tag, ...f })); }
  if (!comps.size && !shadows && !frames.length) return { skipped: true, note: 'no web components, shadow DOM or iframes' };
  writeJSON(path.join(out, 'runtime', 'components.json'), { customElements: [...comps], shadowRootsMax: shadows, iframes: [...new Map(frames.map((f) => [f.src, f])).values()] });
  return { customElements: comps.size, shadowRoots: shadows, iframes: new Set(frames.map((f) => f.src)).size };
}
