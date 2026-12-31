// 1:1 parity: decoded copy must not call back to live third-party endpoints
// whose responses were captured. URLs baked into WASM/binary (Townscaper
// language source on script.google.com) cannot be text-rewritten, so the
// build injects a fetch/XHR replay map: exact captured/redirect-start URLs
// serve the mirrored local file. Verify flags any remaining external call.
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

function serve(handler) {
  const server = http.createServer(handler);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

test('fixture: third-party redirect fetch (WASM-baked URL class) replays locally in decoded copy', { timeout: 180000 }, async () => {
  // Third-party language endpoint: /exec?key=1&action=lang 302 -> /echo?token=x
  const ext = await serve((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    res.setHeader('access-control-allow-origin', '*');
    if (p === '/exec') { res.writeHead(302, { location: '/echo?token=x' }); return res.end(); }
    if (p === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"lang":"en","hello":"Hello"}'); }
    res.writeHead(404); res.end();
  });
  const extBase = `http://localhost:${ext.port}`;
  const app = await serve((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      // URL built from parts, like a string inside WASM: text rewrite cannot see it.
      return res.end(`<!doctype html><title>Parity App</title><h1 id=out>loading</h1>
        <p>${'A normal website with copy and links. '.repeat(30)}</p><a href=/>home</a>
        <script>
          const u = ['${extBase}', '/exec?key=1&action=lang'].join('');
          fetch(u).then((r) => r.json()).then((j) => { document.getElementById('out').textContent = j.hello; });
        </script>`);
    }
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('<h1>404</h1>');
  });
  const base = `http://127.0.0.1:${app.port}`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-parity-'));
  try {
    const cfg = { ...loadConfig(base + '/'), pages: ['/'], discover: 0, crawlDelayMs: 0, settleMs: 350,
      scrollSteps: 0, viewports: { desktop: { width: 1280, height: 800 } },
      verifyMs: 350, startBudgetMs: 8000, startProbeWaitMs: 1000, startQuietMs: 700, secondStageMs: 4000 };
    const stages = {};
    stages.collect = await collect(cfg, out);
    stages.assets = await assets(out, cfg);
    stages.site = site(out, cfg);
    // Kill the third-party server: decoded copy must still work (1:1, offline).
    await new Promise((r) => ext.server.close(r));
    stages.verify = await verify(out, cfg);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    const line = Object.entries(stages).map(([k, v]) => `${k}:${v.status} ${v.note || ''}`).join(' | ');
    assert.equal(stages.verify.status, 'done', line);
    assert.deepEqual(man.verify.externalRequests || [], [], 'decoded copy made no live external calls: ' + JSON.stringify(man.verify.externalRequests));
    assert.ok(Object.keys(man.files).some((u) => u.includes('/echo')), 'language response captured: ' + Object.keys(man.files));
  } finally {
    app.server.close(); ext.server.close();
    fs.rmSync(out, { recursive: true, force: true });
  }
});
