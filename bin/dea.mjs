#!/usr/bin/env node
// DEA (Decode Anything). Shifat's private white-hat frontend decoder.
// Usage:
//   dea decode <url> [--out dir] [--stages collect,sourcemaps,split,tokens,...] [--config file]
//                    [--har file.har] [--resume] [--publish] [--repo name] [--max-pages n] [--budget minutes]
//                    [--json] [--pages /,/about] [--depth n]
// Every stage runs on its own with a timeout. One failing stage never stops the rest.
// Exit codes: 0 done, 10 partial (something skipped by limits, blocked or failed but output exists),
//             20 failed (nothing collected), 30 publish failed, 2 usage, 1 crash.
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig, log, stage, writeJSON, readJSON } from '../lib/util.mjs';
import { collect } from '../stages/collect.mjs';
import { assets } from '../stages/assets.mjs';
import { site } from '../stages/site.mjs';
import { verify } from '../stages/verify.mjs';
import { sourcemaps } from '../stages/sourcemaps.mjs';
import { detect } from '../stages/detect.mjs';
import { split } from '../stages/split.mjs';
import { tokens } from '../stages/tokens.mjs';
import * as tech from '../stages/tech.mjs';
import { report, statusOf } from '../stages/report.mjs';
import { publish } from '../stages/publish.mjs';
import { loadHar, harToSource } from '../lib/har.mjs';
import { publishBlockReason } from '../lib/publish-guard.mjs';
import { writeAgentFiles } from '../lib/agent.mjs';

const ALL = ['collect', 'assets', 'sourcemaps', 'detect', 'split', 'tokens', 'webgpu', 'wasm', 'workers', 'audio', 'canvas', 'dom', 'site', 'verify', 'report', 'publish'];
const TIMEOUT_MIN = { collect: 0, assets: 20, site: 6, verify: 10, sourcemaps: 10, detect: 2, split: 20, tokens: 5, webgpu: 2, wasm: 10, workers: 5, audio: 2, canvas: 2, dom: 2, report: 2, publish: 15 };

function args(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) { const k = argv[i]; if (k.startsWith('--')) { const n = k.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; a[n] = v; } else a._.push(k); }
  return a;
}

function withTimeout(p, min, name) {
  if (!min) return p;
  let t; const timer = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${name} timed out after ${min} min`)), min * 60000); });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

// HAR mode: the same file can arrive twice (with and without a query). Keep one copy.
function dedupeFiles(out) {
  const mp = path.join(out, 'source', 'manifest.json'); const m = readJSON(mp); if (!m) return;
  const seen = new Map();
  for (const [u, f] of Object.entries(m.files)) {
    const k = u.split('?')[0] + '|' + f.bytes; const prev = seen.get(k);
    if (!prev) { seen.set(k, u); continue; }
    const drop = u.includes('?') ? u : prev; const keep = drop === u ? prev : u;
    if (m.files[drop].path !== m.files[keep].path) fs.rmSync(path.join(out, m.files[drop].path), { force: true });
    delete m.files[drop]; seen.set(k, keep);
  }
  writeJSON(mp, m);
}

async function main() {
  const a = args(process.argv.slice(2));
  const [cmd, rawUrl] = a._;
  if (cmd !== 'decode' || !rawUrl) { console.log('usage: dea decode <url> [--out dir] [--stages list] [--har file] [--resume] [--publish] [--repo name]'); process.exit(2); }
  const url = /^https?:\/\//.test(rawUrl) ? rawUrl : 'https://' + rawUrl;
  const cfg = loadConfig(url, a.config);
  if (a['max-pages']) cfg.maxPages = +a['max-pages'];
  if (a.budget) cfg.timeBudgetMin = +a.budget;
  if (a.pages && a.pages !== true) cfg.pages = String(a.pages).split(',').map((x) => x.trim()).filter(Boolean);
  if (a.depth != null && a.depth !== true) cfg.discover = +a.depth;
  if (a.json) { const orig = console.log; console.log = (...x) => process.stderr.write(x.join(' ') + '\n'); globalThis.__out = orig; }
  const out = path.resolve(a.out || path.join('out', cfg.slug));
  fs.mkdirSync(out, { recursive: true });
  let stages = a.stages ? String(a.stages).split(',') : ALL.filter((s) => s !== 'publish');
  if (a.publish && !stages.includes('publish')) stages.push('publish');
  let har = null;
  if (a.har) {
    har = loadHar(a.har);
    const m = harToSource(har, cfg, out);
    cfg.pages = Object.keys(m.pages).length ? Object.keys(m.pages) : cfg.pages;
    cfg.discover = 0;
  }
  log(`DEA decode ${url} -> ${out} [${stages.join(', ')}]${har ? ' (HAR import)' : ''}`);
  const prevResults = readJSON(path.join(out, 'dea.run.json'))?.results || [];
  const results = [];
  const run = async (name, fn) => {
    if (!stages.includes(name)) { const p = prevResults.find((r) => r.stage === name); if (p) results.push(p); return; }
    const r = await stage(name)(() => withTimeout(Promise.resolve().then(fn), TIMEOUT_MIN[name], name))();
    results.push(r);
    writeJSON(path.join(out, 'dea.run.json'), { url, results });
  };
  await run('collect', () => collect(cfg, out, { resume: !!a.resume, har }));
  if (har) dedupeFiles(out);
  if (!fs.existsSync(path.join(out, 'source', 'manifest.json'))) { log('nothing collected; writing report only'); }
  else {
    await run('assets', () => assets(out, cfg, { har }));
    await run('sourcemaps', () => sourcemaps(out));
    await run('detect', () => detect(out));
    await run('split', () => split(out));
    await run('tokens', () => tokens(out, cfg));
    for (const t of ['webgpu', 'wasm', 'workers', 'audio', 'canvas', 'dom']) await run(t, () => tech[t](out));
    await run('site', () => site(out, cfg));
    await run('verify', () => verify(out, cfg));
  }
  if (har) results.unshift({ stage: 'source', ok: true, status: 'done', note: 'source: HAR import (secrets stripped; replayed offline, no live requests)', entries: har.entries });
  await run('report', () => { report(out, cfg, results); return writeAgentFiles(out, cfg, results); });
  if (stages.includes('publish')) {
    // Issue #33: a collect-failed / no-index decode never publishes over a
    // previous good one; the report must not predict a publish that the
    // guard will skip.
    const blocked = publishBlockReason(results, readJSON(path.join(out, 'source', 'manifest.json')));
    const owner = process.env.DEA_OWNER || ''; const name = a.repo || cfg.repo || `${cfg.slug}-dea`;
    const pre = blocked
      ? { stage: 'publish', ok: true, status: 'partial', skipped: true, pushed: false, repo: null, visibility: 'private', note: `publish skipped: ${blocked}; previous decode preserved` }
      : { stage: 'publish', ok: true, status: 'done', repo: owner ? `https://github.com/${owner}/${name}` : name, visibility: 'private' };
    report(out, cfg, [...results, pre]); writeAgentFiles(out, cfg, [...results, pre]);
  }
  await run('publish', () => publish(out, cfg, { repo: a.repo, results }));
  const pub = results.find((r) => r.stage === 'publish');
  const core = results.filter((r) => ['collect', 'source', 'split', 'tokens'].includes(r.stage));
  const anyNotDone = results.some((r) => r.stage !== 'publish' && ['failed', 'partial'].includes(statusOf(r)));
  const collected = fs.existsSync(path.join(out, 'source', 'manifest.json')) && core.some((r) => r.ok);
  const status = !collected ? 'failed' : anyNotDone ? 'partial' : 'done';
  const code = pub && !pub.ok ? 30 : status === 'failed' ? 20 : status === 'partial' ? 10 : 0;
  const summary = { status, exitCode: code, site: url, slug: cfg.slug, source: har ? 'har' : 'live', out, repo: pub?.repo || null, stages: results.map((r) => ({ stage: r.stage, status: statusOf(r), reason: r.error || r.note || undefined })) };
  if (a.json) globalThis.__out(JSON.stringify(summary));
  else { console.log('\nSUMMARY'); for (const r of results) console.log(`${r.stage.padEnd(11)} ${statusOf(r).padEnd(8)} ${r.error || r.note || ''}`); if (pub?.repo) console.log('repo: ' + pub.repo); console.log('status: ' + status); }
  fs.writeFileSync(path.join(path.dirname(out), `${cfg.slug}.result.json`), JSON.stringify(summary, null, 1));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `repo=${pub?.repo || ''}\nout=${out}\nslug=${cfg.slug}\nstatus=${status}\n`);
  process.exitCode = code;
}

main().then(() => process.exit(process.exitCode || 0), (e) => { console.error(e); process.exit(1); });
