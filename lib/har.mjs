// HAR import: decode from a HAR file Shifat exported himself after visiting a site as a normal visitor.
// Secrets are stripped before anything is written: cookies, auth headers, tokens in headers and query strings.
// The HAR file itself is never copied into the output repo.
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { write, writeJSON, urlToRel, log } from './util.mjs';

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth.*|x-csrf.*|x-xsrf.*|.*token.*|.*session.*|cf-.*clearance.*)$/i;
const SECRET_PARAM = /^(token|access_token|id_token|refresh_token|auth|key|api_key|apikey|sig|signature|session|sid|code|state|jwt|password|secret|__cf_chl_.*|cf_clearance|x-amz-.*|expires|policy|key-pair-id)$/i;

export function redactUrl(u) {
  try { const x = new URL(u); for (const k of [...x.searchParams.keys()]) if (SECRET_PARAM.test(k)) x.searchParams.set(k, 'REDACTED'); return x.href; } catch (e) { return u; }
}
const cleanHeaders = (hs) => Object.fromEntries((hs || []).filter((h) => !SECRET_HEADER.test(h.name) && !h.name.startsWith(':')).map((h) => [h.name.toLowerCase(), h.value]));

// Accepts a .har, a .har.gz, or a folder of them (parts from browserless-har.mjs). Tolerates missing bodies and timings.
function readHarFiles(p) {
  const files = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => /\.har(\.gz)?$/i.test(f)).sort().map((f) => path.join(p, f)) : [p];
  const all = [];
  for (const f of files) {
    let buf = fs.readFileSync(f);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    let txt = buf.toString('utf8'); if (/^[A-Za-z0-9+/=\s]+$/.test(txt.slice(0, 200)) && !txt.trimStart().startsWith('{')) { const b = Buffer.from(txt, 'base64'); txt = (b[0] === 0x1f ? zlib.gunzipSync(b) : b).toString('utf8'); }
    try { const j = JSON.parse(txt); all.push(...(j.log?.entries || j.entries || [])); } catch (e) { log(`HAR ${f}: unreadable (${e.message})`); }
  }
  return { files, entries: all };
}

export function loadHar(file) {
  const har = { log: { entries: readHarFiles(file).entries } };
  const entries = (har.log?.entries || []).filter((e) => e.request?.method === 'GET' && e.response && e.response.status >= 200 && e.response.status < 400);
  const map = new Map();
  for (const e of entries) {
    const c = e.response.content || {};
    if (c.text == null || c.text === '') continue;
    const body = c.encoding === 'base64' ? Buffer.from(c.text, 'base64') : Buffer.from(c.text, 'utf8');
    const headers = cleanHeaders(e.response.headers);
    const ct = c.mimeType || headers['content-type'] || '';
    const rec = { url: e.request.url, status: e.response.status === 304 ? 200 : e.response.status, headers, ct, body, type: e._resourceType || '' };
    map.set(e.request.url, rec);
    const noq = e.request.url.split('?')[0]; if (!map.has(noq)) map.set(noq, rec);
  }
  return { map, entries: entries.length, pages: (har.log?.pages || []).map((p) => p.title) };
}

// Write shipped files and pages straight from the HAR bodies (offline, before any replay).
export function harToSource(har, cfg, out) {
  const origin = new URL(cfg.url).origin;
  const host = new URL(origin).hostname.replace(/^www\./, '');
  const manifest = { origin, url: cfg.url, source: 'HAR import', collectedAt: new Date().toISOString(), pages: {}, files: {}, skipped: [], thirdParty: [], blocked: [], pending: [] };
  const seen = new Set();
  for (const rec of har.map.values()) {
    if (seen.has(rec)) continue; seen.add(rec);
    const u = rec.url; const x = new URL(u);
    const firstParty = x.origin === origin || x.hostname.endsWith('.' + host);
    const isDoc = rec.type === 'document' || (/text\/html/.test(rec.ct) && firstParty);
    if (isDoc && firstParty) {
      const tag = (x.pathname.replace(/^\/|\/$/g, '').replace(/[^\w-]+/g, '_')) || 'home';
      const rel = path.join('source', 'pages', tag + '.html');
      write(path.join(out, rel), rec.body);
      manifest.pages[x.origin + x.pathname] = { tag, path: rel, status: rec.status, headers: rec.headers };
      continue;
    }
    const code = /(javascript|ecmascript|css|json|wasm|glsl|wgsl|svg|xml)/i.test(rec.ct) || /\.(m?js|css|wasm|map|glsl|frag|vert|wgsl)(\?|$)/i.test(u);
    // Assets (images, fonts, media, models) are kept too, so the output builds into a working static copy.
    const asset = !code && cfg.assets !== false && rec.status !== 206 && !/text\/html/i.test(rec.ct) && rec.body.length <= (cfg.maxAssetMB || 90) * 1e6;
    if (!code && !asset) continue;
    const rel = path.join('source', 'shipped', urlToRel(u));
    write(path.join(out, rel), rec.body);
    manifest.files[redactUrl(u)] = { path: rel, type: rec.type, ct: rec.ct, bytes: rec.body.length, sourcemapHeader: rec.headers['sourcemap'] || rec.headers['x-sourcemap'] || '', firstParty, ...(asset ? { asset: true } : {}) };
  }
  writeJSON(path.join(out, 'source', 'manifest.json'), manifest);
  log(`HAR: ${har.entries} entries -> ${Object.keys(manifest.pages).length} pages, ${Object.keys(manifest.files).length} files`);
  return manifest;
}

// Puppeteer request handler for replay: answer from the HAR, abort everything else (no live probing).
export function replayHandler(har) {
  return (req) => {
    const rec = har.map.get(req.url()) || har.map.get(req.url().split('?')[0]);
    if (!rec || req.method() !== 'GET') return req.abort('blockedbyclient').catch(() => {});
    const headers = { 'content-type': rec.ct || 'application/octet-stream', 'access-control-allow-origin': '*' };
    return req.respond({ status: rec.status, headers, body: rec.body }).catch(() => {});
  };
}
