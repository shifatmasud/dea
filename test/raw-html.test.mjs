import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeHtmlBuffer, fetchRawHtml, fetchRawHtmlFull, htmlEncoding } from '../lib/raw-html.mjs';

test('UTF-16LE BOM html decodes to utf8 text (Island #41: 82MB single file)', () => {
  const html = '<!doctype html><title>Island</title>';
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(html, 'utf16le')]);
  assert.equal(decodeHtmlBuffer(buf), html);
});

test('UTF-16BE BOM and plain utf8 decode', () => {
  const html = '<title>x</title>';
  const be = Buffer.from(html, 'utf16le').swap16();
  assert.equal(decodeHtmlBuffer(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), html);
  assert.equal(decodeHtmlBuffer(Buffer.from(html)), html);
});

test('fetchRawHtml streams a large utf16 document whole', async () => {
  const html = '<!doctype html>' + 'x'.repeat(2_000_000);
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(html, 'utf16le')]);
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length }); res.end(body); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const out = await fetchRawHtml(`http://127.0.0.1:${srv.address().port}/Island/`, { timeoutMs: 30000 });
    assert.equal(out, html);
  } finally { srv.close(); }
});

test('fetchRawHtmlFull keeps original UTF-16 bytes (binary-in-code-units, Island #48)', async () => {
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<title>x</title>', 'utf16le'), Buffer.from([0x00, 0xd8, 0x41, 0x00])]);
  assert.equal(htmlEncoding(body), 'utf-16le');
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const full = await fetchRawHtmlFull(`http://127.0.0.1:${srv.address().port}/`, { timeoutMs: 30000 });
    assert.equal(full.encoding, 'utf-16le');
    assert.ok(full.bytes.equals(body));
  } finally { srv.close(); }
});

test('orig-only page builds into dist (Island Vercel empty-dist 404)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-origonly-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'source', 'pages'), { recursive: true });
    const tpl = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'site', 'build.mjs');
    fs.copyFileSync(tpl, path.join(root, 'scripts', 'build.mjs'));
    const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<title>Island</title>', 'utf16le')]);
    fs.writeFileSync(path.join(root, 'source', 'pages', 'Island.html.orig'), body);
    // No transcoded Island.html: orig-only, exactly as Island ships.
    fs.writeFileSync(path.join(root, 'source', 'manifest.json'), JSON.stringify({
      origin: 'https://t9t9.github.io', url: 'https://t9t9.github.io/Island/', files: {},
      pages: { 'https://t9t9.github.io/Island/': { path: 'source/pages/Island.html', origPath: 'source/pages/Island.html.orig' } },
    }));
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { encoding: 'utf8' });
    assert.ok(fs.readFileSync(path.join(root, 'dist', 'Island', 'index.html')).equals(body), 'orig bytes in dist');
    assert.ok(fs.readFileSync(path.join(root, 'dist', 'index.html'), 'utf8').includes('/Island/'), 'root redirect written');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
