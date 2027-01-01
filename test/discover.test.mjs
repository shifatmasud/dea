import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAssetRefs, validateAssetBytes, parseRobots, robotsAllows, normalizePageUrl, isSafeClick, runtimeRequestDiff, detectLoaderStall, classifyWebGL2, isStartControl, startClickPoints, startProbePlan, secondStageVerdict, shouldProbeStartScreen, startProbeFailures } from '../lib/discover.mjs';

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

import { harvestManifestSets, expandAssetVariants } from '../lib/discover.mjs';
test('data-driven variants: sets x res x suffix, foam patterns, terraforma', () => {
  const bundle = [
    'var EV=`/assets/`; fetch(`${EV}terrain/sets.json`)',
    'const a=(t,n,r)=>({albedo:`terrain/${t}_${n}_${r?`luma`:`albedo`}.ktx2`,normal:`terrain/${t}_${n}`})',
    'const eH=async(t,n)=>load(`${EV}${t}_normal_${n}.ktx2`); const fmt=`bc5`, alt="eac"',
    'const P=new Set(Object.values({A:`fluid_ns`,B:`porous_surf`,C:`mediterranean`})); const nv=e=>e!==`fluid_ns`?{ktx:`${EV}foam/foam_${e}.ktx2`}:{ktx:`${EV}foam/foam.ktx2`}',
    'const JV=e=>[`albedo`,`normal`].map(t=>`${e}${t}${x===`2k`?``:`_1k`}.ktx2`); JV(`${EV}terrain/terraforma/`)',
  ].join(';');
  const { templates, literals, dirs, patternSets, callDirs, templateFns, excludedPatterns } = extractAssetRefs(bundle);
  const sets = harvestManifestSets([[{ name: 'aerial_beach_01', res: ['1k', '2k'], luma: { lo: 1 } }, { name: 'aerial_grass_rock', res: ['1k'] }]]);
  const v = expandAssetVariants({ templates, literals, sets, dirs, patternSets, callDirs, templateFns, excludedPatterns });
  assert.ok(v.includes('terrain/aerial_beach_01_1k_luma.ktx2'));
  assert.ok(v.includes('terrain/aerial_beach_01_2k_albedo.ktx2'));
  assert.ok(!v.includes('terrain/aerial_grass_rock_1k_luma.ktx2')); // no luma in manifest
  assert.ok(v.includes('/assets/terrain/aerial_beach_01_1k_normal_bc5.ktx2'));
  assert.ok(v.includes('/assets/terrain/aerial_grass_rock_1k_normal_eac.ktx2'));
  assert.ok(v.includes('/assets/foam/foam_porous_surf.ktx2'));
  assert.ok(v.includes('/assets/foam/foam.ktx2') && !v.includes('/assets/foam/foam_fluid_ns.ktx2'));
  assert.ok(v.includes('/assets/terrain/terraforma/albedo_1k.ktx2'));
  assert.ok(v.includes('/assets/terrain/terraforma/normal.ktx2'));
});

test('multi-hole template never yields literal ${} variants (issue #7)', () => {
  // sets not yet fetched (sets=[]) + foam patterns present: terrain/normal
  // multi-hole templates must stay unresolved, not get foam patterns stuffed
  // into the last hole leaving ${t}_${n} literal.
  const bundle = [
    'var EV=`/assets/`; fetch(`${EV}terrain/sets.json`)',
    'const a=(t,n,r)=>`terrain/${t}_${n}_${r?`luma`:`albedo`}.ktx2`',
    'const eH=async(t,n)=>load(`${EV}${t}_normal_${n}.ktx2`); const fmt=`bc5`',
    'const P=new Set([`fluid_ns`,`porous_surf`,`mediterranean`]); const nv=e=>`${EV}foam/foam_${e}.ktx2`',
  ].join(';');
  const { templates, literals, dirs, patternSets, callDirs, templateFns, excludedPatterns } = extractAssetRefs(bundle);
  const v = expandAssetVariants({ templates, literals, sets: [], dirs, patternSets, callDirs, templateFns, excludedPatterns });
  assert.ok(v.every((u) => !u.includes('${') && !u.includes('}')), JSON.stringify(v));
  assert.ok(!v.some((u) => /terrain\/.*(porous_surf|mediterranean)/.test(u)));
  assert.ok(v.includes('/assets/foam/foam_porous_surf.ktx2')); // single-hole still works
});

test('junk bases rejected, clean root base kept (issue #7)', () => {
  const s = 'var EV=`/assets/`; var BAD=`/* Recursion detected. */`; var SP=`/assets/my dir/`; var ST=`/assets/*/x/`; fetch(`${EV}terrain/sets.json`)';
  const { bases, refs: r } = extractAssetRefs(s);
  assert.deepEqual(bases, ['/assets/']);
  assert.ok(r.map((x) => x.ref).includes('/assets/terrain/sets.json'));
});

test('stem + extension templates with default-param name (hdri .hdr 404)', () => {
  const bundle = [
    'var EV=`/assets/`; var _V=`qwantani_sunset_puresky`;',
    'async function WV(e,t=_V){let n=`${EV}hdri/${t}_${e===`2k`?`2k`:`1k`}`;',
    'await Promise.all([loadAsync(`${n}.hdr`),fetch(`${n}.json`)]);}',
  ].join('');
  const { templates, literals, dirs, patternSets, callDirs, templateFns, excludedPatterns } = extractAssetRefs(bundle);
  const v = expandAssetVariants({ templates, literals, sets: [], dirs, patternSets, callDirs, templateFns, excludedPatterns });
  assert.ok(v.includes('/assets/hdri/qwantani_sunset_puresky_1k.hdr'), JSON.stringify(v));
  assert.ok(v.includes('/assets/hdri/qwantani_sunset_puresky_2k.hdr'));
  assert.ok(v.includes('/assets/hdri/qwantani_sunset_puresky_1k.json'));
  assert.ok(v.includes('/assets/hdri/qwantani_sunset_puresky_2k.json'));
  assert.equal(validateAssetBytes('https://x/a_1k.hdr', Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n')), true);
  assert.equal(validateAssetBytes('https://x/a_1k.hdr', Buffer.from('<!doctype html>')), false);
});

import { harvestManifestNames } from '../lib/discover.mjs';
test('local dir variable templates (duck.gltf / terrain.json JSON doctype bug)', () => {
  const bundle = [
    'var EV=`/assets/`;',
    'async function KV(e){let t=`${EV}duck/`;const[n,r]=await Promise.all([qV(`${t}duck.bin.deflate`),fetch(`${t}duck.gltf`).then(e=>e.json())]);}',
    'async function XV(e,t){let n=`${EV}terrain/terraforma/`;const r=await(await fetch(`${n}terrain.json`)).json();}',
    // multi-hole template nearby must not inherit the duck dir
    'const JV=e=>[`albedo`,`normal`].map(t=>`${e}${t}${x===`2k`?``:`_1k`}.ktx2`); JV(`${EV}terrain/terraforma/`)',
  ].join('');
  const r = refs(bundle);
  assert.ok(r.includes('/assets/duck/duck.gltf'), JSON.stringify(r));
  assert.ok(r.includes('/assets/duck/duck.bin.deflate'), JSON.stringify(r));
  assert.ok(r.includes('/assets/terrain/terraforma/terrain.json'), JSON.stringify(r));
  assert.ok(!r.some((x) => x.includes('/assets/duck/albedo')), JSON.stringify(r));
  assert.equal(validateAssetBytes('https://x/duck.gltf', Buffer.from('{"asset":{}}')), true);
  assert.equal(validateAssetBytes('https://x/duck.gltf', Buffer.from('<!doctype html>')), false);
});

test('manifest names enumerate same-dir variants only (luts.json -> .bin)', () => {
  const bundle = 'var EV=`/assets/`; fetch(`/assets/lut/${e}.bin`); fetch(`${EV}lut/luts.json`)';
  const { templates, literals, dirs, patternSets, callDirs, templateFns, excludedPatterns } = extractAssetRefs(bundle);
  const manifestNames = harvestManifestNames([
    { url: 'https://x.test/assets/lut/luts.json', value: [{ name: 'BlueHour', size: 32 }, { name: 'Waves', size: 32 }] },
    { url: 'https://x.test/assets/terrain/sets.json', value: [{ name: 'aerial_beach_01', res: ['1k'] }] },
  ]);
  const v = expandAssetVariants({ templates, literals, sets: [], dirs, patternSets, callDirs, templateFns, excludedPatterns, manifestNames });
  assert.ok(v.includes('/assets/lut/BlueHour.bin'), JSON.stringify(v));
  assert.ok(v.includes('/assets/lut/Waves.bin'));
  assert.ok(!v.includes('/assets/lut/aerial_beach_01.bin'));
});

test('new URL asset after giant template (basis_transcoder wasm 404)', () => {
  const bundle = [
    'var blob=`' + 'A'.repeat(5000) + '`,eB=`display-p3`;',
    'var nB=new URL(`/assets/basis_transcoder-VXdx5NbI.wasm`,``+import.meta.url).toString(),',
    'rB=new URL(`/assets/basis_transcoder-o4Hde_L7.js`,``+import.meta.url).toString();',
    'var w=new Worker(new URL("./chunks/boot.worker-abc.js",import.meta.url));',
    'fetch(`${EV}terrain/sets.json`); var EV=`/assets/`;',
  ].join('');
  const r = refs(bundle);
  assert.ok(r.includes('/assets/basis_transcoder-VXdx5NbI.wasm'), JSON.stringify(r));
  assert.ok(r.includes('/assets/basis_transcoder-o4Hde_L7.js'), JSON.stringify(r));
  assert.ok(r.includes('./chunks/boot.worker-abc.js'), JSON.stringify(r));
  assert.equal(validateAssetBytes('https://x/basis_transcoder.wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), true);
  assert.equal(validateAssetBytes('https://x/basis_transcoder.wasm', Buffer.from('<!doctype html>')), false);
});

test('array-map kinds + helper-arg filenames (terraforma Failed to fetch)', () => {
  const bundle = [
    'var EV=`/assets/`;',
    'const JV=e=>[`albedo`,`normal`].map(t=>`${e}${t}${x===`2k`?``:`_1k`}.ktx2`);',
    'async function XV(e){let n=`${EV}terrain/terraforma/`;const i=JV(n),j=JV(`${EV}terrain/terraforma/`);',
    'const s=async e=>{let t=await qV(`${n}${e}`);return t},c=async e=>{let t=await qV(`${n}${e}`);return t};',
    'await Promise.all([s(`height.bin`),qV(`${n}sediment.bin`),c(`layers0.bin`),c(`layers1.bin`)]);}',
    // unrelated later helper with same name must not borrow the terraforma dir
    'const s2=async e=>fetch(e); s(`unrelated.bin`);',
  ].join('');
  const r = refs(bundle);
  for (const f of ['albedo_1k.ktx2', 'normal_1k.ktx2', 'albedo.ktx2', 'normal.ktx2', 'height.bin', 'layers0.bin', 'layers1.bin', 'sediment.bin'])
    assert.ok(r.includes('/assets/terrain/terraforma/' + f), f + ' in ' + JSON.stringify(r));
});

test('suffix-dir worker libs (messenger draco/glyph loader hang)', () => {
  const bundle = [
    'const g=e=>{let n=e;for(;!n.endsWith("/assets/geometries");){n=n.substring(0,n.lastIndexOf("/"))}',
    'const s=`${n.substring(0,n.lastIndexOf("/"))}/libs/`,',
    'c=Promise.all([import(`${s}draco/draco_wasm_wrapper.js`),fetch(`${s}draco/draco_decoder.wasm`)]);};',
    'const h=e=>{const i=`${e.substring(0,e.lastIndexOf("/"))}/libs/`;',
    'return Promise.all([import(`${i}glyph/glyph.js`),fetch(`${i}glyph/glyph.wasm`)]);};',
  ].join('');
  const r = refs(bundle);
  for (const f of ['libs/draco/draco_wasm_wrapper.js','libs/draco/draco_decoder.wasm','libs/glyph/glyph.js','libs/glyph/glyph.wasm'])
    assert.ok(r.includes(f), f + ' in ' + JSON.stringify(r));
});

test('runtime request diff: missing + failed exact URLs', () => {
  const reqs = [
    { url: 'https://site.test/', status: 200, type: 'document' },
    { url: 'https://site.test/assets/app.js', status: 200, type: 'script' },
    { url: 'https://site.test/assets/libs/draco/draco_decoder.wasm', status: 200, type: 'worker' },
    { url: 'https://site.test/assets/gone.js', status: 404, type: 'script' },
    { url: 'https://other.test/x.js', status: 200, type: 'script' },
    { url: 'blob:https://site.test/f1325a4b-f82e-440c-b9dc-32df00d4150c', status: 206, type: 'media' },
    { url: 'data:audio/wav;base64,UklGRg==', status: 200, type: 'media' },
  ];
  const d = runtimeRequestDiff(reqs, ['https://site.test/assets/app.js'], 'https://site.test');
  assert.deepEqual(d.missing.map((m) => m.url), ['https://site.test/assets/libs/draco/draco_decoder.wasm']);
  assert.deepEqual(d.failed.map((f) => f.url), ['https://site.test/assets/gone.js']);
});

test('loader stall + SwiftShader WebGL2 guard', () => {
  const stall = detectLoaderStall({
    snapshots: [{ requests: 90, draws: 0, canvases: 0 }, { requests: 102, draws: 0, canvases: 0 }],
    consoleErrors: ['error: Failed to fetch dynamically imported module: /assets/libs/draco/draco_wasm_wrapper.js'],
    failedRequests: [{ url: '/assets/libs/draco/draco_wasm_wrapper.js', status: 404 }],
    webglExpected: true, bodyTextLength: 0,
  });
  assert.equal(stall.stalled, true);
  const healthy = detectLoaderStall({
    snapshots: [{ requests: 90, draws: 10, canvases: 1 }, { requests: 112, draws: 500, canvases: 1 }],
    consoleErrors: [], failedRequests: [], webglExpected: true, bodyTextLength: 0,
  });
  assert.equal(healthy.stalled, false);
  assert.equal(classifyWebGL2({ available: true, renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))' }).swiftshader, true);
  assert.equal(classifyWebGL2({ available: false }).ok, false);
});

test('loader setPath bases resolve bare textures (messenger atlas/uvchecker)', () => {
  const bundle = [
    'function setTexturesPath(){ktx2Loader.setTranscoderPath(`${client.absolutePath}/assets/libs/basis/`),',
    'ktx2Loader.setPath(`${client.absolutePath}/assets/images/`),bitmapLoader.setPath(`${client.absolutePath}/assets/images/`)}',
    'const DEFAULT_TEXTURE="uv/uvchecker-srgb.png"; textureLoader.load("atlas.png","srgb-nearest");',
  ].join('');
  const { bases } = extractAssetRefs(bundle);
  assert.ok(bases.includes('/assets/images/'), JSON.stringify(bases));
  assert.ok(bases.includes('/assets/libs/basis/'), JSON.stringify(bases));
  const r = refs(bundle);
  assert.ok(r.includes('atlas.png') && r.includes('uv/uvchecker-srgb.png'), JSON.stringify(r));
});

test('start-screen controls + canvas probe points (messenger Begin)', () => {
  assert.equal(isStartControl({ tag: 'button', text: 'Begin', visible: true }), true);
  assert.equal(isStartControl({ tag: 'div', text: '', cls: 'start-button', visible: true }), true);
  assert.equal(isStartControl({ tag: 'button', text: 'Start checkout', visible: true }), false);
  assert.equal(isStartControl({ tag: 'button', text: 'Begin', visible: true, inForm: true }), false);
  assert.equal(isStartControl({ tag: 'a', text: 'Play', href: 'https://other.test/', visible: true }), false);
  assert.equal(isStartControl({ tag: 'div', text: '', cls: 'restart-icon', visible: true }), false);
  const pts = startClickPoints(1280, 800);
  assert.deepEqual(pts[0], { x: 640, y: 696, label: 'lower-center' });
});

test('start-screen gate: no-start-button websites skip canvas probing', () => {
  // Plain website: no canvas, no DOM start control.
  assert.equal(shouldProbeStartScreen({ canvases: 0, textLength: 4000, visibleLinks: 20, visibleControls: 20, scrollRatio: 4 }).probe, false);
  // Normal website with a WebGL hero canvas: nav, copy, links, scrollable.
  // Must skip fast instead of probing the hero for up to the full budget.
  const hero = shouldProbeStartScreen({ canvases: 1, contexts: 1, draws: 500, canvasCoverage: 1, textLength: 2500, visibleLinks: 12, visibleControls: 14, scrollRatio: 3.5 });
  assert.equal(hero.probe, false, JSON.stringify(hero));
  // Fullscreen hero background but a real scrollable page under it: still a website.
  assert.equal(shouldProbeStartScreen({ canvases: 1, contexts: 1, canvasCoverage: 1, textLength: 180, visibleLinks: 2, visibleControls: 2, scrollRatio: 2.4 }).probe, false);
  // Messenger-like: fullscreen canvas, almost no DOM text/links, no scroll.
  const game = shouldProbeStartScreen({ canvases: 1, contexts: 1, draws: 500, canvasCoverage: 1, textLength: 40, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 });
  assert.equal(game.probe, true, JSON.stringify(game));
  // Loader/spinner over a mostly-canvas page still counts as start-screen evidence.
  assert.equal(shouldProbeStartScreen({ canvases: 1, contexts: 1, canvasCoverage: 0.6, spinner: true, textLength: 60, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 }).probe, true);
  // A real DOM Begin/Start control always probes, even on a content page.
  assert.equal(shouldProbeStartScreen({ canvases: 1, contexts: 1, canvasCoverage: 0.6, spinner: false, textLength: 40, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 }).probe, true, 'letterboxed canvas start screen');
  assert.equal(shouldProbeStartScreen({ canvases: 0, contexts: 2, canvasCoverage: 0, textLength: 0, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 }).probe, true, 'webgl context, canvas in shadow DOM');
  assert.equal(shouldProbeStartScreen({ hasDomStart: true, canvases: 0, textLength: 5000, visibleLinks: 30, visibleControls: 30, scrollRatio: 5 }).probe, true);
});

test('second-stage verdict: title-only is not gameplay', () => {
  // OG Begin loaded 75 more; decoded never pressed / pressed but nothing loaded
  assert.equal(secondStageVerdict({ ogNewRequests: 75, newRequests: 0 }).ok, false);
  // decoded reached second stage but geometries 404 + exceptions
  const bad = secondStageVerdict({ ogNewRequests: 75, newRequests: 70, badAfter: 70, exceptionsAfter: 3 });
  assert.equal(bad.reached, true); assert.equal(bad.ok, false);
  // clean second stage
  assert.equal(secondStageVerdict({ ogNewRequests: 75, newRequests: 75 }).ok, true);
  // plain site, no start screen either side
  assert.equal(secondStageVerdict({}).ok, true);
});

test('probe-fail is loud partial, never silent done', () => {
  // Skipped probe (website / no start): clean, no failures.
  assert.deepEqual(startProbeFailures([{ attempted: false, reached: false, newRequests: 0 }]), []);
  assert.deepEqual(startProbeFailures([]), []);
  assert.equal(secondStageVerdict({ attempted: false, ogAttempted: false }).ok, true);
  // Attempted but never reached, incl. probe error: failure with exact reason.
  const f = startProbeFailures([{ url: 'https://x.test/', attempted: true, reached: false, clicked: [{}, {}], newRequests: 1, error: 'boom' }]);
  assert.equal(f.length, 1);
  assert.match(f[0].reason, /start probe failed/);
  assert.match(f[0].reason, /boom/);
  // OG probe failed AND decoded probe failed: partial (the old silent-done gap).
  const both = secondStageVerdict({ ogAttempted: true, ogReached: false, ogNewRequests: 0, attempted: true, reached: false, newRequests: 0 });
  assert.equal(both.ok, false); assert.match(both.reasons.join('; '), /start probe failed/);
  // OG probe failed even if decoded somehow reached: still partial, OG stage-2 assets uncaptured.
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: false, attempted: true, reached: true, newRequests: 50 }).ok, false);
  // Decoded probe error counts as attempted-not-reached.
  const err = secondStageVerdict({ attempted: true, reached: false, newRequests: 0, probeError: 'click timeout' });
  assert.equal(err.ok, false); assert.match(err.reasons.join('; '), /click timeout/);
  // Both reached: ok. OG reached, decoded failed: partial.
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: true, ogNewRequests: 75, attempted: true, reached: true, newRequests: 70 }).ok, true);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: true, ogNewRequests: 75, attempted: true, reached: false, newRequests: 0 }).ok, false);
});

test('universal coverage: hash routes are pages, fragments are not; probe plan covers keyboard + off-centre', () => {
  assert.equal(normalizePageUrl('https://x.test/#/settings', 'https://x.test'), 'https://x.test/#/settings');
  assert.equal(normalizePageUrl('https://x.test/about#team', 'https://x.test'), 'https://x.test/about');
  const plan = startProbePlan(1280, 800);
  assert.ok(plan.some((a) => a.kind === 'key' && a.key === 'Enter'));
  assert.ok(plan.some((a) => a.kind === 'key' && a.key === 'Space'));
  assert.ok(plan.some((a) => a.kind === 'click' && a.x < 1280 * 0.4), JSON.stringify(plan));
  assert.ok(plan.some((a) => a.kind === 'click' && a.x > 1280 * 0.6), JSON.stringify(plan));
  assert.equal(plan[0].label, 'lower-center'); // Messenger class still first
});
