// Universal-coverage fixture matrix (slice 1): synthetic localhost sites run
// through collect -> assets -> site -> verify end to end. No network, no auth.
// Classes: plain/multi-page, SPA history route, hash route, hero canvas,
// localStorage app, authless form app, same-origin iframe, audio/video asset,
// API GET replay, lazy chunk on safe click, worker, WASM, DOM start,
// off-centre canvas start, keyboard start. Anything DEA cannot prove must be
// loud partial, never silent done — these fixtures assert the done path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { collect } from '../stages/collect.mjs';
import { assets } from '../stages/assets.mjs';
import { site } from '../stages/site.mjs';
import { verify } from '../stages/verify.mjs';
import { loadConfig } from '../lib/util.mjs';

const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // empty module
const WAV = (() => { const b = Buffer.alloc(44); b.write('RIFF', 0); b.writeUInt32LE(36, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); return b; })();

function serve(routes) {
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const hit = routes[p] || routes['*'];
    if (!hit) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>404</h1>'); }
    const [ct, body] = hit;
    res.writeHead(200, { 'content-type': ct, 'content-length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

async function decodeFixture(routes, extra = {}) {
  const { server, base } = await serve(routes);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-fixture-'));
  try {
    const cfg = { ...loadConfig(base + '/'), pages: ['/'], discover: 8, crawlDelayMs: 0, settleMs: 350,
      scrollSteps: 0, viewports: { desktop: { width: 1280, height: 800 } },
      verifyMs: 350, startBudgetMs: 12000, startProbeWaitMs: 1200, startQuietMs: 700, secondStageMs: 4000, ...extra };
    const stages = {};
    stages.collect = await collect(cfg, out);
    stages.assets = await assets(out, cfg);
    stages.site = site(out, cfg);
    stages.verify = await verify(out, cfg);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    return { stages, man, base };
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
}

const stageLine = (s) => Object.entries(s).map(([k, v]) => `${k}:${v.status || (v.skipped ? 'skipped' : '?')} ${v.note || ''}`).join(' | ');

const APP = `<!doctype html><html><head><title>Fixture App</title><link rel=stylesheet href=/assets/app.css></head><body>
<nav><a href=/about>About</a> <a href=/spa-route>SPA route</a> <a href="/#/hash-route">Hash route</a></nav>
<canvas id=hero width=1280 height=300 style="width:100%;height:300px"></canvas>
<h1 id=route>home</h1><p>${'A normal website with copy, links and controls. '.repeat(30)}</p>
<p id=stored></p><p id=api></p><p id=lazy></p><p id=worker></p><p id=wasm></p>
<form id=calc><label>A <input id=a value=2></label><label>B <input id=b value=3></label>
<button type=button id=add>Add</button><output id=sum></output></form>
<button role=tab id=tab>Specs</button>
<iframe src=/frame.html title=frame></iframe>
<audio src=/assets/tone.wav preload=auto></audio>
<video src=/assets/clip.webm preload=metadata muted></video>
<script type=module src=/assets/app.js></script></body></html>`;

test('fixture: website + authless client app classes decode and verify', { timeout: 180000 }, async () => {
  const { stages, man } = await decodeFixture({
    '/': ['text/html', APP],
    '/about': ['text/html', '<!doctype html><title>About</title><h1>About page</h1><a href=/>Home</a>'],
    '/spa-route': ['text/html', APP],
    '/frame.html': ['text/html', '<!doctype html><title>Frame</title><h1>iframe</h1><script src=/assets/frame.js></script>'],
    '/assets/app.css': ['text/css', 'body{font-family:sans-serif}'],
    '/assets/app.js': ['text/javascript', `
      const r = document.getElementById('route');
      r.textContent = location.hash.includes('hash-route') ? 'hash route' : location.pathname === '/spa-route' ? 'spa route' : 'home';
      localStorage.setItem('dea-fixture', 'stored-value');
      document.getElementById('stored').textContent = localStorage.getItem('dea-fixture');
      document.getElementById('add').onclick = () => { document.getElementById('sum').textContent = +document.getElementById('a').value + +document.getElementById('b').value; };
      document.getElementById('tab').onclick = async () => { const m = await import('/assets/lazy.js'); document.getElementById('lazy').textContent = m.label; };
      fetch('/api/data').then((x) => x.json()).then((j) => { document.getElementById('api').textContent = j.label; });
      const w = new Worker('/assets/worker.js'); w.onmessage = (e) => { document.getElementById('worker').textContent = e.data; }; w.postMessage('ping');
      WebAssembly.instantiateStreaming(fetch('/assets/add.wasm')).then(() => { document.getElementById('wasm').textContent = 'wasm ok'; });
      const c = document.getElementById('hero').getContext('2d'); c.fillRect(0, 0, 1280, 300);`],
    '/assets/lazy.js': ['text/javascript', `export const label = 'lazy chunk'; fetch('/assets/lazy.json');`],
    '/assets/lazy.json': ['application/json', '{"label":"lazy data"}'],
    '/assets/frame.js': ['text/javascript', `document.title = 'frame ok';`],
    '/assets/worker.js': ['text/javascript', `onmessage = () => postMessage('worker ok');`],
    '/assets/add.wasm': ['application/wasm', WASM],
    '/assets/tone.wav': ['audio/wav', WAV],
    '/assets/clip.webm': ['video/webm', Buffer.from([0x1a, 0x45, 0xdf, 0xa3])],
    '/api/data': ['application/json', '{"label":"api ok"}'],
  });
  assert.equal(stages.collect.status, 'done', stageLine(stages));
  assert.equal(stages.assets.status, 'done', stageLine(stages));
  assert.equal(stages.verify.status, 'done', stageLine(stages));
  const pages = Object.keys(man.pages);
  assert.ok(pages.some((u) => u.endsWith('/about')), 'multi-page crawl: ' + pages);
  assert.ok(pages.some((u) => u.endsWith('/spa-route')), 'SPA history route crawl: ' + pages);
  assert.ok(pages.some((u) => u.includes('#/hash-route')), 'hash route crawl: ' + pages);
  const files = Object.keys(man.files).map((u) => new URL(u).pathname);
  for (const f of ['/assets/app.js', '/assets/lazy.js', '/assets/worker.js', '/assets/add.wasm', '/assets/tone.wav', '/frame.html', '/api/data'])
    assert.ok(files.includes(f), `captured ${f}: ${files}`);
  assert.ok(!(man.startInteractions || []).some((x) => x.attempted), 'hero-canvas website must not be start-probed');
  const routes = (man.verify.routes || []).map((r) => r.path);
  assert.ok(routes.some((p) => p === '/about'), 'verify visits crawled pages: ' + routes);
  assert.ok(routes.some((p) => p.includes('#/hash-route')), 'verify visits hash route: ' + routes);
});

const stage2 = `
  window.__started = true;
  fetch('/assets/stage2-a.json'); fetch('/assets/stage2-b.json'); import('/assets/stage2.js');`;
const stage2Routes = {
  '/assets/stage2-a.json': ['application/json', '{"a":1}'],
  '/assets/stage2-b.json': ['application/json', '{"b":2}'],
  '/assets/stage2.js': ['text/javascript', `export const stage2 = true;`],
};

test('fixture: DOM start game reaches second stage in collect and verify', { timeout: 180000 }, async () => {
  const { stages, man } = await decodeFixture({
    '/': ['text/html', `<!doctype html><title>Game</title><canvas width=1280 height=800 style="width:100vw;height:100vh"></canvas>
      <button id=begin style="position:fixed;left:45%;top:80%">Begin</button>
      <script>document.getElementById('begin').onclick = () => { ${stage2} };</script>`],
    ...stage2Routes,
  });
  assert.equal(stages.collect.status, 'done', stageLine(stages));
  assert.equal(stages.verify.status, 'done', stageLine(stages));
  assert.ok((man.startInteractions || []).some((x) => x.attempted && x.reached), JSON.stringify(man.startInteractions));
});

test('fixture: off-centre canvas start is found by probing', { timeout: 180000 }, async () => {
  const { stages, man } = await decodeFixture({
    '/': ['text/html', `<!doctype html><title>Game</title><body style="margin:0">
      <canvas id=c width=1280 height=800 style="width:100vw;height:100vh;display:block"></canvas>
      <script>const c=document.getElementById('c');const g=c.getContext('2d');g.fillRect(0,0,1280,800);
      c.onclick=(e)=>{const r=c.getBoundingClientRect();const x=(e.clientX-r.left)/r.width,y=(e.clientY-r.top)/r.height;
        if(Math.abs(x-0.22)<0.07&&Math.abs(y-0.65)<0.07&&!window.__started){${stage2}}};</script>`],
    ...stage2Routes,
  });
  assert.equal(stages.collect.status, 'done', stageLine(stages));
  assert.equal(stages.verify.status, 'done', stageLine(stages));
  assert.ok((man.startInteractions || []).some((x) => x.attempted && x.reached), JSON.stringify(man.startInteractions));
});

test('fixture: keyboard Enter start is pressed by probing', { timeout: 180000 }, async () => {
  const { stages, man } = await decodeFixture({
    '/': ['text/html', `<!doctype html><title>Game</title><body style="margin:0">
      <canvas id=c width=1280 height=800 style="width:100vw;height:100vh;display:block"></canvas>
      <script>const c=document.getElementById('c');c.getContext('2d').fillRect(0,0,1280,800);
      addEventListener('keydown',(e)=>{if(e.key==='Enter'&&!window.__started){${stage2}}});</script>`],
    ...stage2Routes,
  });
  assert.equal(stages.collect.status, 'done', stageLine(stages));
  assert.equal(stages.verify.status, 'done', stageLine(stages));
  assert.ok((man.startInteractions || []).some((x) => x.attempted && x.reached), JSON.stringify(man.startInteractions));
});
