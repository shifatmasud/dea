// Stage: verify. Post-decode live gate: build dist, serve it locally, open it
// in headless Chrome with SwiftShader WebGL2, and compare its request set +
// console against the OG runtime requests recorded during collect. A decoded
// copy that hangs on its loader (worker dynamic import 404, messenger class)
// must report partial with exact URLs here, never publish as "done".
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'child_process';
import puppeteer from 'puppeteer';
import { readJSON, writeJSON, log } from '../lib/util.mjs';
import { detectLoaderStall, classifyWebGL2, secondStageVerdict, gameStartInteractions, filterAbortedServed } from '../lib/discover.mjs';
import { interactStartScreen } from '../lib/start.mjs';
import { waitForQuiet } from '../lib/quiet.mjs';
import { entryPathOf } from '../lib/collect-entry.mjs';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ktx2': 'image/ktx2', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.woff': 'font/woff' };

export async function verify(out, cfg) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  if (!man) return { skipped: true, note: 'nothing collected' };
  if (!fs.existsSync(path.join(out, 'scripts', 'build.mjs'))) return { skipped: true, note: 'site stage did not run' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-verify-'));
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = path.join(tmp, p === '/' ? 'index.html' : p);
    // Directory route without slash redirects to the slash form, like real
    // static hosts: serving index at /Townscaper would resolve relative
    // assets (Build/...) against / and 404 (issue #33 bare form).
    if (p !== '/' && !p.endsWith('/') && file.startsWith(tmp) && fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      res.writeHead(301, { location: p + '/' + (new URL(req.url, 'http://x').search || '') });
      return res.end();
    }
    if (file.startsWith(tmp) && fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (file.startsWith(tmp) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(fs.readFileSync(file));
    } else {
      // Match Vercel SPA behaviour seen live: missing asset -> 404 + index HTML.
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end(fs.existsSync(path.join(tmp, 'index.html')) ? fs.readFileSync(path.join(tmp, 'index.html')) : 'not found');
    }
  });
  let browser;
  try {
    execFileSync(process.execPath, [path.join(out, 'scripts', 'build.mjs'), tmp], { encoding: 'utf8', timeout: 5 * 60000 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    browser = await puppeteer.launch({
      headless: 'shell',
      args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage', '--enable-unsafe-webgpu'],
    });
    const page = await browser.newPage();
    const reqs = [], consoleMsgs = [];
    const t0 = Date.now();
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) consoleMsgs.push(m.type() + ': ' + m.text().slice(0, 300)); });
    page.on('pageerror', (e) => consoleMsgs.push('pageerror: ' + String(e.message).slice(0, 300)));
    page.on('response', (r) => reqs.push({ t: Date.now() - t0, status: r.status(), type: r.request().resourceType(), url: r.url() }));
    page.on('requestfailed', (r) => reqs.push({ t: Date.now() - t0, status: 0, type: r.resourceType(), url: r.url(), error: r.failure()?.errorText || 'failed' }));
    // Worker targets: dynamic imports inside workers are the messenger class.
    try {
      const cdp = await page.target().createCDPSession();
      cdp.on('Target.attachedToTarget', async (ev) => { await cdp.send('Network.enable', {}, ev.sessionId).catch(() => {}); });
      cdp.on('Network.responseReceived', (ev) => { if (ev.sessionId) reqs.push({ t: Date.now() - t0, status: ev.response.status, type: 'worker', url: ev.response.url, worker: true }); });
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    } catch (e) {}
    // Minimal WebGL signal so start-screen probing knows this is a game-like
    // page even when the canvas is offscreen (no DOM canvas, messenger class).
    await page.evaluateOnNewDocument(() => {
      window.__dea = { contexts: [], draws: 0, frames: 0, offscreen: 0 };
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = function (cb) {
        return raf.call(window, function (t) { window.__dea.frames++; cb(t); });
      };
      const og = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, attrs) {
        const ctx = og.call(this, type, attrs);
        try {
          if (ctx && /webgl|webgpu/.test(type)) window.__dea.contexts.push({ type });
          if (ctx && /webgl|experimental/.test(type) && !ctx.__dea) {
            ctx.__dea = 1;
            for (const n of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawRangeElements']) {
              if (!ctx[n]) continue;
              const o = ctx[n].bind(ctx);
              ctx[n] = function () { window.__dea.draws++; return o.apply(null, arguments); };
            }
          }
        } catch (e) {}
        return ctx;
      };
      const ot = HTMLCanvasElement.prototype.transferControlToOffscreen;
      if (ot) HTMLCanvasElement.prototype.transferControlToOffscreen = function () { window.__dea.offscreen++; return ot.call(this); };
    }).catch(() => {});
    await page.setViewport({ width: 1280, height: 800 });
    // Fast path: domcontentloaded + quiet-wait, root load capped ~8s
    // (networkidle2 could burn 90s). Game-like pages (OG start probe
    // attempted or loader stall) keep the full wait + start probe below;
    // plain pages wait quiet+2s, minimum 5s. Explicit cfg.verifyMs wins.
    const rootT0 = Date.now();
    const rootCapMs = cfg.verifyLoadCapMs ?? 8000;
    // Entry is the exact given URL path+query+hash (deep link, issue #24),
    // not '/' — a subpath game lives at /Townscaper/#seed in the copy too.
    const entryPath = entryPathOf(cfg.url);
    await page.goto(base + entryPath, { waitUntil: 'domcontentloaded', timeout: rootCapMs }).catch(() => {});
    const snap = async () => page.evaluate(() => ({ canvases: document.querySelectorAll('canvas').length, bodyTextLength: (document.body?.innerText || '').length })).catch(() => ({ canvases: 0, bodyTextLength: 0 }));
    const s1 = await snap();
    const gameLike = (man.startInteractions || []).some((x) => x.attempted) || (man.loaderStalls || []).length > 0;
    if (cfg.verifyMs != null) {
      await new Promise((r) => setTimeout(r, Math.min(cfg.verifyMs, 30000)));
    } else if (gameLike) {
      await new Promise((r) => setTimeout(r, 15000));
    } else {
      await waitForQuiet({ count: () => reqs.length, quietMs: cfg.quietMs ?? 1500,
        capMs: Math.max(0, rootCapMs - 2000 - (Date.now() - rootT0)), minMs: 3000 });
      await new Promise((r) => setTimeout(r, 2000)); // quiet + 2s, 5s floor, 8s root cap
    }
    // Press through the start screen: title-only verification missed the
    // second-stage loader hang (messenger Begin -> .drc geometries 404).
    const badBeforeStart = reqs.filter((r) => r.status >= 400 || r.error).length;
    const excBeforeStart = consoleMsgs.filter((m) => m.startsWith('pageerror')).length;
    const start = cfg.startScreen === false ? { attempted: false, newRequests: 0, reached: false }
      : await interactStartScreen(page, { width: 1280, height: 800, reqCount: () => reqs.length,
          budgetMs: cfg.startBudgetMs ?? 120000, quietMs: cfg.startQuietMs ?? 6000, probeWaitMs: cfg.startProbeWaitMs ?? 3000, secondStageMs: cfg.secondStageMs ?? 90000, log });
    // Visit every crawled route in the decoded copy (multi-page, SPA history
    // and hash routes): root-only verify called broken routes "done".
    const routes = [];
    const routePaths = [...new Set(Object.keys(man.pages || {}).map((u) => { try { const x = new URL(u); return x.pathname + x.search + x.hash; } catch (e) { return ''; } }).filter(Boolean))].slice(0, 12);
    for (const rp of routePaths) {
      if (rp === entryPath) { routes.push({ path: rp, status: 200 }); continue; }
      const bad0 = reqs.filter((r) => r.status >= 400 || r.error).length;
      const routeT0 = Date.now();
      const routeCapMs = cfg.verifyRouteCapMs ?? 5000;
      const resp = await page.goto(base + rp, { waitUntil: 'domcontentloaded', timeout: routeCapMs }).catch(() => null);
      await waitForQuiet({ count: () => reqs.length, quietMs: cfg.quietMs ?? 1500,
        capMs: Math.max(0, routeCapMs - (Date.now() - routeT0)),
        minMs: Math.min(cfg.verifyMs ?? 0, 3000) });
      routes.push({ path: rp, status: resp ? resp.status() : 0, bad: reqs.filter((r) => r.status >= 400 || r.error).length - bad0 });
    }
    const s2 = await snap();
    const webgl2 = await page.evaluate(() => { try { const c = document.createElement('canvas'); const g = c.getContext('webgl2'); if (!g) return { available: false }; const d = g.getExtension('WEBGL_debug_renderer_info'); return { available: true, renderer: d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER) }; } catch (e) { return { available: false }; } }).catch(() => ({ available: false }));
    const verdict = classifyWebGL2(webgl2);
    // Route navigation aborts in-flight lazy requests; recheck aborted
    // URLs against the local copy before calling them failures (#38).
    const bad = await filterAbortedServed(reqs.filter((r) => r.status >= 400 || r.error));
    const ogPaths = new Set((man.runtimeRequests || []).filter((r) => r.status >= 200 && r.status < 300 && !/^(blob|data):/i.test(r.url || '')).map((r) => { try { const x = new URL(r.url); return x.origin === new URL(cfg.url).origin ? x.pathname : ''; } catch (e) { return ''; } })); // third-party paths replay under /_ext; externalRequests proves no live call
    const gotPaths = new Set(reqs.filter((r) => r.status >= 200 && r.status < 300).map((r) => new URL(r.url).pathname));
    const ogNotReached = [...ogPaths].filter((p) => p && p !== new URL(cfg.url).pathname && !gotPaths.has(p));
    const stall = detectLoaderStall({
      snapshots: [
        { t: 0, requests: Math.min(reqs.length, 1), draws: 0, canvases: s1.canvases },
        { t: Date.now() - t0, requests: reqs.length, draws: gotPaths.size, canvases: s2.canvases },
      ],
      consoleErrors: consoleMsgs, failedRequests: bad,
      webglExpected: !!(man.webgl2 && man.webgl2.ok) || (man.loaderStalls || []).length > 0,
      bodyTextLength: s2.bodyTextLength,
    });
    // Website EXPLORE presses (#38) are not game starts for the verdict.
    const ogStarts = gameStartInteractions(man.startInteractions || []);
    const ogNewRequests = Math.max(0, ...ogStarts.map((x) => x.newRequests || 0));
    const second = secondStageVerdict({ ogNewRequests, newRequests: start.newRequests || 0,
      ogAttempted: ogStarts.some((x) => x.attempted),
      ogReached: ogStarts.some((x) => x.attempted && x.reached),
      attempted: !!start.attempted, reached: !!start.reached, probeError: start.error || '',
      ogAutoStart: ogStarts.some((x) => x.autoStart?.confirmed),
      autoStart: !!start.autoStart?.candidate,
      assetsCaptured: man.assetClosure?.captured,
      ogNotReached: ogNotReached.length,
      badAfter: bad.length - badBeforeStart,
      exceptionsAfter: consoleMsgs.filter((m) => m.startsWith('pageerror')).length - excBeforeStart });
    // 1:1 parity: decoded copy must not call live external endpoints whose
    // responses were captured (replay map serves them locally). Analytics /
    // bot-check hosts are dropped by build and excluded here.
    const SKIP_EXT = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|segment\.(io|com)|cloudflareinsights|clarity\.ms|sentry|intercom|hs-scripts|hubspot|plausible|posthog|mixpanel|amplitude|recaptcha|challenges\.cloudflare|hcaptcha|turnstile)/i;
    const externalRequests = [...new Set(reqs.map((r) => { try { return new URL(r.url); } catch (e) { return null; } })
      .filter((x) => x && /^https?:$/.test(x.protocol) && x.origin !== base && !SKIP_EXT.test(x.hostname))
      .map((x) => x.origin + x.pathname))];
    log(`verify second inputs: ogNew=${ogNewRequests} new=${start.newRequests || 0} attempted=${!!start.attempted} ogNotReached=${ogNotReached.length} ${JSON.stringify(ogNotReached.slice(0,5))} assetsCaptured=${man.assetClosure?.captured} badAfter=${bad.length - badBeforeStart} excAfter=${consoleMsgs.filter((m) => m.startsWith('pageerror')).length - excBeforeStart} probeError=${start.error || ''} autoStart=${!!start.autoStart?.candidate} errors=${JSON.stringify(consoleMsgs.filter((m) => m.startsWith('pageerror')).slice(0,3))}`);
    const result = { entry: entryPath, requests: reqs.length, bad: bad.map((r) => ({ status: r.status, url: new URL(r.url).pathname, error: r.error || '' })), console: consoleMsgs.slice(0, 30), webgl2: { ...webgl2, ...verdict }, stall, ogNotReached: ogNotReached.slice(0, 50), externalRequests, canvases: s2.canvases, start, secondStage: second, routes };
    man.verify = result;
    writeJSON(path.join(out, 'source', 'manifest.json'), man);
    const loud = bad.length + (stall.stalled ? 1 : 0) + (second.ok ? 0 : 1) + (externalRequests.length ? 1 : 0);
    log(`verify: ${reqs.length} requests, ${bad.length} bad, stall=${stall.stalled}, start presses=${(start.clicked || []).length} second-stage=${start.newRequests || 0} reached=${second.reached}, external=${externalRequests.length}, webgl2=${verdict.note}`);
    return { status: loud ? 'partial' : 'done', requests: reqs.length, bad: bad.length, ogNotReached: ogNotReached.length, externalRequests: externalRequests.length,
      note: [bad.length && `decoded copy failed ${bad.length} request(s): ${result.bad.slice(0, 5).map((b) => b.url).join(', ')}`, stall.stalled && `loader stall: ${stall.reasons.join('; ')}`, !second.ok && second.reasons.join('; '), externalRequests.length && `decoded copy still calls live external endpoint(s): ${externalRequests.slice(0, 5).join(', ')}`, !verdict.ok && verdict.note].filter(Boolean).join('; ') || `decoded copy loads clean (${reqs.length} requests${second.autoStart ? ', auto-start proven' : second.reached ? `, second stage reached +${start.newRequests}` : ''}, ${verdict.note})` };
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
