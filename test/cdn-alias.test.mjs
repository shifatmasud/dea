// Issue #34 (lusion.co): CDN assets captured from a sibling host
// (lusion.dev) are mirrored under /_ext/<host>/, but the site only sets
// CDN_PATH when hostname is the production host. On the decoded copy the
// base is empty, so code requests /assets/projects/... at the root and
// verify 404s 108 files that DEA actually captured. The build must alias
// third-party files at their root path when that path is free, and rewrite
// a bare CDN host (no trailing slash) in code. Also: "SCROLL TO EXPLORE"
// is a scroll hint on a website, not a start-screen Begin — pressing it
// 35x in verify burned minutes and faked a start-probe failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isStartControl, gameStartInteractions, filterAbortedServed, shouldProbeStartScreen } from '../lib/discover.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scroll hint is not a start control, real Begin/Explore still are', () => {
  assert.equal(isStartControl({ tag: 'div', text: 'SCROLL TO EXPLORE', visible: true }), false);
  assert.equal(isStartControl({ tag: 'div', text: 'Scroll down to explore', visible: true }), false);
  assert.equal(isStartControl({ tag: 'button', text: 'Begin', visible: true }), true);
  assert.equal(isStartControl({ tag: 'button', text: 'Explore', visible: true }), true);
});

test('build aliases CDN-host files at root path and rewrites bare CDN host', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-cdn-'));
  try {
    const put = (rel, body) => {
      const p = path.join(out, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    put('source/pages/home.html', '<!doctype html><html><head><title>x</title></head><body><script src="/app.js"></script></body></html>');
    // Hostname-gated CDN base, exactly the lusion class.
    put('source/shipped/site.test/app.js',
      'let CDN="";location.hostname=="site.test"&&(CDN="https://cdn.test");'
      + 'const img=new Image();img.src=CDN+"/assets/projects/a/home.webp";');
    put('source/shipped/cdn.test/assets/projects/a/home.webp', 'WEBPBYTES');
    put('source/shipped/site.test/assets/own.txt', 'OWN');
    put('source/shipped/cdn.test/assets/own.txt', 'CDN-OWN-MUST-NOT-SHADOW');
    put('source/manifest.json', JSON.stringify({
      origin: 'https://site.test', url: 'https://site.test/',
      pages: { 'https://site.test/': { path: 'source/pages/home.html' } },
      files: {
        'https://site.test/app.js': { path: 'source/shipped/site.test/app.js', ct: 'text/javascript' },
        'https://site.test/assets/own.txt': { path: 'source/shipped/site.test/assets/own.txt', ct: 'text/plain' },
        'https://cdn.test/assets/projects/a/home.webp': { path: 'source/shipped/cdn.test/assets/projects/a/home.webp', ct: 'image/webp' },
        'https://cdn.test/assets/own.txt': { path: 'source/shipped/cdn.test/assets/own.txt', ct: 'text/plain' },
      },
    }));
    fs.mkdirSync(path.join(out, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'templates/site/build.mjs'), path.join(out, 'scripts/build.mjs'));
    const dist = path.join(out, 'dist');
    execFileSync(process.execPath, [path.join(out, 'scripts/build.mjs'), dist], { encoding: 'utf8' });
    // Root alias: hostname-gated code with empty CDN base finds the file.
    assert.equal(fs.readFileSync(path.join(dist, 'assets/projects/a/home.webp'), 'utf8'), 'WEBPBYTES');
    // Mirrored copy still there for rewritten absolute URLs.
    assert.equal(fs.readFileSync(path.join(dist, '_ext/cdn.test/assets/projects/a/home.webp'), 'utf8'), 'WEBPBYTES');
    // Own-origin file wins its path; CDN alias never shadows it.
    assert.equal(fs.readFileSync(path.join(dist, 'assets/own.txt'), 'utf8'), 'OWN');
    // Bare CDN host (no trailing slash) rewritten to the mirror.
    const js = fs.readFileSync(path.join(dist, 'app.js'), 'utf8');
    assert.ok(js.includes('CDN="/_ext/cdn.test"'), js);
    assert.ok(!js.includes('https://cdn.test'), js);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test('website EXPLORE press is not a game start for the verdict', () => {
  // lusion #38: OG collect pressed EXPLORE on a text/link-rich website and
  // loaded 8 lazy requests; verify correctly skipped probing the website,
  // then the verdict faked "gameplay never begins". Messenger Begin stays.
  const lusion = { attempted: true, gate: 'dom-start-control', newRequests: 8, reached: true,
    signals: { textLength: 2782, visibleLinks: 5, visibleControls: 7, scrollRatio: 1, canvasCoverage: 1 } };
  const messenger = { attempted: true, gate: 'dom-start-control', newRequests: 201, reached: true,
    signals: { textLength: 40, visibleLinks: 0, visibleControls: 1, scrollRatio: 1, canvasCoverage: 1 } };
  assert.deepEqual(gameStartInteractions([lusion]), []);
  assert.deepEqual(gameStartInteractions([messenger, lusion]), [messenger]);
  assert.deepEqual(gameStartInteractions(undefined), []);
});

test('PLAY REEL on a website is not a game start gate', () => {
  // Local verify of the lusion copy pressed PLAY REEL 10x: a compound
  // media label on a text/link-rich website, not a title-screen Begin.
  const website = { canvases: 3, contexts: 1, draws: 9000, canvasCoverage: 1,
    textLength: 2782, visibleLinks: 5, visibleControls: 7, scrollRatio: 1 };
  assert.equal(shouldProbeStartScreen({ ...website, hasDomStart: true, domStartText: 'PLAY REEL' }).probe, false);
  assert.equal(shouldProbeStartScreen({ ...website, hasDomStart: true, domStartText: 'EXPLORE' }).probe, false);
  // Exact strong start words still probe even on a rich page, and a
  // compound label on a game-like page still probes.
  assert.equal(shouldProbeStartScreen({ ...website, hasDomStart: true, domStartText: 'Begin' }).probe, true);
  assert.equal(shouldProbeStartScreen({ canvases: 1, contexts: 1, canvasCoverage: 1, textLength: 40,
    visibleLinks: 0, visibleControls: 1, scrollRatio: 1, hasDomStart: true, domStartText: 'PLAY REEL' }).probe, true);
});

test('ERR_ABORTED verify requests rechecked against the local copy', async () => {
  // Route navigation aborts in-flight lazy requests (logos, reel mp4,
  // hoisted.js on #38) even though the files are in dist. A served abort
  // is not a failure; a real 404 or unserved abort stays loud.
  const bad = [
    { status: 0, url: 'http://x/assets/logo.svg', error: 'net::ERR_ABORTED' },
    { status: 0, url: 'http://x/assets/gone.webp', error: 'net::ERR_ABORTED' },
    { status: 404, url: 'http://x/assets/missing.webp', error: '' },
  ];
  const fetchFn = async (u) => ({ ok: u.endsWith('logo.svg'), body: { cancel: async () => {} } });
  const kept = await filterAbortedServed(bad, fetchFn);
  assert.deepEqual(kept.map((b) => b.url), ['http://x/assets/gone.webp', 'http://x/assets/missing.webp']);
});
