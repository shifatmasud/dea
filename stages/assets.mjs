// Stage: assets. Make the snapshot complete enough to run on its own.
// 1. Media that arrived in pieces (HTTP 206 range requests) is fetched whole.
// 2. Saved first-party HTML, CSS and JS are scanned for same-origin asset paths that the visit never loaded
//    (lazy chunks, models, textures, fonts). Those are fetched too.
// Live mode fetches only from the site's own origin, politely (4 at a time, size caps). HAR mode reads the HAR only.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, write, urlToRel, log, BLOCKED_PATH } from '../lib/util.mjs';

const ASSET_EXT = 'png|jpe?g|webp|avif|gif|svg|ico|ktx2?|basis|glb|gltf|bin|buf|hdr|exr|riv|json|wasm|mp4|webm|mov|m4a|mp3|ogg|wav|woff2?|ttf|otf|eot|m?js|css|drc|ply|obj|fbx|usdz|lottie|atlas|fnt|vtt|csv|txt|glsl|frag|vert|wgsl';
const RE_STR = new RegExp(`["'\`(]\\s*((?:https?:)?(?:\\/\\/[\\w.-]+)?\\.{0,2}\\/[^"'\`()\\s<>{}$]+?\\.(?:${ASSET_EXT}))(?:[?#][^"'\`()\\s<>]*)?\\s*["'\`)]`, 'gi');

export async function assets(out, cfg, { har } = {}) {
  const mp = path.join(out, 'source', 'manifest.json');
  const man = readJSON(mp); if (!man) return { skipped: true, note: 'nothing collected' };
  const origin = new URL(man.origin);
  const host = origin.hostname.replace(/^www\./, '');
  const own = (x) => x.hostname === origin.hostname || x.hostname === host || x.hostname === 'www.' + host;
  const have = new Set(Object.keys(man.files).map((u) => u.split('?')[0]));
  const want = new Map();
  const consider = (u, why) => {
    let x; try { x = new URL(u); } catch (e) { return; }
    if (!/^https?:$/.test(x.protocol) || !own(x) || BLOCKED_PATH.test(x.pathname)) return;
    const k = x.origin + x.pathname; if (have.has(k) || want.has(k)) return;
    want.set(k, why);
  };
  for (const u of man.later || []) consider(u, 'range');
  // Scan saved text: pages, first-party JS/CSS/JSON. Files found by the scan are scanned too (a worker that loads a wasm).
  const isText = (u, f) => (f.firstParty !== false && /(javascript|ecmascript|css|json|html|svg)/i.test(f.ct || '')) || /\.(m?js|css|json)(\?|$)/i.test(u);
  const kindOf = (u, f) => (/css/.test(f.ct || '') || /\.css(\?|$)/.test(u) ? 'css' : 'js');
  const scan = (items) => {
    for (const [u, rel, kind] of items) {
      let s; try { const b = fs.readFileSync(path.join(out, rel)); if (b.length > 30e6) continue; s = b.toString('utf8'); } catch (e) { continue; }
      for (const m of s.matchAll(RE_STR)) {
        const ref = m[1];
        if (/^(https?:)?\/\//.test(ref) || ref.startsWith('/')) consider(new URL(ref, man.origin).href, 'scan');
        else if (kind !== 'html') consider(new URL(ref, u).href, 'scan'); // ./x.js in a module or url(../x.png) in CSS: relative to the file
      }
    }
  };
  scan([...Object.entries(man.pages).map(([u, p]) => [u, p.path, 'html']), ...Object.entries(man.files).filter(([u, f]) => isText(u, f)).map(([u, f]) => [u, f.path, kindOf(u, f)])]);
  const maxN = cfg.maxScanAssets ?? 800, cap = (cfg.maxAssetMB || 25) * 1e6;
  let budget = (cfg.maxTotalAssetMB ?? 500) * 1e6 - Object.values(man.files).reduce((a, f) => a + f.bytes, 0);
  let list = [...want.keys()].slice(0, maxN);
  let got = 0, missing = 0, tooBig = 0;
  const save = (u, buf, ct, why) => {
    const rel = path.join('source', 'shipped', urlToRel(u));
    write(path.join(out, rel), buf);
    man.files[u] = { path: rel, type: why === 'range' ? 'media' : 'asset', ct, bytes: buf.length, sourcemapHeader: '', firstParty: true, asset: true, via: why };
    have.add(u); budget -= buf.length; got++;
  };
  const one = async (u) => {
    if (budget <= 0) return;
    const why = want.get(u);
    if (har) {
      const rec = har.map.get(u); if (!rec || rec.status === 206) { missing++; return; }
      if (rec.body.length > cap) { tooBig++; return; }
      return save(u, rec.body, rec.ct, why);
    }
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 30000);
    try {
      const r = await fetch(u, { signal: ac.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (DEA private study)', referer: man.origin } });
      if (!r.ok || new URL(r.url).origin !== new URL(u).origin) { missing++; return; }
      const ct = r.headers.get('content-type') || '';
      if (/text\/html/.test(ct) && !/\.html?$/i.test(u)) { missing++; return; } // SPA fallback page, not the asset
      if (+(r.headers.get('content-length') || 0) > cap) { tooBig++; return; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > cap) { tooBig++; return; }
      save(u, buf, ct, why);
    } catch (e) { missing++; } finally { clearTimeout(t); }
  };
  const done = new Set();
  for (let round = 0; round < 4 && list.length; round++) {
    for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(one));
    list.forEach((u) => done.add(u));
    const fresh = list.filter((u) => man.files[u] && isText(u, man.files[u])).map((u) => [u, man.files[u].path, kindOf(u, man.files[u])]);
    scan(fresh);
    list = [...want.keys()].filter((u) => !done.has(u)).slice(0, Math.max(0, maxN - done.size));
  }
  delete man.later;
  writeJSON(mp, man);
  log(`assets: ${want.size} candidates, ${got} saved, ${missing} not found, ${tooBig} too big`);
  return { status: 'done', candidates: want.size, saved: got, notFound: missing, tooBig, note: want.size > maxN ? `capped at ${maxN}` : undefined };
}
