// Pure discovery helpers: asset-reference extraction, byte validation, robots, safe clicks.
// No I/O here, so every rule is unit-testable with fixtures.
const ASSET_EXT = 'png|jpe?g|webp|avif|gif|svg|ico|ktx2?|basis|glb|gltf|bin|buf|hdr|exr|riv|json|wasm|mp4|webm|mov|m4a|mp3|ogg|wav|woff2?|ttf|otf|eot|m?js|css|map|drc|ply|obj|fbx|usdz|lottie|atlas|fnt|vtt|csv|txt|glsl|frag|vert|wgsl|worker';
export const ASSET_RE = new RegExp(`\\.(?:${ASSET_EXT})(?:[?#][^\\s"'\\\`<>)]*)?$`, 'i');
const clean = (s) => s.replace(/\\(.)/g, '$1').trim();
const isAssetRef = (s) => !!s && s.length < 400 && !/[\s<>{}]/.test(s) && !/^(data|blob|javascript|mailto|tel):/i.test(s) && ASSET_RE.test(s);

// Extract asset references from JS/CSS/HTML text.
// Handles: absolute/root/./ ../ refs, bare relative refs (terrain/pebbles.ktx2),
// base-constant templates (`${EV}terrain/sets.json` with var EV=`/assets/`),
// identifier+literal concat (EV+"terrain/x.ktx2"), literal+literal concat,
// dynamic import()/Worker/fetch strings (plain string literals), CSS url().
// Unresolvable templates (unknown ${name} inside the filename) are reported, never guessed.
export function extractAssetRefs(text) {
  const s = String(text || '');
  const refs = [], seen = new Set(), missedTemplates = [];
  const add = (ref, kind) => { ref = clean(ref); if (isAssetRef(ref) && !seen.has(ref)) { seen.add(ref); refs.push({ ref, kind }); } };

  // Base constants: var/let/const NAME = "/assets/" (also minified ,NAME=`/assets/`)
  const bases = {};
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=\s*(["'`])((?:\/|\.\/|\.\.\/)[^"'`$]*\/)\2/g)) bases[m[1]] = m[3];

  // Template literals with substitutions.
  for (const m of s.matchAll(/`([^`]{1,400})`/g)) {
    const t = m[1];
    if (!t.includes('${')) { add(t, 'string'); continue; }
    let resolved = t, unknown = false;
    resolved = resolved.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (all, name) => {
      if (bases[name] != null) return bases[name];
      unknown = true; return all;
    });
    if (!unknown) { add(resolved, 'template'); continue; }
    if (/\$\{[^}]*\}/.test(resolved)) {
      // Concrete suffix after the last substitution can still be tried as a bare ref.
      const suffix = resolved.slice(resolved.lastIndexOf('}') + 1);
      if (isAssetRef(suffix) && /[\w-]+\.[a-z0-9]+(?:[?#].*)?$/i.test(suffix)) add(suffix.replace(/^\//, ''), 'template-suffix');
      else if (ASSET_RE.test(resolved.replace(/\$\{[^}]*\}/g, 'x'))) missedTemplates.push(t.slice(0, 200));
    }
  }
  // Identifier + literal concat: EV + "terrain/x.ktx2"
  for (const m of s.matchAll(/\b([A-Za-z_$][\w$]*)\s*\+\s*(["'])([^"']{1,300})\2/g)) {
    if (bases[m[1]] != null) add(bases[m[1]] + m[3], 'concat');
    else add(m[3], 'concat-bare');
  }
  // Literal + literal concat: "terrain/" + "pebbles.ktx2"
  for (const m of s.matchAll(/(["'])([^"']{1,200})\1\s*\+\s*(["'])([^"']{1,200})\3/g)) add(m[2] + m[4], 'concat');
  // Plain string literals (covers import(), new Worker(), fetch(), src=, href=).
  for (const m of s.matchAll(/(["'])((?:[^"'\\\s]|\\.){1,400}?)\1/g)) add(m[2], 'string');
  // CSS url(...) unquoted or quoted.
  for (const m of s.matchAll(/url\(\s*["']?([^)"'\s]{1,400})["']?\s*\)/gi)) add(m[1], 'css-url');
  return { refs, bases: Object.values(bases), missedTemplates: [...new Set(missedTemplates)] };
}

// Byte-level validation for known formats. Returns true (valid), false (wrong bytes,
// e.g. an SPA fallback page saved as .ktx2), or null (no signature known).
export function validateAssetBytes(url, buf) {
  if (!buf || !buf.length) return false;
  const ext = (String(url).split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  const head = buf.subarray(0, 16);
  const magic = (...bytes) => bytes.every((b, i) => head[i] === b);
  const ascii = (str, off = 0) => head.subarray(off, off + str.length).toString('latin1') === str;
  switch (ext) {
    case 'ktx2': return magic(0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a); // «KTX 20»\r\n\x1A\n
    case 'ktx': return magic(0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'wasm': return magic(0x00, 0x61, 0x73, 0x6d);
    case 'png': return magic(0x89, 0x50, 0x4e, 0x47);
    case 'jpg': case 'jpeg': return magic(0xff, 0xd8);
    case 'gif': return ascii('GIF8');
    case 'webp': return ascii('RIFF') && ascii('WEBP', 8);
    case 'glb': return ascii('glTF');
    case 'woff': return ascii('wOFF');
    case 'woff2': return ascii('wOF2');
    case 'json': { const t = buf.toString('utf8').trimStart(); return t.startsWith('{') || t.startsWith('['); }
    case 'svg': return buf.subarray(0, 1024).toString('utf8').includes('<svg');
    case 'js': case 'mjs': case 'css': { const t = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase(); return !t.startsWith('<!doctype') && !t.startsWith('<html'); }
    default: return null;
  }
}

// robots.txt: collect Disallow/Allow rules for `*` (and dea). Longest match wins, Allow breaks ties.
export function parseRobots(text) {
  const rules = []; let agents = [], active = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim(); if (!line) continue;
    const [k, ...rest] = line.split(':'); const v = rest.join(':').trim(); const key = k.trim().toLowerCase();
    if (key === 'user-agent') { if (agents.length && rules._started) agents = []; agents.push(v.toLowerCase()); active = agents.includes('*') || agents.includes('dea'); }
    else if ((key === 'disallow' || key === 'allow') && active && v) { rules.push({ type: key, path: v }); rules._started = true; }
  }
  return rules;
}
export function robotsAllows(rules, pathname) {
  let best = null;
  for (const r of rules || []) {
    const pat = r.path.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$');
    if (new RegExp('^' + pat).test(pathname) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.type === 'allow'))) best = r;
  }
  return !best || best.type === 'allow';
}

// Normalize a crawl candidate: same-origin only, hash/query stripped (dedupe), no asset files.
export function normalizePageUrl(href, origin) {
  let x; try { x = new URL(href, origin); } catch (e) { return null; }
  if (x.origin !== origin || !/^https?:$/.test(x.protocol)) return null;
  if (/\.(pdf|zip|png|jpe?g|webp|gif|svg|mp4|webm|mp3|woff2?|ktx2?|glb|wasm|css|m?js|json)$/i.test(x.pathname)) return null;
  x.hash = ''; x.search = '';
  return x.href;
}

const CLICK_DENY = /\b(submit|buy|purchase|checkout|pay|order|delete|remove|destroy|logout|log out|sign ?in|sign ?up|login|register|download|install|subscribe|unsubscribe|confirm|accept|agree|allow|save|send|post|publish|upload|reset|clear|add to cart|book|reserve|apply|join|follow|like|share)\b/i;
const CLICK_ALLOW_TEXT = /^(menu|open menu|close menu|show more|show less|expand|collapse|details|more|view all|load more|next|previous|prev|tab|toggle navigation)$/i;
// Safe-click allowlist. Descriptor comes from the page; decision is pure and tested.
// Only disclosure/tab/accordion/menu controls. Never forms, submit, navigation links,
// or anything whose label smells destructive, transactional, or auth-related.
export function isSafeClick(d) {
  if (!d || d.disabled || d.visible === false || d.inForm) return false;
  if (d.type && /^(submit|reset|file|image)$/i.test(d.type)) return false;
  const text = String(d.text || '').trim();
  if (text && CLICK_DENY.test(text)) return false;
  if (d.href && !/^#/.test(d.href) && !/^javascript:void/i.test(d.href)) return false; // real links are crawled, not clicked
  if (d.tag === 'summary') return true;
  if (d.role === 'tab') return true;
  if (d.ariaExpanded != null || d.ariaHasPopup != null || d.ariaControls) return true;
  if (d.tag === 'button' && CLICK_ALLOW_TEXT.test(text)) return true;
  return false;
}
