// Detect framework, builder and bundler from the collected pages and shipped files. Pure heuristics; never fails.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON } from '../lib/util.mjs';

export function detect(out) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  const runtimeDir = path.join(out, 'runtime');
  const reports = [];
  for (const p of fs.existsSync(runtimeDir) ? fs.readdirSync(runtimeDir).filter((d) => fs.statSync(path.join(runtimeDir, d)).isDirectory()) : []) for (const v of fs.readdirSync(path.join(runtimeDir, p))) {
    const r = readJSON(path.join(runtimeDir, p, v, 'report.json')); if (r) reports.push(r);
  }
  const html = Object.values(man.pages).map((p) => fs.readFileSync(path.join(out, p.path), 'utf8')).join('\n');
  const urls = Object.keys(man.files);
  const jsFiles = Object.entries(man.files).filter(([u, f]) => /\.(m?js)(\?|$)/i.test(u) || /javascript/.test(f.ct));
  const jsHead = jsFiles.map(([, f]) => { try { return fs.readFileSync(path.join(out, f.path), 'utf8').slice(0, 400000); } catch (e) { return ''; } }).join('\n');
  const globals = new Set(reports.flatMap((r) => r.dom?.globals || []));
  const root = reports[0]?.dom?.root || {};
  const gen = reports[0]?.dom?.generator || '';
  const has = (re, s = html) => re.test(s);
  const sig = [];
  const add = (kind, name, why) => { if (!sig.find((s) => s.name === name)) sig.push({ kind, name, why }); };

  // Frameworks / builders
  if (root.nextData || has(/\/_next\/static\//) || globals.has('__NEXT_DATA__') || globals.has('next')) add('framework', 'Next.js', '/_next/static or __NEXT_DATA__');
  if (root.nuxt || has(/\/_nuxt\//) || globals.has('__NUXT__') || globals.has('$nuxt')) add('framework', 'Nuxt', '/_nuxt/ or __NUXT__');
  if (has(/\/_astro\//) || root.astroIsland || /astro/i.test(gen)) add('framework', 'Astro', '/_astro/ assets' + (root.astroIsland ? ', islands' : ''));
  if (has(/\/_app\/immutable\//) || globals.has('__sveltekit_dev') || has(/__sveltekit/)) add('framework', 'SvelteKit', '/_app/immutable/');
  else if (root.svelte || has(/svelte-[a-z0-9]{5,}/)) add('framework', 'Svelte', 'svelte-xxxx classes');
  if (root.framer || has(/framerusercontent\.com|framer\.com\/m\//) || /framer/i.test(gen)) add('builder', 'Framer', 'framerusercontent / data-framer-*');
  if (root.webflow || has(/webflow\.(js|com)|data-wf-page/) || /webflow/i.test(gen)) add('builder', 'Webflow', 'data-wf-* / webflow.js');
  if (root.wix || has(/static\.wixstatic\.com|parastorage\.com/)) add('builder', 'Wix', 'wixstatic / parastorage');
  if (has(/squarespace(-cdn)?\.com/) || /squarespace/i.test(gen)) add('builder', 'Squarespace', 'squarespace cdn');
  if (has(/cdn\.shopify\.com/) || globals.has('Shopify')) add('builder', 'Shopify', 'cdn.shopify.com');
  if (has(/wp-content|wp-includes/) || /wordpress/i.test(gen)) add('builder', 'WordPress', 'wp-content');
  if (has(/__remixContext/) || globals.has('__remixContext')) add('framework', 'Remix / React Router', '__remixContext');
  if (globals.has('__gatsby') || has(/___gatsby/)) add('framework', 'Gatsby', '___gatsby');
  if (has(/q:container|qwikloader/)) add('framework', 'Qwik', 'q:container');
  if (has(/ng-version=/)) add('framework', 'Angular', 'ng-version');
  if (root.vue || has(/__vue_app__|createApp\(|\bVue\b\.version|\["__v_isRef"\]|__v_isRef/, jsHead)) add('library', 'Vue', 'data-v-* / Vue runtime markers');
  if (has(/react-dom|__reactFiber|__SECRET_INTERNALS|reactjs\.org\/docs\/error-decoder|react\.dev\/errors/, jsHead) || globals.has('React')) add('library', 'React', 'React runtime markers');
  if (has(/\bsvelte\/internal|\$\$props|SvelteComponent/, jsHead)) add('library', 'Svelte runtime', 'svelte internals');
  if (has(/jQuery v\d|jquery(\.min)?\.js/, jsHead + urls.join(' ')) || globals.has('jQuery')) add('library', 'jQuery', 'jQuery banner');
  if (has(/REVISION\s*=\s*["']\d{3}|__THREE__/, jsHead) || globals.has('THREE')) { const m = jsHead.match(/REVISION\s*=\s*["'](\d{3})/); add('library', 'three.js' + (m ? ' r' + m[1] : ''), 'REVISION / __THREE__'); }
  if (has(/GreenSock|gsap\.registerPlugin|_gsScope/, jsHead) || globals.has('gsap')) add('library', 'GSAP', 'GreenSock markers');
  if (has(/lenis/i, jsHead) || globals.has('Lenis') || globals.has('lenis')) add('library', 'Lenis', 'lenis');
  if (has(/babylonjs|BABYLON\./, jsHead)) add('library', 'Babylon.js', 'BABYLON');
  if (has(/PIXI\.|pixi\.js/i, jsHead)) add('library', 'PixiJS', 'PIXI');
  if (has(/@react-three\/fiber|useFrame\(/, jsHead)) add('library', 'React Three Fiber', 'r3f markers');

  // Bundler / chunk format
  let bundler = 'plain';
  if (has(/webpackChunk|__webpack_require__|webpackJsonp/, jsHead)) bundler = 'webpack';
  else if (has(/\/_next\/static\/chunks\/turbopack|TURBOPACK/, jsHead + urls.join(' '))) bundler = 'turbopack';
  else if (has(/import\.meta\.url|__vitePreload|modulepreload|\/@vite\//, jsHead + html)) bundler = 'vite/rollup (ESM)';
  else if (jsFiles.length && has(/^\s*("use strict";)?\s*\(\(\)\s*=>\s*\{|^\s*\(function\s*\(\)\s*\{/m, jsHead)) bundler = 'iife (esbuild/rollup/other)';
  else if (jsFiles.length && has(/^\s*import\s|^\s*export\s/m, jsHead)) bundler = 'esm (rollup/esbuild)';
  const firstParty = jsFiles.filter(([, f]) => f.firstParty);
  const big = firstParty.filter(([, f]) => f.bytes > 200000);
  const shape = !firstParty.length ? 'no first-party JS' : firstParty.length === 1 || (big.length === 1 && big[0][1].bytes > 0.7 * firstParty.reduce((a, [, f]) => a + f.bytes, 0)) ? 'single hoisted bundle' : 'chunked';

  const gl = reports.some((r) => (r.gl?.contexts || []).some((c) => /webgl/.test(c.type)));
  const gpu = reports.some((r) => (r.gl?.contexts || []).some((c) => c.type === 'webgpu')) || has(/navigator\.gpu|requestAdapter\(|@vertex|@fragment|@compute/, jsHead);
  const wasm = urls.some((u) => /\.wasm(\?|$)/i.test(u)) || has(/WebAssembly\.(instantiate|compile)/, jsHead);
  const result = { signals: sig, bundler, shape, jsFiles: jsFiles.length, firstPartyJs: firstParty.length, webgl: gl, webgpu: gpu, wasm, generator: gen };
  writeJSON(path.join(out, 'runtime', 'detect.json'), result);
  return result;
}
