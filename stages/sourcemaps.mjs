// Stage 2: sourcemaps. If the site ships public source maps, recover the original file tree.
// Looks at: trailing //# sourceMappingURL comment (incl. inline data: maps), SourceMap / X-SourceMap header,
// then <file>.map as a last guess. Only plain public GETs.
import fs from 'node:fs';
import path from 'node:path';
import { log, write, writeJSON, readJSON } from '../lib/util.mjs';

function mapRef(text) {
  const m = text.slice(-4000).match(/[#@]\s*sourceMappingURL\s*=\s*([^\s*'"]+)\s*(\*\/)?\s*$/m);
  return m ? m[1] : '';
}

function cleanSourcePath(s) {
  return s.replace(/^webpack:\/\/[^/]*\//, '').replace(/^webpack:\/\//, '').replace(/^[a-z]+:\/\/\/?/i, '').replace(/\?.*$/, '')
    .split('/').filter((x) => x && x !== '.' && x !== '..').map((x) => x.replace(/[^\w.@+$-]/g, '_')).join('/') || 'unknown';
}

async function fetchText(u) {
  const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 DEA', accept: 'application/json,*/*' }, redirect: 'follow' });
  if (!r.ok) return null;
  const t = await r.text();
  return t.trimStart().startsWith('{') ? t : null;
}

export async function sourcemaps(out) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  const maps = [];
  let files = 0;
  for (const [u, f] of Object.entries(man.files)) {
    if (!/\.(m?js|css)$/i.test(f.path) && !/(javascript|css)/.test(f.ct)) continue;
    const text = fs.readFileSync(path.join(out, f.path), 'utf8');
    const ref = mapRef(text) || f.sourcemapHeader;
    let raw = null, mapUrl = '';
    try {
      if (ref && ref.startsWith('data:')) { mapUrl = 'inline'; raw = Buffer.from(ref.split(',')[1], /;base64/.test(ref) ? 'base64' : 'utf8').toString('utf8'); }
      else if (ref) { mapUrl = new URL(ref, u).href; raw = await fetchText(mapUrl); }
      if (!raw && f.firstParty) { mapUrl = u.replace(/(\?.*)?$/, '.map'); raw = await fetchText(mapUrl); }
    } catch (e) { raw = null; }
    if (!raw) continue;
    let map; try { map = JSON.parse(raw); } catch (e) { continue; }
    const sections = map.sections ? map.sections.map((s) => s.map) : [map];
    let n = 0;
    for (const m of sections) {
      (m.sources || []).forEach((s, i) => {
        const content = m.sourcesContent && m.sourcesContent[i];
        if (content == null) return;
        const rel = path.join('source', 'original', cleanSourcePath(s));
        write(path.join(out, rel), content); n++;
      });
    }
    write(path.join(out, 'source', 'maps', f.path.replace(/^source\/shipped\//, '') + '.map'), raw);
    maps.push({ file: u, map: mapUrl, sources: sections.reduce((a, m) => a + (m.sources || []).length, 0), withContent: n });
    files += n;
    log(`sourcemap ${u} -> ${n} original files`);
  }
  writeJSON(path.join(out, 'source', 'maps.json'), maps);
  if (!maps.length) return { skipped: true, note: 'no public source maps' };
  return { maps: maps.length, originalFiles: files };
}
