import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkWat, shaderMeta, unityMetadata } from '../lib/agent-readable.mjs';

test('chunkWat splits large WAT into agent-sized parts with a function index', () => {
  const wat = '(module\n' + Array.from({ length: 40 }, (_, i) => `  (func $f${i} (result i32)\n    i32.const ${i})\n`).join('') + ')\n';
  const { parts, index, totalBytes } = chunkWat(wat, 300);
  assert.ok(parts.length > 3);
  assert.ok(parts.every((p) => Buffer.byteLength(p) <= 300 + 200));
  assert.equal(parts.join(''), wat);
  assert.equal(index.length, 40);
  assert.equal(index[7].name, '$f7');
  assert.ok(index[7].part >= 1 && index[7].line >= 1);
  assert.equal(totalBytes, Buffer.byteLength(wat));
});

test('shaderMeta names kind, uniforms, attributes and a stable hash', () => {
  const frag = 'precision highp float; uniform mat4 _MVP; uniform sampler2D _MainTex; varying vec2 vUv; void main(){ gl_FragColor = texture2D(_MainTex, vUv); }';
  const m = shaderMeta(frag);
  assert.equal(m.kind, 'frag');
  assert.deepEqual(m.uniforms, ['_MVP', '_MainTex']);
  assert.match(m.hash, /^[0-9a-f]{12}$/);
  assert.equal(shaderMeta(frag).hash, m.hash);
  const vert = 'attribute vec3 position; uniform mat4 mvp; void main(){ gl_Position = mvp * vec4(position,1.0); }';
  assert.equal(shaderMeta(vert).kind, 'vert');
  assert.deepEqual(shaderMeta(vert).attributes, ['position']);
});

test('unityMetadata pulls product, company, version and build files', () => {
  const meta = unityMetadata([
    { path: 'source/shipped/x/Townscaper/Build/WebGL.wasm', bytes: 23000000 },
    { path: 'source/shipped/x/Townscaper/Build/WebGL.data', bytes: 32000000 },
    { path: 'source/shipped/x/Townscaper/Build/WebGL.framework.js', bytes: 400000 },
  ], 'createUnityInstance(canvas,{companyName:"Oskar Stalberg",productName:"Townscaper",productVersion:"1.0"}); Unity 2021.3.16f1');
  assert.equal(meta.engine, 'Unity');
  assert.equal(meta.productName, 'Townscaper');
  assert.equal(meta.companyName, 'Oskar Stalberg');
  assert.equal(meta.unityVersion, '2021.3.16f1');
  assert.equal(meta.files.length, 3);
  assert.equal(unityMetadata([{ path: 'a/b.js', bytes: 1 }], 'plain site'), null);
});
