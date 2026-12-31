// Deep-link decode (issue #24 Townscaper): the exact given URL — path, query
// and hash seed — is the collect entry, not the origin root. A challenge wall
// bails the view fast (no hover/scroll/safe-click/start-probe, no challenge
// scripts published). Verify opens the entry path; dist root redirects to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { collect } from '../stages/collect.mjs';
import { assets } from '../stages/assets.mjs';
import { site } from '../stages/site.mjs';
import { verify } from '../stages/verify.mjs';
import { loadConfig, DEFAULTS } from '../lib/util.mjs';
import { collectQueue, entryPathOf, isChallengeAsset } from '../lib/collect-entry.mjs';

test('queue: default is the exact cfg.url with path, query and hash', () => {
  const cfg = loadConfig('https://oskarstalberg.com/Townscaper/?seed=1#GSB0RARueC6Snc9E0lO5nzPlfmO5ngLd');
  assert.deepEqual(collectQueue(cfg), ['https://oskarstalberg.com/Townscaper/?seed=1#GSB0RARueC6Snc9E0lO5nzPlfmO5ngLd', 'https://oskarstalberg.com/Townscaper/'], 'exact deep first, bare companion second');
  // Root URL regression: unchanged.
  assert.deepEqual(collectQueue(loadConfig('https://example.com/')), ['https://example.com/']);
  // Explicit pages still override (resolved against cfg.url), deduped.
  const explicit = { ...cfg, pages: ['/', '/about', '/about'] };
  assert.deepEqual(collectQueue(explicit), ['https://oskarstalberg.com/', 'https://oskarstalberg.com/about']);
  // Resume pending appended after entry, deduped.
  assert.deepEqual(collectQueue(cfg, [cfg.url, 'https://oskarstalberg.com/other']),
    [cfg.url, 'https://oskarstalberg.com/Townscaper/', 'https://oskarstalberg.com/other']);
});

test('entry path + challenge asset classification', () => {
  assert.equal(entryPathOf('https://x.test/Townscaper/?a=1#seed'), '/Townscaper/?a=1#seed');
  assert.equal(entryPathOf('https://x.test/'), '/');
  assert.equal(isChallengeAsset('https://oskarstalberg.tumblr.com/__challenge/challenge.js', 'https://oskarstalberg.com'), true);
  assert.equal(isChallengeAsset('https://oskarstalberg.com/__challenge/probes.js', 'https://oskarstalberg.com'), true);
  assert.equal(isChallengeAsset('https://oskarstalberg.com/Townscaper/Build/WebGL.wasm', 'https://oskarstalberg.com'), false);
  // Cross-origin app CDN file is not a challenge asset by host alone.
  assert.equal(isChallengeAsset('https://cdn.example.net/app.js', 'https://oskarstalberg.com'), false);
});

test('asset cap fits Unity .data/.wasm, under publish/GitHub limits', () => {
  assert.ok(DEFAULTS.maxAssetMB >= 90, 'cap must fit a 32.4MB Unity .data');
  assert.ok(DEFAULTS.maxAssetMB < 95, 'cap stays under publish 95MB drop + GitHub 100MB');
});

function serve(routes) {
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const hit = routes[p];
    if (!hit) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>404</h1>'); }
    const [ct, body, status] = hit;
    res.writeHead(status || 200, { 'content-type': ct, 'content-length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const cfgFor = (url) => ({ ...loadConfig(url), discover: 0, crawlDelayMs: 0, settleMs: 350,
  scrollSteps: 0, viewports: { desktop: { width: 1280, height: 800 } },
  verifyMs: 350, startBudgetMs: 8000, startProbeWaitMs: 1000, startQuietMs: 700, secondStageMs: 4000 });

test('fixture: deep-link game under subpath whose root challenges', { timeout: 180000 }, async () => {
  const { server, base } = await serve({
    // Root is a bot wall (Townscaper root -> Tumblr challenge class). DEA must
    // never visit it when the given URL is the deep link.
    '/': ['text/html', '<!doctype html><title>Checking your browser…</title><p>Checking your browser before accessing.</p><script src=/__challenge/challenge.js></script>', 403],
    '/__challenge/challenge.js': ['text/javascript', 'window.__challenge=1;'],
    '/game/': ['text/html', `<!doctype html><title>Deep Game</title><canvas id=c width=1280 height=800 style="width:100%;height:800px"></canvas>
      <button id=begin>Begin</button>
      <script>document.title='Deep Game '+location.hash; fetch('Build/data.json'); const x=document.getElementById('c').getContext('2d'); x.fillRect(0,0,10,10);
      document.getElementById('begin').onclick=()=>{ fetch('Build/stage2.json'); fetch('Build/stage2-b.json'); import('./Build/stage2.js'); };</script>`],
    '/game/Build/data.json': ['application/json', '{"town":true}'],
    '/game/Build/stage2.json': ['application/json', '{"stage":2}'],
    '/game/Build/stage2-b.json': ['application/json', '{"stage":2}'],
    '/game/Build/stage2.js': ['text/javascript', 'export const stage2=true;'],
  });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-deeplink-'));
  try {
    const cfg = cfgFor(base + '/game/#SEED123');
    const stages = {};
    stages.collect = await collect(cfg, out);
    stages.assets = await assets(out, cfg);
    stages.site = site(out, cfg);
    stages.verify = await verify(out, cfg);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    const line = Object.entries(stages).map(([k, v]) => `${k}:${v.status} ${v.note || ''}`).join(' | ');
    assert.equal(stages.collect.status, 'done', line);
    assert.equal(stages.site.status, 'done', line);
    assert.equal(stages.verify.status, 'done', line);
    assert.deepEqual(Object.keys(man.pages).sort(), [base + '/game/#SEED123', base + '/game/'].sort(), 'both deep and bare forms collected, root wall never visited');
    assert.ok(!Object.keys(man.files).some((u) => u.includes('__challenge')), 'no challenge scripts kept');
    assert.ok(Object.keys(man.files).some((u) => u.endsWith('/game/Build/data.json')), 'relative Build asset captured');
    assert.equal(man.verify.entry, '/game/#SEED123', 'verify opened entry path+hash');
    // dist: entry page at its path, root redirects to it (hash preserved).
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-deeplink-dist-'));
    execFileSync(process.execPath, [path.join(out, 'scripts', 'build.mjs'), dist], { encoding: 'utf8' });
    assert.ok(fs.existsSync(path.join(dist, 'game', 'index.html')), 'dist entry page');
    const rootHtml = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
    assert.ok(rootHtml.includes('/game/'), 'dist root redirects to entry: ' + rootHtml.slice(0, 200));
    fs.rmSync(dist, { recursive: true, force: true });
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
});

test('fixture: real challenge wall bails fast, publishes no challenge scripts', { timeout: 120000 }, async () => {
  const { server, base } = await serve({
    '/': ['text/html', '<!doctype html><title>Checking your browser…</title><p>Checking your browser before accessing.</p><script src=/__challenge/challenge.js></script><button>Begin</button>', 403],
    '/__challenge/challenge.js': ['text/javascript', 'window.__challenge=1;'],
  });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-wall-'));
  try {
    const cfg = cfgFor(base + '/');
    const t0 = Date.now();
    await assert.rejects(() => collect(cfg, out), /blocked by site protection/);
    assert.ok(Date.now() - t0 < 30000, 'wall view must bail, not probe for minutes');
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.equal(man.blocked.length, 1);
    assert.deepEqual(Object.keys(man.pages), [], 'challenge page is not a collected page');
    assert.ok(!Object.keys(man.files).some((u) => u.includes('__challenge')), 'challenge script purged: ' + Object.keys(man.files));
    assert.ok(!(man.startInteractions || []).some((x) => x.attempted), 'no start-probe on a wall');
    assert.ok(!(man.safeClicks || []).length, 'no safe-clicks on a wall');
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
});
