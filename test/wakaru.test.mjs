// Wakaru (Apache-2.0) in the readable pipeline: sourcemap name recovery ->
// webcrack deobfuscate -> Wakaru unpack/decompile -> DEA semantic rename.
// Readable copy only; fallback + note on any failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeReadableEnhanced } from '../lib/webcrack-readable.mjs';

test('wakaru: esbuild scope-hoisted bundle unpacked into modules', async () => {
  const src = `(()=>{var __defProp=Object.defineProperty;var __export=(target,all)=>{for(var name in all)__defProp(target,name,{get:all[name],enumerable:true})};var msg_exports={};__export(msg_exports,{msg:()=>msg});const msg="hi";var index_exports={};__export(index_exports,{main:()=>main});function main(){console.log(msg)}main();})();`;
  const out = await makeReadableEnhanced(src);
  assert.equal(out.wakaru.applied, true);
  assert.ok(out.wakaru.modules >= 2, `modules=${out.wakaru.modules}`);
  assert.match(out.code, /export const msg/);
  assert.match(out.code, /export function main/);
});

test('wakaru: transpiled async helper recovered to async/await', async () => {
  const src = `function asyncGeneratorStep(n,t,e,r,o,a,c){try{var i=n[a](c),u=i.value}catch(n){return void e(n)}i.done?t(u):Promise.resolve(u).then(r,o)}function _asyncToGenerator(n){return function(){var t=this,e=arguments;return new Promise(function(r,o){var a=n.apply(t,e);function _next(n){asyncGeneratorStep(a,r,o,_next,_throw,"next",n)}function _throw(n){asyncGeneratorStep(a,r,o,_next,_throw,"throw",n)}_next(void 0)})}}function _load(){return _load=_asyncToGenerator(function*(){const r=yield fetch("/api");return yield r.json()}),_load.apply(this,arguments)}function load(){return _load.apply(this,arguments)}`;
  const out = await makeReadableEnhanced(src);
  assert.equal(out.wakaru.applied, true);
  assert.match(out.code, /async/);
  assert.match(out.code, /await fetch/);
  assert.doesNotMatch(out.code, /asyncGeneratorStep/);
});

test('wakaru: sourcemap identifier recovery restores original name', async () => {
  const src = 'const e=1;console.log(e);';
  const sourceMap = JSON.stringify({ version: 3, file: 'app.js', sources: ['src/app.js'],
    sourcesContent: ['const count=1;console.log(count);'], names: ['count'],
    mappings: 'AAAA,MAAMA,kBAAiBA' });
  const out = await makeReadableEnhanced(src, { sourceMap });
  assert.equal(out.wakaru.applied, true);
  assert.match(out.code, /const count = 1/);
  assert.match(out.code, /console\.log\(count\)/);
});

test('wakaru: forced failure falls back, readable copy still produced', async () => {
  const src = `function _asyncToGenerator(n){return n}const e=document.querySelector('.hero');e.addEventListener('click',(t)=>{t.preventDefault()});`;
  const out = await makeReadableEnhanced(src, { forceWakaruFail: true });
  assert.equal(out.wakaru.applied, false);
  assert.ok(out.wakaru.notes.some((n) => /fallback/i.test(n)));
  assert.match(out.code, /element\.addEventListener/);
});
