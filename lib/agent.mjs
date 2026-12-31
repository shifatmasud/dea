// Agent-first outputs: root manifest.json (schema dea.manifest/v1), report.json, AGENTS.md.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, readJSON, writeJSON, write } from './util.mjs';

export const statusOf = (r) => (!r.ok ? 'failed' : r.skipped ? 'skipped' : r.status || 'done');
const STAT_SKIP = new Set(['stage', 'ok', 'status', 'note', 'error', 'skipped']);

function purposeOf(rel) {
  const rules = [
    [/^manifest\.json$/, 'Agent manifest (schema dea.manifest/v1). Read first.'],
    [/^report\.json$/, 'Machine-readable report: stages, stack, runtime, counts.'],
    [/^report\.md$/, 'Human report.'], [/^AGENTS\.md$/, 'How to read this repo.'], [/^README\.md$/, 'Privacy note and Deploy steps.'], [/^package\.json$/, 'Static site project: npm run dev / build / preview.'], [/^vercel\.json$/, 'Vercel import settings (build npm run build, output dist).'], [/^scripts\/build\.mjs$/, 'Builds dist/: the snapshot as a static site with local paths.'], [/^scripts\/preview\.mjs$/, 'Serves dist/ locally.'], [/^\.gitignore$/, 'Ignores dist/ and node_modules/.'],
    [/^serve-local\.mjs$/, 'Fallback local preview of the raw snapshot (127.0.0.1 only).'], [/^dea\.run\.json$/, 'Raw stage results of the last run.'],
    [/^source\/manifest\.json$/, 'URL -> file map of everything collected.'], [/^source\/maps\.json$/, 'Source maps found.'],
    [/^source\/pages\//, 'Page HTML as served.'], [/^source\/shipped\//, 'Shipped file, byte for byte (raw).'], [/^source\/original\//, 'Original source recovered from a public source map.'],
    [/^source\/maps\//, 'Source map file.'], [/^source\/workers\//, 'Worker / service worker script.'],
    [/^modules\/index\.json$/, 'One line per module: purpose, size, files.'], [/^modules\/graph\.json$/, 'Module graph: entry points, imports, exports, shader owners.'],
    [/^modules\/INDEX\.tsv$/, 'Module index (TSV).'], [/^modules\/class_inventory\.md$/, 'Every class with fields and methods.'], [/^modules\/split\.json$/, 'Split stats.'],
    [/^modules\/_pretty\//, 'Whole shipped file, prettified (split at the size cap).'], [/_analysis\/toplevel\.tsv$/, 'Top-level declarations with byte offsets.'],
    [/^modules\/.*vendor\//, 'Third-party module (prettified).'], [/^modules\/.*app\//, 'App module (prettified).'], [/^modules\//, 'Module (prettified).'],
    [/^shaders\/INDEX\.tsv$/, 'Shader index with uniforms/bindings.'], [/^shaders\/static\/glsl\//, 'GLSL shader found in the code.'], [/^shaders\/static\/wgsl\//, 'WGSL shader found in the code.'], [/^shaders\/runtime\//, 'Shader the browser compiled at runtime.'],
    [/^tokens\/tokens\.json$/, 'Design tokens, dot notation, per breakpoint.'], [/^tokens\/tokens\.css$/, 'Design tokens as CSS variables.'], [/^tokens\/tokens\.flat\.json$/, 'Design tokens, flat.'], [/^tokens\/site-vars\.json$/, "The site's own :root CSS variables."],
    [/^runtime\/detect\.json$/, 'Framework / bundler detection.'], [/^runtime\/[^/]+\.json$/, 'Tech summary.'], [/report\.json$/, 'Runtime report for one page and viewport.'], [/styles\.json$/, 'Computed style sample.'],
    [/rendered(_with_shadow)?\.html$/, 'Rendered DOM after scripts.'], [/dom_outline\.txt$/, 'DOM outline.'], [/tech\.json$/, 'Workers, wasm, WebGPU, audio, canvas use on this page.'], [/compiled_shaders\.json|wgsl_runtime\.json$/, 'Raw runtime shader capture.'], [/iframe_\d+\.html$/, 'Same-origin iframe document.'],
    [/^wasm\/wasm\.json$/, 'WebAssembly binaries: imports, exports, memory, glue, language hints.'], [/^wasm\/.*\.wat(\.gz)?$/, 'WebAssembly disassembly (WAT, gzipped chunk for large binaries).'], [/^wasm\/.*\/INDEX\.tsv$/, 'WASM function index: name to WAT part/line.'], [/^wasm\/unity\.json$/, 'Unity build metadata.'], [/shaders\/runtime\/.*programs\.json$/, 'Live vertex/fragment shader pairing.'],
  ];
  for (const [re, p] of rules) if (re.test(rel)) return p;
  return 'Other.';
}

function listFiles(out) {
  const files = []; const shots = {};
  (function rec(d) { for (const f of fs.readdirSync(d)) { if (f === '.git') continue; const p = path.join(d, f); const st = fs.statSync(p); if (st.isDirectory()) rec(p); else { const rel = path.relative(out, p).split(path.sep).join('/'); if (/\.png$/.test(rel)) { const k = path.dirname(rel); shots[k] = (shots[k] || 0) + 1; } else files.push({ path: rel, bytes: st.size, purpose: purposeOf(rel) }); } } })(out);
  for (const [dir, n] of Object.entries(shots)) files.push({ path: dir + '/*.png', bytes: 0, purpose: `${n} screenshots` });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function writeAgentFiles(out, cfg, results) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'), { pages: {}, files: {} });
  const det = readJSON(path.join(out, 'runtime', 'detect.json'), {});
  const split = readJSON(path.join(out, 'modules', 'split.json'), {});
  const tok = readJSON(path.join(out, 'tokens', 'tokens.flat.json'), {});
  const midx = readJSON(path.join(out, 'modules', 'index.json'), { modules: [] });
  let commit = ''; try { commit = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) {}
  const stages = results.map((r) => ({ stage: r.stage, status: statusOf(r), ...(r.error || r.note ? { reason: r.error || r.note } : {}), stats: Object.fromEntries(Object.entries(r).filter(([k]) => !STAT_SKIP.has(k))) }));
  const core = stages.filter((s) => ['collect', 'source', 'split', 'tokens'].includes(s.stage));
  const status = core.some((s) => s.status === 'failed') ? (core.every((s) => s.status === 'failed') ? 'failed' : 'partial') : core.some((s) => s.status === 'partial') ? 'partial' : 'done';
  const firstReport = (() => { const rd = path.join(out, 'runtime'); for (const t of fs.existsSync(rd) ? fs.readdirSync(rd) : []) { const d = path.join(rd, t); if (!fs.statSync(d).isDirectory()) continue; for (const v of fs.readdirSync(d)) { const r = readJSON(path.join(d, v, 'report.json')); if (r) return r; } } return null; })();
  const counts = { pages: Object.keys(man.pages).length, shippedFiles: Object.keys(man.files).length, shippedBytes: Object.values(man.files).reduce((a, f) => a + f.bytes, 0), modules: split.modules || 0, appModules: midx.modules.filter((m) => !m.vendor).length, vendorModules: midx.modules.filter((m) => m.vendor).length, classes: split.classes || 0, glslStatic: split.glslStatic || 0, wgslStatic: split.wgslStatic || 0, runtimeGlsl: split.runtimeGlsl || 0, runtimeWgsl: split.runtimeWgsl || 0, tokens: Object.keys(tok).length, originalFromMaps: (readJSON(path.join(out, 'source', 'maps.json'), []) || []).reduce((a, m) => a + m.withContent, 0) };
  const pub = results.find((r) => r.stage === 'publish');
  const report = { schema: 'dea.report/v1', site: cfg.url, source: man.source === 'HAR import' ? 'har' : 'live', status, stages, stack: { signals: det.signals || [], bundler: det.bundler, shape: det.shape, webgl: !!det.webgl, webgpu: !!det.webgpu, wasm: !!det.wasm }, counts, blocked: man.blocked || [], pending: man.pending || [], errors: man.errors || [], repo: pub?.repo || null };
  writeJSON(path.join(out, 'report.json'), report);
  const entry = { '1_manifest': 'manifest.json', '2_report': 'report.json', '3_module_map': 'modules/index.json', '4_graph': 'modules/graph.json', '5_tokens': 'tokens/tokens.json', '6_shaders': 'shaders/INDEX.tsv', '7_raw': 'source/manifest.json' };
  for (const [k, v] of Object.entries(entry)) if (!fs.existsSync(path.join(out, v))) delete entry[k];
  const manifest = { schema: 'dea.manifest/v1', dea: { version: '0.1.0', commit }, site: { url: cfg.url, slug: cfg.slug, title: firstReport?.dom?.title || '', pages: Object.keys(man.pages) }, decodedAt: new Date().toISOString(), source: report.source, status,
    stack: { frameworks: (det.signals || []).map((s) => s.name), bundler: det.bundler || '', shape: det.shape || '', webgl: !!det.webgl, webgpu: !!det.webgpu, wasm: !!det.wasm }, stages: stages.map(({ stage, status, reason }) => ({ stage, status, ...(reason ? { reason } : {}) })), counts, entry, files: [] };
  write(path.join(out, 'AGENTS.md'), agentsMd(cfg, manifest, midx));
  writeJSON(path.join(out, 'manifest.json'), manifest); // write once so it lists itself
  manifest.files = listFiles(out);
  writeJSON(path.join(out, 'manifest.json'), manifest);
  return { status, counts };
}

function agentsMd(cfg, m, midx) {
  const top = midx.modules.filter((x) => !x.vendor).sort((a, b) => b.bytes - a.bytes).slice(0, 12);
  return `# AGENTS.md: ${cfg.slug} (DEA output, private)

Client-side code of ${cfg.url}, decoded by DEA. Status: **${m.status}**. Source: ${m.source}. Stack: ${m.stack.frameworks.join(', ') || 'unknown'}; ${m.stack.bundler}; ${m.stack.shape}.

Read from summary to detail. Stop as soon as you have what you need.

1. \`manifest.json\`: site, stage statuses, counts, and every file with size and purpose. Schema: dea.manifest/v1.
2. \`report.json\` (or \`report.md\`): stack signals, runtime per page, what was blocked or skipped.
3. \`modules/index.json\`: one line per module (purpose, bytes, files). Pick modules here; do not open \`_pretty/\` first.
4. \`modules/graph.json\`: entry points, imports/exports between modules, which module owns which shader.
5. Files: \`modules/app/*\` (site code), \`modules/vendor/*\` (libraries), \`shaders/static/*\`, \`shaders/runtime/*\`, \`tokens/tokens.json\`, \`source/original/*\` (if source maps existed).

Rules for reading
- Files over 256 KB are split into \`.partN\` files. \`source/shipped/\` holds the raw bytes; prefer \`modules/\`.
- Module names are DEA guesses from class and function names; byte offsets in the first line point back to the shipped file.
- Token names are guesses; values are measured from computed styles.
- Runtime data comes from headless Chrome with SwiftShader. GPU timings are not real-device numbers.

Largest app modules
${top.map((x) => `- \`${x.module}\` (${Math.round(x.bytes / 1024)} KB): ${x.purpose}`).join('\n') || '- none'}

Deploy
- Root is a static site project. \`npm install && npm run build\` writes \`dist/\`; \`npm run preview\` serves it on port 4173.
- \`vercel.json\` holds the Vercel settings (framework none, build \`npm run build\`, output \`dist\`). Shifat imports and deploys it himself. Agents never touch Vercel.
- The repo must stay private.

Limits: public, client-side code only. Private study copy. Do not make public or redistribute.
`;
}
