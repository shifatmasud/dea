import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAssetRefs, validateAssetBytes, parseRobots, robotsAllows, normalizePageUrl, isSafeClick } from '../lib/discover.mjs';

const refs = (s) => extractAssetRefs(s).refs.map((r) => r.ref);

test('bare relative texture (pebbles.ktx2 bug)', () => {
  assert.ok(refs('a(`terrain/pebbles.ktx2`,4)').includes('terrain/pebbles.ktx2'));
});
test('base-constant template resolves', () => {
  const s = 'var EV=`/assets/`; fetch(`${EV}terrain/sets.json`)';
  assert.ok(refs(s).includes('/assets/terrain/sets.json'));
});
test('identifier concat with base constant', () => {
  assert.ok(refs('const B="/assets/"; load(B+"models/ship.glb")').includes('/assets/models/ship.glb'));
});
test('literal concat, dynamic import, worker, css url', () => {
  const s = `import("./chunks/lazy.js"); new Worker(new URL('./w/worker.js',import.meta.url)); x("terrain/"+"pebbles.ktx2"); @font-face{src:url(../fonts/a.woff2)}`;
  const r = refs(s);
  assert.ok(r.includes('./chunks/lazy.js') && r.includes('./w/worker.js') && r.includes('terrain/pebbles.ktx2') && r.includes('../fonts/a.woff2'));
});
test('unknown template name is reported, not guessed', () => {
  const { refs: r, missedTemplates } = extractAssetRefs('load(`terrain/${name}.ktx2`)');
  assert.equal(r.length, 0);
  assert.equal(missedTemplates.length, 1);
});
test('non-assets and data urls ignored', () => {
  assert.deepEqual(refs('fetch("/api/users"); x("data:image/png;base64,AAAA"); y("hello world")'), []);
});
test('ktx2 byte validation', () => {
  const good = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  assert.equal(validateAssetBytes('https://x/assets/terrain/pebbles.ktx2', good), true);
  assert.equal(validateAssetBytes('https://x/pebbles.ktx2', Buffer.from('<!doctype html><html>404')), false);
  assert.equal(validateAssetBytes('https://x/a.wasm', Buffer.from([0, 0x61, 0x73, 0x6d])), true);
  assert.equal(validateAssetBytes('https://x/sets.json', Buffer.from('{"a":1}')), true);
  assert.equal(validateAssetBytes('https://x/sets.json', Buffer.from('<html>')), false);
});
test('robots disallow + allow override', () => {
  const rules = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok\nDisallow: /tmp$\n');
  assert.equal(robotsAllows(rules, '/about'), true);
  assert.equal(robotsAllows(rules, '/private/x'), false);
  assert.equal(robotsAllows(rules, '/private/ok'), true);
  assert.equal(robotsAllows(rules, '/tmp'), false);
});
test('normalize page url: same-origin, dedupe, no assets', () => {
  assert.equal(normalizePageUrl('https://x.test/about/?a=1#top', 'https://x.test'), 'https://x.test/about/');
  assert.equal(normalizePageUrl('https://other.test/about', 'https://x.test'), null);
  assert.equal(normalizePageUrl('/img/logo.png', 'https://x.test'), null);
});
test('safe click allowlist', () => {
  assert.equal(isSafeClick({ tag: 'button', ariaExpanded: 'false', text: 'Menu' }), true);
  assert.equal(isSafeClick({ tag: 'summary', text: 'Details' }), true);
  assert.equal(isSafeClick({ tag: 'button', role: 'tab', text: 'Specs' }), true);
  assert.equal(isSafeClick({ tag: 'button', text: 'Show more' }), true);
  assert.equal(isSafeClick({ tag: 'button', text: 'Buy now', ariaExpanded: 'false' }), false);
  assert.equal(isSafeClick({ tag: 'button', type: 'submit', text: 'Menu' }), false);
  assert.equal(isSafeClick({ tag: 'button', inForm: true, ariaExpanded: 'false', text: 'Menu' }), false);
  assert.equal(isSafeClick({ tag: 'a', href: 'https://x.test/about', ariaExpanded: 'false', text: 'Menu' }), false);
  assert.equal(isSafeClick({ tag: 'button', text: 'Delete account', ariaControls: 'x' }), false);
  assert.equal(isSafeClick({ tag: 'button', text: 'Random action' }), false);
});
