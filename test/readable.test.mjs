// Readable-code slice: deterministic semantic rename of minified bindings.
// Shipped code is never touched; this only produces a readable copy + map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeReadable } from '../lib/readable.mjs';
import { split, parse } from '../stages/split.mjs';

const renamesOf = (code) => makeReadable(code).renames;
const byOld = (code) => Object.fromEntries(renamesOf(code).map((r) => [r.old, r]));

test('readable: event handler param and DOM element renamed from usage', () => {
  const src = `const e = document.querySelector('.hero'); e.addEventListener('click', (t) => { t.preventDefault(); e.classList.add('on'); });`;
  const out = makeReadable(src);
  assert.match(out.code, /const element = document\.querySelector/);
  assert.match(out.code, /\(event\) => \{ event\.preventDefault\(\); element\.classList/);
  assert.equal(byOld(src).e.new, 'element');
  assert.equal(byOld(src).t.new, 'event');
  assert.ok(out.renames.every((r) => r.confidence && r.evidence));
});

test('readable: hooks destructures renamed, meaningful names kept', () => {
  const src = `function App(){ const [a,b] = useState(0); const c = useRef(null); const userProfile = load(); return a + c.current + userProfile.name; }`;
  const out = makeReadable(src);
  assert.match(out.code, /const \[state,\s*setState\] = useState/);
  assert.match(out.code, /const ref = useRef/);
  assert.match(out.code, /userProfile/);
  assert.ok(!out.renames.some((r) => r.old === 'userProfile'));
});

test('readable: three-ish constructors and canvas context renamed', () => {
  const src = `const a = new THREE.Scene(); const b = new THREE.PerspectiveCamera(45, 1); const c = new THREE.WebGLRenderer(); const d = document.createElement('canvas'); const e = d.getContext('webgl2'); c.render(a, b);`;
  const out = makeReadable(src);
  assert.match(out.code, /const scene = new THREE\.Scene/);
  assert.match(out.code, /const camera = new THREE\.PerspectiveCamera/);
  assert.match(out.code, /const renderer = new THREE\.WebGLRenderer/);
  assert.match(out.code, /const canvas = document\.createElement\('canvas'\)/);
  assert.match(out.code, /const glContext = canvas\.getContext/);
  assert.match(out.code, /renderer\.render\(scene, camera\)/);
});

test('readable: shadowing — inner binding renamed independently, outer refs intact', () => {
  const src = `const e = document.querySelector('.a'); function f(){ const e = document.createElement('div'); e.textContent = 'x'; return e; } e.classList.add('y'); f();`;
  const out = makeReadable(src);
  // outer becomes element, inner element2; no capture, still parses
  parse(out.code);
  assert.match(out.code, /const element = document\.querySelector/);
  assert.match(out.code, /const element2 = document\.createElement\('div'\); element2\.textContent/);
  assert.match(out.code, /element\.classList\.add\('y'\)/);
});

test('readable: collision with existing name gets a suffix, never captures', () => {
  const src = `const event = 'click'; const e = document.querySelector('.a'); e.addEventListener(event, (t) => t.preventDefault());`;
  const out = makeReadable(src);
  parse(out.code);
  assert.match(out.code, /const event = 'click'/);
  assert.match(out.code, /\(event2\) => event2\.preventDefault/);
});

test('readable: property names, globals and labels untouched; shorthand expands', () => {
  const src = `const e = document.querySelector('.a'); const o = { e, title: e.title }; console.log(o.e, window.e); outer: for (const t of [1]) { if (t) break outer; }`;
  const out = makeReadable(src);
  parse(out.code);
  assert.match(out.code, /\{ e: element, title: element\.title \}/);
  assert.match(out.code, /console\.log\(o\.e, window\.e\)/);
  assert.match(out.code, /outer: for/);
  assert.match(out.code, /break outer/);
});

test('readable: catch error, loop item/index, fetch response/data', async () => {
  const src = `async function load(){ try { const r = await fetch('/api'); const d = await r.json(); for (const t of d.items) console.log(t); d.items.forEach((u, i2) => console.log(u, i2)); } catch (e) { console.error(e); } }`;
  const out = makeReadable(src);
  parse(out.code);
  assert.match(out.code, /const response = await fetch/);
  assert.match(out.code, /const data = await response\.json/);
  assert.match(out.code, /for \(const item of data\.items\)/);
  assert.match(out.code, /catch \(error\)/);
});

test('readable: component hint from className, guessed name labelled', () => {
  const src = `const e = (t) => { const [a, b] = useState(false); return jsx('section', { className: 'hero-banner', children: t.title }); };`;
  const out = makeReadable(src);
  assert.equal(out.components.length, 1);
  assert.equal(out.components[0].name, 'HeroBanner');
  assert.equal(out.components[0].guessed, true);
  assert.ok(['high', 'medium', 'low'].includes(out.components[0].confidence));
  assert.match(out.code, /const HeroBanner = \(props\)/);
  assert.match(out.code, /guessed/i);
});

test('readable: eval/with bail out with a note, code unchanged for that scope', () => {
  const src = `function f(o){ with (o) { const e = document.querySelector('.a'); e.classList.add(x); } }`;
  const out = makeReadable(src);
  assert.ok(out.notes.some((n) => /with|eval/i.test(n)));
  assert.match(out.code, /const e = document\.querySelector/);
});

test('readable: integration — split writes _readable copy + rename map, shipped untouched', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-readable-'));
  try {
    fs.mkdirSync(path.join(out, 'source', 'shipped', 'example.com'), { recursive: true });
    fs.mkdirSync(path.join(out, 'source', 'pages'), { recursive: true });
    const shipped = `const e=document.querySelector('.hero');e.addEventListener('click',(t)=>{t.preventDefault();e.classList.add('on')});const a=new THREE.Scene();console.log(a);`;
    fs.writeFileSync(path.join(out, 'source', 'shipped', 'example.com', 'app.js'), shipped);
    fs.writeFileSync(path.join(out, 'source', 'pages', 'index.html'), '<!doctype html><script src="/app.js"></script>');
    fs.writeFileSync(path.join(out, 'source', 'manifest.json'), JSON.stringify({
      origin: 'https://example.com',
      pages: { '/': { path: 'source/pages/index.html', tag: 'index' } },
      files: { 'https://example.com/app.js': { path: 'source/shipped/example.com/app.js', ct: 'text/javascript', bytes: shipped.length, firstParty: true } },
    }));
    const res = await split(out);
    assert.equal(res.status, 'done');
    // shipped byte-for-byte untouched
    assert.equal(fs.readFileSync(path.join(out, 'source', 'shipped', 'example.com', 'app.js'), 'utf8'), shipped);
    const map = JSON.parse(fs.readFileSync(path.join(out, 'modules', '_readable', 'rename-map.json'), 'utf8'));
    assert.ok(map.modules.length >= 1);
    const all = map.modules.flatMap((m) => m.renames);
    assert.ok(all.some((r) => r.old === 'e' && r.new === 'element'));
    const readableFiles = map.modules.map((m) => m.readable).filter(Boolean);
    assert.ok(readableFiles.length >= 1);
    for (const rel of readableFiles) {
      const code = fs.readFileSync(path.join(out, 'modules', rel), 'utf8');
      parse(code); // readable copy parses
    }
    const index = JSON.parse(fs.readFileSync(path.join(out, 'modules', 'index.json'), 'utf8'));
    assert.ok(index.modules.some((m) => m.readable));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
