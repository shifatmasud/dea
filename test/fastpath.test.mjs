// Fast path: heavy readable tools run only on signal; plain modules rename
// only. Collect/verify must not wait on networkidle2 (analytics/websocket
// trap). Shipped code untouched; success bar unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeReadableEnhanced, detectReadableSignals } from '../lib/webcrack-readable.mjs';
import { waitForQuiet } from '../lib/quiet.mjs';

const PLAIN = `const e=document.querySelector('.hero');e.addEventListener('click',(t)=>{t.preventDefault();e.classList.add('on')});`;

test('signals: plain minified module has no heavy-tool signals', () => {
  const s = detectReadableSignals(PLAIN);
  assert.equal(s.obfuscation, false);
  assert.equal(s.bundle, false);
  assert.equal(s.jsx, false);
});

test('signals: obfuscation, bundle, transpiler and JSX detected', () => {
  assert.equal(detectReadableSignals(`function _0xabc(){return ['a']}console[_0xabc()[0]]('x');`).obfuscation, true);
  assert.equal(detectReadableSignals(`eval(function(p,a,c,k,e,d){return p}('x',1,1,'y'.split('|')))`).obfuscation, true);
  assert.equal(detectReadableSignals(`var __webpack_modules__={};function __webpack_require__(id){}`).bundle, true);
  assert.equal(detectReadableSignals(`var __defProp=Object.defineProperty;var __export=(t,a)=>{};`).bundle, true);
  assert.equal(detectReadableSignals(`function _asyncToGenerator(n){return n}regeneratorRuntime.mark(f);`).bundle, true);
  assert.equal(detectReadableSignals(`React.createElement('div',null,'hi')`).jsx, true);
});

test('fastpath: plain module skips webcrack+wakaru, rename still applied, notes recorded', async () => {
  const t = Date.now();
  const out = await makeReadableEnhanced(PLAIN);
  assert.equal(out.webcrack.applied, false);
  assert.equal(out.wakaru.applied, false);
  assert.ok(out.webcrack.notes.some((n) => /skipped by gate/i.test(n)), JSON.stringify(out.webcrack.notes));
  assert.ok(out.wakaru.notes.some((n) => /skipped by gate/i.test(n)), JSON.stringify(out.wakaru.notes));
  assert.ok(out.notes.some((n) => /skipped by gate/i.test(n)), 'rename-map notes carry gate skip');
  assert.match(out.code, /element\.addEventListener/);
  assert.match(out.code, /event\.preventDefault/);
  assert.ok(Date.now() - t < 400, `plain module took ${Date.now() - t}ms`);
});

test('fastpath: force flag runs heavy tools on plain module', async () => {
  const out = await makeReadableEnhanced(PLAIN, { forceReadableTools: true });
  assert.equal(out.webcrack.applied, true);
  assert.equal(out.wakaru.applied, true);
  assert.match(out.code, /element\.addEventListener/);
});

test('quiet: returns after quiet window, respects minimum', async () => {
  let now = 0; let count = 3;
  const r = await waitForQuiet({ count: () => count, quietMs: 1500, capMs: 12000, minMs: 5000, pollMs: 100,
    now: () => now, sleep: async (ms) => { now += ms; } });
  assert.equal(r.quiet, true);
  assert.ok(r.waitedMs >= 5000 && r.waitedMs < 5300, `waited ${r.waitedMs}`);
});

test('quiet: late requests reset window; cap stops the trap', async () => {
  let now = 0; let count = 0;
  const r = await waitForQuiet({ count: () => count, quietMs: 1500, capMs: 4000, pollMs: 100,
    now: () => now, sleep: async (ms) => { now += ms; count++; } }); // never quiet
  assert.equal(r.quiet, false);
  assert.ok(r.waitedMs >= 4000 && r.waitedMs < 4300, `waited ${r.waitedMs}`);
});

test('quiet: collect and verify no longer use networkidle2', () => {
  for (const f of ['stages/collect.mjs', 'stages/verify.mjs']) {
    const src = fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /waitUntil:\s*['"]networkidle/, f);
    assert.match(src, /domcontentloaded/, f);
    assert.match(src, /waitForQuiet/, f);
  }
});

import { classifySimpleSite, planForView, SIMPLE_ROUTE_CAP } from '../lib/collect-plan.mjs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { collect } from '../stages/collect.mjs';
import { loadConfig } from '../lib/util.mjs';

const WEBSITE = { bodyTextLength: 2400, elements: 220, visibleLinks: 18, visibleControls: 9, scrollRatio: 4.2,
  canvases: 0, canvasCoverage: 0, webglContexts: 0, webgpu: false, draws: 0, wasm: 0, workers: 0,
  hasDomStart: false, spinner: false, blocked: false };

test('collect-plan: positive website evidence is simple; game signals are not', () => {
  assert.equal(classifySimpleSite(WEBSITE).simple, true);
  // Messenger class: WebGL contexts, no DOM canvas, low text — full careful.
  const msg = classifySimpleSite({ ...WEBSITE, bodyTextLength: 40, visibleLinks: 0, visibleControls: 0, scrollRatio: 1, webglContexts: 2, canvases: 0, draws: 500 });
  assert.equal(msg.simple, false); assert.ok(msg.reasons.length);
  assert.equal(classifySimpleSite({ ...WEBSITE, hasDomStart: true }).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, canvasCoverage: 0.95, canvases: 1 }).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, spinner: true, bodyTextLength: 100 }).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, webglContexts: 1 }).simple, false, 'hero WebGL stays full');
  assert.equal(classifySimpleSite({ ...WEBSITE, wasm: 1 }).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, workers: 1 }).simple, false);
  // Uncertain / app-shell: no positive website evidence -> full.
  assert.equal(classifySimpleSite({}).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, bodyTextLength: 60, elements: 12 }).simple, false);
  assert.equal(classifySimpleSite({ ...WEBSITE, blocked: true }).simple, false);
});

test('collect-plan: simple plan cuts views work, full plan unchanged, cfg caps respected', () => {
  const cfg = { settleMs: 6000, scrollSteps: 8, maxSafeClicks: 12, styleSample: 2500 };
  const root = planForView({ simple: true, isRoot: true, cfg });
  const route = planForView({ simple: true, isRoot: false, cfg });
  const full = planForView({ simple: false, isRoot: true, cfg });
  assert.ok(root.settleMs <= 2000 && route.settleMs <= 1200);
  assert.ok(root.scrollSteps <= 2 && route.scrollSteps <= 1);
  assert.ok(root.safeClickMax <= 6);
  assert.equal(full.settleMs, 6000); assert.equal(full.scrollSteps, 8); assert.equal(full.safeClickMax, 12);
  assert.equal(SIMPLE_ROUTE_CAP, 3);
  const small = planForView({ simple: true, isRoot: true, cfg: { settleMs: 350, scrollSteps: 0, maxSafeClicks: 12, styleSample: 2500 } });
  assert.equal(small.settleMs, 350); assert.equal(small.scrollSteps, 0);
});

function serveSimple() {
  const nav = [1,2,3,4,5,6].map((i) => `<a href=/p${i}>Page ${i}</a>`).join(' ');
  const copy = Array.from({length:12},(_,i)=>'<section><h2>Section '+i+'</h2><p>'+'A simple marketing website with real copy for visitors. '.repeat(6)+'</p></section>').join('');
  const page = (t) => `<!doctype html><title>${t}</title><nav>${nav}</nav><h1>${t}</h1>${copy}
    <button aria-expanded=false id=disc>Details</button><p id=lazy></p>
    <div style="height:2400px"></div><p>footer copy</p>
    <script>document.getElementById('disc').onclick=async()=>{const m=await import('/lazy.js');document.getElementById('lazy').textContent=m.x;};</script>`;
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/lazy.js') { res.writeHead(200, {'content-type':'text/javascript'}); return res.end("export const x='lazy ok';"); }
    res.writeHead(200, {'content-type':'text/html'}); res.end(page(p === '/' ? 'Home' : p));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

test('collect fast path: simple site root x2 viewports + 3 routes desktop only', { timeout: 120000 }, async () => {
  const { server, base } = await serveSimple();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-simple-'));
  try {
    const cfg = { ...loadConfig(base + '/'), pages: ['/'], discover: 4, crawlDelayMs: 0 };
    const t = Date.now();
    const r = await collect(cfg, out);
    const elapsed = Date.now() - t;
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.equal(r.status, 'done', JSON.stringify(r));
    assert.equal(man.collectPlan.simple, true, JSON.stringify(man.collectPlan));
    assert.ok(man.collectPlan.signals.bodyTextLength > 400);
    assert.equal(Object.keys(man.pages).length, 4, 'root + 3 routes: ' + Object.keys(man.pages));
    const views = fs.readdirSync(path.join(out, 'runtime')).flatMap((d) => fs.readdirSync(path.join(out, 'runtime', d)).map((v) => d + '/' + v));
    assert.equal(views.length, 5, 'views: ' + views.join(','));
    assert.ok(views.some((v) => v.endsWith('/mobile')), 'root mobile kept');
    assert.ok(Object.keys(man.files).some((u) => u.endsWith('/lazy.js')), 'disclosure lazy chunk captured');
    assert.ok(!(man.startInteractions || []).some((x) => x.attempted), 'simple site not start-probed');
    console.log(`simple collect: ${views.length} views in ${(elapsed/1000).toFixed(1)}s`);
    assert.ok(elapsed < 45000, `simple collect took ${elapsed}ms`);
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
});
