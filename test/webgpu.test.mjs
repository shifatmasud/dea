import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWebgpu } from '../stages/tech.mjs';

test('static WGSL success counts done with honest no-adapter note', () => {
  const r = classifyWebgpu({ runtimeCount: 0, staticWgsl: 3, runtimeWgsl: 0, probe: ['no adapter'], splitProblems: [] });
  assert.equal(r.status, 'done');
  assert.equal(r.mode, 'static-only');
  assert.match(r.note, /no WebGPU adapter on the runner/);
  assert.match(r.note, /WGSL extracted statically/);
});

test('runtime capture counts done', () => {
  const r = classifyWebgpu({ runtimeCount: 1, staticWgsl: 0, runtimeWgsl: 2, probe: ['adapter available'], splitProblems: [] });
  assert.equal(r.status, 'done');
  assert.equal(r.mode, 'runtime');
});

test('WebGPU used but no WGSL extracted stays partial', () => {
  const r = classifyWebgpu({ runtimeCount: 0, staticWgsl: 0, runtimeWgsl: 0, probe: ['no adapter'], splitProblems: [] });
  assert.equal(r.status, 'partial');
  assert.match(r.note, /no WGSL extracted/);
});

test('split parse problems make static extraction partial', () => {
  const r = classifyWebgpu({ runtimeCount: 0, staticWgsl: 3, runtimeWgsl: 0, probe: ['no adapter'], splitProblems: ['x.js: parse failed'] });
  assert.equal(r.status, 'partial');
  assert.match(r.note, /incomplete/);
});
