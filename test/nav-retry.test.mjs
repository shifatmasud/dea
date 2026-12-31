// Issue #33: origin connection timed out from the runner. Collect made one
// attempt per viewport, then hung in the raw-HTML fetch (~133s/view), and
// publish overwrote the previous GOOD decode with the failed one.
// Fix: retry transient navigation failures, fail fast on a dead blank page,
// and never publish a collect-failed / no-index decode over a good one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { collect } from '../stages/collect.mjs';
import { publish } from '../stages/publish.mjs';
import { loadConfig } from '../lib/util.mjs';
import { isTransientNavError, isBlankDom, navDecision } from '../lib/nav.mjs';
import { publishBlockReason } from '../lib/publish-guard.mjs';

test('transient nav errors classified; slow-but-loaded page never retried', () => {
  assert.equal(isTransientNavError('net::ERR_CONNECTION_TIMED_OUT at https://x.test/'), true);
  assert.equal(isTransientNavError('net::ERR_CONNECTION_RESET'), true);
  assert.equal(isTransientNavError('Navigation timeout of 12000 ms exceeded'), true);
  assert.equal(isTransientNavError('net::ERR_NAME_NOT_RESOLVED'), true);
  assert.equal(isTransientNavError('net::ERR_CERT_AUTHORITY_INVALID'), false);
  assert.equal(isBlankDom({ bodyTextLength: 0, elements: 3, canvases: 0 }), true);
  assert.equal(isBlankDom({ bodyTextLength: 0, elements: 40, canvases: 1 }), false, 'canvas loader is not blank');
  const dead = { gotoErr: 'net::ERR_CONNECTION_TIMED_OUT', docStatus: 0, dom: { bodyTextLength: 0, elements: 3, canvases: 0 } };
  assert.equal(navDecision({ ...dead, attempt: 1, maxAttempts: 3 }), 'retry');
  assert.equal(navDecision({ ...dead, attempt: 3, maxAttempts: 3 }), 'bail');
  // Document arrived / DOM alive despite goto timeout: proceed, never retry.
  assert.equal(navDecision({ gotoErr: 'Navigation timeout of 12000 ms exceeded', docStatus: 200, dom: dead.dom, attempt: 1, maxAttempts: 3 }), 'proceed');
  assert.equal(navDecision({ gotoErr: 'Navigation timeout of 12000 ms exceeded', docStatus: 0, dom: { bodyTextLength: 0, elements: 40, canvases: 1 }, attempt: 1, maxAttempts: 3 }), 'proceed');
  assert.equal(navDecision({ gotoErr: '', docStatus: 200, dom: dead.dom, attempt: 1, maxAttempts: 3 }), 'proceed');
});

test('publish guard: failed/no-index never overwrites; partial with pages may publish', () => {
  const goodManifest = { pages: { 'https://x.test/': {} } };
  assert.match(publishBlockReason([{ stage: 'collect', ok: false, error: 'no page could be collected' }], { pages: {} }), /collect failed/);
  assert.match(publishBlockReason([{ stage: 'collect', ok: true, status: 'done' }, { stage: 'site', ok: true, status: 'partial', note: 'build ran but made no index.html' }], goodManifest), /no index\.html/);
  assert.match(publishBlockReason([{ stage: 'collect', ok: true, status: 'done' }], { pages: {} }), /no page/);
  assert.equal(publishBlockReason([
    { stage: 'collect', ok: true, status: 'partial', note: 'loader stall' },
    { stage: 'assets', ok: true, status: 'partial', note: 'missing x' },
    { stage: 'site', ok: true, status: 'done' },
  ], goodManifest), '', 'partial-but-real decode still publishes');
});

test('publish() itself refuses an empty decode before touching GitHub', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-pubguard-'));
  try {
    fs.mkdirSync(path.join(out, 'source'), { recursive: true });
    fs.writeFileSync(path.join(out, 'source', 'manifest.json'), JSON.stringify({ pages: {}, files: {} }));
    const r = await publish(out, { url: 'https://x.test/', slug: 'x-test' });
    assert.equal(r.pushed, false);
    assert.match(r.note, /publish skipped/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

const cfgFor = (url) => ({ ...loadConfig(url), discover: 0, crawlDelayMs: 0, settleMs: 300,
  scrollSteps: 0, viewports: { desktop: { width: 1280, height: 800 } },
  loadCapMs: 8000, navRetryDelayMs: 100, robots: false });

test('fixture: socket destroyed twice, third navigation collects (retry)', { timeout: 120000 }, async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(404); return res.end(); }
    hits++;
    if (hits <= 2) return req.socket.destroy(); // connection reset class
    const body = '<!doctype html><title>Flaky</title><h1>Flaky origin recovered</h1><p>' + 'real copy '.repeat(80) + '</p>';
    res.writeHead(200, { 'content-type': 'text/html', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-navretry-'));
  try {
    const r = await collect(cfgFor(base + '/'), out);
    assert.equal(r.pages, 1, JSON.stringify(r));
    assert.ok(hits >= 3, `expected retries, hits=${hits}`);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.equal(Object.keys(man.pages).length, 1);
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
});

test('fixture: dead origin fails fast, no minutes-long hang', { timeout: 120000 }, async () => {
  // Reserve then release a port so connections are refused immediately.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-navdead-'));
  try {
    const t0 = Date.now();
    await assert.rejects(() => collect(cfgFor(`http://127.0.0.1:${port}/`), out), /no page could be collected/);
    const ms = Date.now() - t0;
    assert.ok(ms < 45000, `dead origin must fail fast, took ${ms}ms`);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.deepEqual(Object.keys(man.pages), []);
    assert.ok((man.errors || []).some((e) => /navigation/i.test(e.error)), 'exact nav failure recorded: ' + JSON.stringify(man.errors));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

import { collectQueue, bareEntryOf } from '../lib/collect-entry.mjs';
test('both forms: exact given URL plus bare entry companion', () => {
  // Deep link given: deep exact first, bare entry second.
  assert.deepEqual(collectQueue(loadConfig('https://oskarstalberg.com/Townscaper/#GSB0seed')),
    ['https://oskarstalberg.com/Townscaper/#GSB0seed', 'https://oskarstalberg.com/Townscaper/']);
  // Bare slashless given (issue #33 exact): exact first, canonical bare second.
  assert.deepEqual(collectQueue(loadConfig('https://oskarstalberg.com/Townscaper')),
    ['https://oskarstalberg.com/Townscaper', 'https://oskarstalberg.com/Townscaper/']);
  // Canonical bare given: slashless form is the companion.
  assert.deepEqual(collectQueue(loadConfig('https://oskarstalberg.com/Townscaper/')),
    ['https://oskarstalberg.com/Townscaper/', 'https://oskarstalberg.com/Townscaper']);
  // Root: bare and deep are the same form, one entry.
  assert.deepEqual(collectQueue(loadConfig('https://example.com/')), ['https://example.com/']);
  assert.equal(bareEntryOf('https://x.test/game/?a=1#seed'), 'https://x.test/game/');
  // Explicit pages still override, no companion injected.
  assert.deepEqual(collectQueue({ ...loadConfig('https://x.test/game/#s'), pages: ['/only'] }), ['https://x.test/only']);
});
