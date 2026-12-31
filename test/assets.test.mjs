import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assets } from '../stages/assets.mjs';

// Issue #7: terrain/sets.json is only discovered by the first bundle scan and
// fetched in round 1. Variant expansion must run again after that fetch, or
// every terrain variant is missed and garbage literal-${} URLs are tried.
test('two-pass variants: sets.json fetched first, terrain variants captured', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-assets-'));
  const origin = 'https://site.test';
  const bundle = [
    'var EV=`/assets/`; var BAD=`/* Recursion detected. */`; var AU=`/assets/audio/`;',
    'fetch(`${EV}terrain/sets.json`); a(`terrain/pebbles.ktx2`,4);', // bare literal -> scan-base guesses incl. /assets/audio/terrain/pebbles.ktx2 in want (issue #8)
    'const a=(t,n,r)=>`terrain/${t}_${n}_${r?`luma`:`albedo`}.ktx2`',
    'const P=new Set([`fluid_ns`,`porous_surf`]); const nv=e=>`${EV}foam/foam_${e}.ktx2`',
  ].join(';');
  fs.mkdirSync(path.join(out, 'source', 'shipped'), { recursive: true });
  fs.writeFileSync(path.join(out, 'source', 'shipped', 'index.js'), bundle);
  fs.writeFileSync(path.join(out, 'source', 'manifest.json'), JSON.stringify({
    origin: origin + '/',
    pages: {},
    files: {
      [origin + '/assets/index.js']: { path: 'source/shipped/index.js', ct: 'text/javascript', bytes: bundle.length, firstParty: true },
    },
    later: [],
  }));
  const ktx2 = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const fetched = [];
  const realFetch = globalThis.fetch;
  const resp = (u, body, ct, status = 200) => ({
    ok: status < 300, status, url: String(u),
    headers: { get: (h) => (h === 'content-type' ? ct : null) },
    arrayBuffer: async () => Buffer.from(body),
  });
  globalThis.fetch = async (u) => {
    fetched.push(String(u));
    if (String(u).endsWith('/assets/terrain/sets.json')) {
      return resp(u, JSON.stringify([{ name: 'aerial_beach_01', res: ['1k'], luma: { lo: 1 } }]), 'application/json');
    }
    if (String(u).endsWith('.ktx2')) return resp(u, ktx2, 'image/ktx2');
    return resp(u, 'not found', 'text/plain', 404);
  };
  try {
    const r = await assets(out, {});
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    // Terrain variants enumerated only after sets.json arrived, and captured.
    assert.ok(man.files[origin + '/assets/terrain/aerial_beach_01_1k_albedo.ktx2'], JSON.stringify(Object.keys(man.files)));
    assert.ok(man.files[origin + '/assets/terrain/aerial_beach_01_1k_luma.ktx2']);
    assert.ok(man.files[origin + '/assets/foam/foam_porous_surf.ktx2']);
    // No garbage: no literal holes, no junk/audio-base variant URLs fetched.
    assert.ok(fetched.every((u) => !u.includes('${') && !u.includes('Recursion')), JSON.stringify(fetched));
    // Issue #8: the scan-base guess /assets/audio/terrain/pebbles.ktx2 sitting in
    // `want` must not prove /assets/audio/ as a variant base. Only captured
    // (`have`) paths prove a base, so no audio-base terrain variants are tried.
    assert.ok(!fetched.some((u) => /\/assets\/audio\/terrain\/.*(albedo|luma)/.test(u)), JSON.stringify(fetched));
    assert.equal(r.variantMissed, 0);
    assert.equal(r.status, 'done');
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// Messenger: worker dynamic imports (draco/glyph libs) were requested at
// runtime but never captured, and assets still said done while the decoded
// game hung on its loader. Runtime-required URLs are fetched; runtime
// failures fail loud partial with exact URLs.
test('runtime-required worker libs captured; runtime failure is loud partial', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-assets-'));
  const origin = 'https://site.test';
  fs.mkdirSync(path.join(out, 'source', 'shipped'), { recursive: true });
  fs.writeFileSync(path.join(out, 'source', 'shipped', 'index.js'), 'var EV=`/assets/`;');
  fs.writeFileSync(path.join(out, 'source', 'manifest.json'), JSON.stringify({
    origin: origin + '/', pages: {},
    files: { [origin + '/assets/index.js']: { path: 'source/shipped/index.js', ct: 'text/javascript', bytes: 18, firstParty: true } },
    runtimeRequests: [
      { url: origin + '/', status: 200, type: 'document' },
      { url: origin + '/assets/libs/draco/draco_decoder.wasm', status: 200, type: 'worker' },
      { url: origin + '/assets/libs/glyph/glyph.js', status: 200, type: 'worker' },
    ],
  }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => ({
    ok: true, status: 200, url: String(u),
    headers: { get: (h) => (h === 'content-type' ? (String(u).endsWith('.wasm') ? 'application/wasm' : 'text/javascript') : null) },
    arrayBuffer: async () => Buffer.from(String(u).endsWith('.wasm') ? [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0] : 'export default 1;'),
  });
  try {
    const r = await assets(out, {});
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.ok(man.files[origin + '/assets/libs/draco/draco_decoder.wasm']);
    assert.ok(man.files[origin + '/assets/libs/glyph/glyph.js']);
    assert.equal(r.runtimeMissing, 0);
    assert.equal(r.status, 'done');
    // Now a runtime request that failed on the OG: loud partial, exact URL.
    man.runtimeRequests.push({ url: origin + '/assets/gone.js', status: 404, type: 'script' });
    fs.writeFileSync(path.join(out, 'source', 'manifest.json'), JSON.stringify(man));
    const r2 = await assets(out, {});
    assert.equal(r2.status, 'partial');
    assert.equal(r2.runtimeFailed, 1);
    const man2 = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    assert.ok(man2.assetsMissed.some((m) => m.url === origin + '/assets/gone.js' && m.why === 'runtime'));
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(out, { recursive: true, force: true });
  }
});
