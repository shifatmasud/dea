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
