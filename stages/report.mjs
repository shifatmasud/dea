// Write report.md and README.md for the output repo, plus copy serve-local.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, write, readJSON, writeJSON } from '../lib/util.mjs';

export const DEPLOY_MD = `## Deploy\n\nThis repo is a static site project. No dependencies.\n\n- \`npm install && npm run build\` writes the site to \`dist/\` (pages, JS, CSS, shaders, wasm, images, fonts, models), with links to the original site rewritten to local paths.\n- \`npm run preview\` serves \`dist/\` at http://localhost:4173/. \`npm run dev\` builds, then previews.\n- Vercel: import this repo from GitHub. Keep every setting at its default; \`vercel.json\` sets build command \`npm run build\` and output \`dist\`. Each push to main redeploys.\n- Fallback: \`node serve-local.mjs\` serves the raw snapshot at http://localhost:4321/ and fetches anything missing from the live site.\n- Anything the decode never saw (pages not visited, files loaded only after clicks) is not in \`dist/\` and will 404.\n`;

const fmt = (r) => Object.entries(r).filter(([k]) => !['stage', 'ok', 'status', 'note', 'error', 'skipped', 'ms'].includes(k)).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join(', ');
export const statusOf = (r) => (!r.ok ? 'failed' : r.skipped ? 'skipped' : r.status || 'done');

export function report(out, cfg, results) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'), { pages: {}, files: {}, blocked: [], pending: [] });
  const det = readJSON(path.join(out, 'runtime', 'detect.json'), {});
  const split = readJSON(path.join(out, 'modules', 'split.json'), {});
  const gpu = readJSON(path.join(out, 'runtime', 'webgpu.json'));
  const files = Object.values(man.files);
  const bytes = files.reduce((a, f) => a + f.bytes, 0);
  const gl = [];
  const rdir = path.join(out, 'runtime');
  for (const tag of fs.existsSync(rdir) ? fs.readdirSync(rdir) : []) {
    if (!fs.statSync(path.join(rdir, tag)).isDirectory()) continue;
    for (const vp of fs.readdirSync(path.join(rdir, tag))) { const r = readJSON(path.join(rdir, tag, vp, 'report.json')); if (r) gl.push({ tag, vp, title: r.dom?.title, ctx: (r.gl?.contexts || []).map((c) => c.type).join(','), programs: r.gl?.programs || 0, draws: r.gl?.draws || 0, frames: r.gl?.frames || 0, shaders: r.gl?.shaderCount || 0, reqs: (r.responses || []).length, err: r.gotoErr }); }
  }
  let md = `# ${new URL(cfg.url).host} decoded by DEA\n\n`;
  if (man.source === 'HAR import') md += `**source: HAR import** (decoded from a HAR Shifat captured; cookies, auth headers and tokens stripped; runtime stages ran against an offline replay)\n\n`;
  md += `Source: ${cfg.url}  \nCollected: ${man.collectedAt || '?'}  \nDEA run: ${new Date().toISOString()}\n\n`;
  md += `Client-side code only, as any visitor's browser receives it. No server code, no logins, nothing behind auth. Private study copy: do not publish or deploy.\n\n`;
  md += `## Stages\n\n| Stage | Status | Details |\n|---|---|---|\n`;
  for (const r of results) md += `| ${r.stage} | ${statusOf(r)} | ${[r.error, r.note, fmt(r)].filter(Boolean).join('. ').replace(/\|/g, '/')} |\n`;
  md += `\n## What the site is built with\n\n`;
  md += (det.signals || []).map((s) => `- **${s.name}** (${s.kind}): ${s.why}`).join('\n') || '- Nothing specific detected (plain HTML/CSS/JS, or unknown).';
  md += `\n- Bundler / format: ${det.bundler || '?'}; shape: ${det.shape || '?'}; first-party JS files: ${det.firstPartyJs ?? '?'}\n`;
  md += `- WebGL: ${det.webgl ? 'yes' : 'no'}; WebGPU: ${det.webgpu ? 'yes' : 'no'}${gpu ? (gpu.pages.some((p) => p.adapter) ? ' (captured at runtime)' : ' (**static-only**: no WebGPU adapter on the runner; WGSL pulled from the JS)') : ''}; WebAssembly: ${det.wasm ? 'yes' : 'no'}\n`;
  md += `\n## Collected\n\n- Pages: ${Object.keys(man.pages).length} (${Object.keys(man.pages).join(', ')})\n- Shipped files: ${files.length}, ${(bytes / 1e6).toFixed(2)} MB (JS ${files.filter((f) => /javascript/.test(f.ct) || /\.m?js$/.test(f.path)).length}, CSS ${files.filter((f) => /css/.test(f.ct)).length})\n- Assets (images, fonts, media, models): ${files.filter((f) => f.asset).length}, ${(files.filter((f) => f.asset).reduce((a, f) => a + f.bytes, 0) / 1e6).toFixed(2)} MB\n`;
  if (man.blocked?.length) md += `- **Blocked by site protection** (not bypassed): ${man.blocked.map((b) => `${b.url} @ ${b.viewport} ("${b.title}")`).join('; ')}\n`;
  if (man.pending?.length) md += `- Not visited (page cap or time limit), run again with resume: ${man.pending.join(', ')}\n`;
  if (man.skipped?.length) md += `- Skipped: ${man.skipped.map((s) => `${s.url} (${s.why})`).join('; ')}\n`;
  if (man.banners?.length) md += `- Cookie banners closed: ${man.banners.map((b) => `"${b.pressed}"`).join(', ')}\n`;
  md += `\n## Runtime per page\n\n| Page | Viewport | Title | Graphics contexts | Programs | Draw calls | Frames | Compiled shaders | Requests |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const g of gl) md += `| ${g.tag} | ${g.vp} | ${(g.title || '').replace(/\|/g, '/').slice(0, 60)} | ${g.ctx || '-'} | ${g.programs} | ${g.draws} | ${g.frames} | ${g.shaders} | ${g.reqs} |\n`;
  md += `\n## Code\n\n- Modules: ${split.modules ?? 0} (see modules/INDEX.tsv). Classes found: ${split.classes ?? 0}. Readable copies: ${split.readableModules ?? 0} module(s), ${split.renames ?? 0} guessed rename(s), ${split.components ?? 0} component hint(s), webcrack-cleaned ${split.webcrackApplied ?? 0} (fallback ${split.webcrackFallbacks ?? 0}), wakaru-unpacked ${split.wakaruApplied ?? 0} (fallback ${split.wakaruFallbacks ?? 0}) (modules/_readable/, rename-map.json; guessed names, not original).\n- Shaders from the code: ${split.glslStatic ?? 0} GLSL, ${split.wgslStatic ?? 0} WGSL. Compiled at runtime: ${split.runtimeGlsl ?? 0} GLSL, ${split.runtimeWgsl ?? 0} WGSL.\n`;
  if (split.problems?.length) md += `- Problems: ${split.problems.join('; ')}\n`;
  md += `\n## Layout\n\n- source/pages: HTML as served. source/shipped/<host>/: every JS/CSS/wasm file byte for byte. source/original/: files recovered from public source maps (if any). source/manifest.json: URL to file map.\n- modules/: app/ and vendor/ modules (prettified), _pretty/ whole-file prettified copies, _readable/ webcrack-cleaned semantic-rename reading copies + rename-map.json (guessed names, webcrack fallback noted per module), INDEX.tsv, class_inventory.md, _analysis/toplevel.tsv.\n- shaders/: static/ (from the code), runtime/ (captured live as compiled, with programs.json pairing), INDEX.tsv (kind, uniforms, hash).\n- tokens/: tokens.json (dot notation, per breakpoint), tokens.flat.json, tokens.css, site-vars.json.\n- runtime/: per page and viewport: report.json, styles.json, rendered.html, dom_outline.txt, tech.json, screenshots. Plus detect.json and tech summaries.\n- wasm/: binaries info, agent-readable WAT (chunked gzipped parts + INDEX.tsv function map for large binaries), unity.json for Unity builds.\n- package.json, scripts/, vercel.json: deploy-ready static build. \`npm run build\` writes dist/. See README "Deploy".\n- serve-local.mjs: fallback local preview, \`node serve-local.mjs\` then open http://localhost:4321/ (127.0.0.1 only).\n`;
  write(path.join(out, 'report.md'), md);
  write(path.join(out, 'README.md'), `# ${cfg.slug} (PRIVATE)\n\n**Keep this repository private.** Client-side code of ${cfg.url}, collected by DEA for Shifat's personal study. The code belongs to its owners. Do not redistribute or make public. Any deploy is a private preview for Shifat only (pages carry noindex).\n\nStart with [report.md](report.md). Agents: [AGENTS.md](AGENTS.md).\n\n${DEPLOY_MD}`);
  fs.copyFileSync(path.join(ROOT, 'templates', 'serve-local.mjs'), path.join(out, 'serve-local.mjs'));
  writeJSON(path.join(out, 'dea.run.json'), { url: cfg.url, at: new Date().toISOString(), results });
  return { status: 'done' };
}
