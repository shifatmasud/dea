// Pure discovery helpers: asset-reference extraction, byte validation, robots, safe clicks.
// No I/O here, so every rule is unit-testable with fixtures.
const ASSET_EXT = 'png|jpe?g|webp|avif|gif|svg|ico|ktx2?|basis|glb|gltf|bin|buf|hdr|exr|riv|json|wasm|mp4|webm|mov|m4a|mp3|ogg|wav|woff2?|ttf|otf|eot|deflate|m?js|css|map|drc|ply|obj|fbx|usdz|lottie|atlas|fnt|vtt|csv|txt|glsl|frag|vert|wgsl|worker';
export const ASSET_RE = new RegExp(`\\.(?:${ASSET_EXT})(?:[?#][^\\s"'\\\`<>)]*)?$`, 'i');
const clean = (s) => s.replace(/\\(.)/g, '$1').trim();
export const isValidBase = (b) => /^\/[\w./-]+\/$/.test(String(b || ''));
const isAssetRef = (s) => !!s && s.length < 400 && !/[\s<>{}]/.test(s) && !/^(data|blob|javascript|mailto|tel):/i.test(s) && ASSET_RE.test(s);

// Extract asset references from JS/CSS/HTML text.
// Handles: absolute/root/./ ../ refs, bare relative refs (terrain/pebbles.ktx2),
// base-constant templates (`${EV}terrain/sets.json` with var EV=`/assets/`),
// identifier+literal concat (EV+"terrain/x.ktx2"), literal+literal concat,
// dynamic import()/Worker/fetch strings (plain string literals), CSS url().
// Unresolvable templates (unknown ${name} inside the filename) are reported, never guessed.
export function extractAssetRefs(text) {
  const s = String(text || '');
  const refs = [], seen = new Set(), missedTemplates = [], templates = [], literals = [], dirs = [], patternSets = [], callDirs = {}, templateFns = {}, excludedPatterns = [];
  const add = (ref, kind) => { ref = clean(ref); if (isAssetRef(ref) && !seen.has(ref)) { seen.add(ref); refs.push({ ref, kind }); } };

  // Base constants: var/let/const NAME = "/assets/" (also minified ,NAME=`/assets/`)
  // Sanitized: only a clean root path is a base. Junk literals harvested from
  // bundles (comment text, audio dirs with spaces/stars) must never multiply
  // variant guesses into garbage URLs.
  const bases = {};
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=\s*(["'`])((?:\/|\.\/|\.\.\/)[^"'`$]*\/)\2/g)) {
    if (isValidBase(m[3])) bases[m[1]] = m[3];
  }
  // Loader path bases: ktx2Loader.setPath(`${client.absolutePath}/assets/images/`),
  // bitmapLoader.setPath(.../assets/images/), bufferLoader.setPath(.../assets/audio/),
  // setTranscoderPath(.../assets/libs/basis/). Bare texture names
  // (textureLoader.load("atlas.png"), DEFAULT_TEXTURE="uv/uvchecker-srgb.png")
  // resolve against these dirs at runtime; without harvesting them the scan
  // guessed /assets/atlas.png, got SPA HTML, and the loader hung (messenger).
  const loaderBases = new Set();
  for (const m of s.matchAll(/\.set(?:Transcoder)?Path\(\s*(?:`[^`]*?(\/[\w./-]+\/)`|(["'])((?:\/|\.\/|\.\.\/)[^"']*\/)\2)/g)) {
    const b = m[1] || m[3];
    if (isValidBase(b)) loaderBases.add(b);
  }

  // String constants + default parameters: var _V=`qwantani_sunset_puresky`;
  // async function WV(e,t=_V){ const n=`${EV}hdri/${t}_${e===`2k`?`2k`:`1k`}`;
  // loadAsync(`${n}.hdr`) } — the asset name lives only as a default value,
  // the path is a stem template with no extension, and the extension is a
  // separate `${n}.hdr` template. None of the three pieces alone is a ref,
  // so the .hdr 404'd while every .ktx2 variant was captured.
  const constStrings = {};
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=\s*([\x60"'])([A-Za-z][\w-]*)\2/g)) constStrings[m[1]] = m[3];
  // Scoped by position: minified bundles reuse param names (t=...) in many
  // functions, so a default only applies to templates near its own function.
  const paramDefaults = [];
  for (const m of s.matchAll(/(?:\bfunction\s*[A-Za-z_$][\w$]*\s*|\basync\s+function\s*[A-Za-z_$][\w$]*\s*)\(([^()]*)\)|\(([^()]*)\)\s*=>/g)) {
    for (const param of (m[1] || m[2] || '').split(',')) {
      const d = param.trim().match(/^([A-Za-z_$][\w$]*)\s*=\s*(?:([A-Za-z_$][\w$]*)|[\x60"']([A-Za-z][\w-]*)[\x60"'])$/);
      if (d) { const v = d[3] || constStrings[d[2]]; if (v) paramDefaults.push({ name: d[1], value: v, pos: m.index }); }
    }
  }
  const scopedDefault = (name, at) => {
    let best = null;
    for (const d of paramDefaults) if (d.name === name && d.pos < at && at - d.pos < 2000 && (!best || d.pos > best.pos)) best = d;
    return best?.value;
  };

  // Template literals with substitutions (nested backticks inside ${...} handled).
  const templateLiterals = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '`') continue;
    let depth = 0, j = i + 1, buf = '', overflow = false;
    // Scan to the real closing backtick even for huge templates (base64 /
    // shader blobs, tens of KB). Stopping at a storage cap left the closing
    // backtick to be read as an opening one, flipping parity so every
    // following template was read as code — that hid
    // new URL(`/assets/basis_transcoder-*.wasm`, import.meta.url) right
    // after a 39 KB base64 template, and the .wasm/.js 404'd live.
    // Only the stored copy is capped; the skip is not.
    for (; j < s.length; j++) {
      const put = (t) => { if (buf.length + t.length <= 600) buf += t; else overflow = true; };
      if (s[j] === '\\') { put(s[j] + (s[j + 1] || '')); j++; continue; }
      if (s[j] === '$' && s[j + 1] === '{') { depth++; put('${'); j++; continue; }
      if (s[j] === '}' && depth > 0) { depth--; put('}'); continue; }
      if (s[j] === '`' && depth === 0) break;
      put(s[j]);
    }
    if (j < s.length && s[j] === '`') { if (!overflow) templateLiterals.push({ buf, pos: i }); i = j; }
  }
  // Vite/Rollup asset URLs: new URL(`/assets/x-HASH.wasm`, ``+import.meta.url)
  // (also quoted / relative forms). Extract directly, independent of template
  // parity, so a transcoder/worker asset can never hide behind a giant
  // string earlier in the bundle.
  for (const m of s.matchAll(/\bnew URL\(\s*(["'`])((?:[^"'`$\\]|\\.){1,400}?)\1\s*,\s*(?:``\s*\+\s*)?import\.meta\.url\s*\)/g)) add(m[2], 'new-url');
  for (const m of s.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(\s*`([^`]*)`/g)) {
    let d = m[2].replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (a, n) => bases[n] ?? a);
    if (/^\/[\w./-]+\/$/.test(d)) (callDirs[m[1]] ||= []).push(d);
  }
  // Local dir variables: async function KV(e){let t=`${EV}duck/`;
  // fetch(`${t}duck.gltf`)} — the dir lives only in a local assignment, so
  // `${t}duck.gltf` / `${n}terrain.json` never resolved and the SPA HTML
  // fallback was parsed as JSON in the browser. Scoped by position (minified
  // names are reused) and applied ONLY to a lone leading hole followed by a
  // literal asset path, so multi-hole templates (terraforma kinds) are never
  // polluted by a nearby unrelated dir assignment.
  const localDirs = [];
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(?:`([^`]*)`|(["'])((?:\/|[\w.-]+\/)[^"']*\/)\3)/g)) {
    let v = m[2] ?? m[4] ?? '';
    v = v.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (a, n) => bases[n] ?? a);
    if (isValidBase(v)) localDirs.push({ name: m[1], value: v, pos: m.index });
  }
  const scopedDir = (name, at) => {
    let best = null;
    for (const d of localDirs) if (d.name === name && d.pos < at && at - d.pos < 3000 && (!best || d.pos > best.pos)) best = d;
    return best?.value;
  };
  // Suffix dir variables: const s=`${n.substring(0,n.lastIndexOf("/"))}/libs/`;
  // import(`${s}draco/draco_wasm_wrapper.js`) — the base is computed by trimming
  // a runtime URL, so only the trailing /libs/ segment is knowable statically.
  // Without it the scan guessed /assets/draco/... (missing libs/), the worker
  // dynamic import 404'd as SPA HTML, and the game loader hung forever while
  // DEA reported done (messenger.abeto.co). The suffix ref libs/draco/... then
  // resolves against the containing worker (/assets/) and harvested bases.
  const suffixDirs = [];
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=(?![=>])\s*`(\$\{[^`]*?\}(\/[\w.-]+\/))`/g)) {
    suffixDirs.push({ name: m[1], value: m[3].slice(1), pos: m.index });
  }
  const scopedSuffixDir = (name, at) => {
    let best = null;
    for (const d of suffixDirs) if (d.name === name && d.pos < at && at - d.pos < 3000 && (!best || d.pos > best.pos)) best = d;
    return best?.value;
  };
  // Array-map kind templates: JV=e=>[`albedo`,`normal`].map(t=>
  // `${e}${t}${res===`2k`?``:`_1k`}.ktx2`); JV(`${EV}terrain/terraforma/`)
  // — kinds live in the array, the dir only at the call site, so neither
  // albedo_1k.ktx2 nor normal_1k.ktx2 was ever enumerated and both 404'd.
  for (const m of s.matchAll(/\[\s*((?:`[\w-]+`|"[\w-]+"|'[\w-]+')(?:\s*,\s*(?:`[\w-]+`|"[\w-]+"|'[\w-]+'))+)\s*\]\s*\.map\(\s*([A-Za-z_$][\w$]*)\s*=>\s*`/g)) {
    const kinds = [...m[1].matchAll(/[`"']([\w-]+)[`"']/g)].map((x) => x[1]);
    const tplStart = m.index + m[0].length;
    let depth = 0, tpl = '';
    for (let j = tplStart; j < s.length && j < tplStart + 400; j++) {
      if (s[j] === '\\') { tpl += s[j] + (s[j + 1] || ''); j++; continue; }
      if (s[j] === '$' && s[j + 1] === '{') { depth++; tpl += '${'; j++; continue; }
      if (s[j] === '}' && depth > 0) { depth--; tpl += '}'; continue; }
      if (s[j] === '`' && depth === 0) break;
      tpl += s[j];
    }
    const holes = [...tpl.matchAll(/\$\{([^}]*)\}/g)].map((x) => x[1]);
    if (!ASSET_RE.test(tpl.replace(/\$\{[^}]*\}/g, 'x'))) continue;
    const before = s.slice(Math.max(0, m.index - 80), m.index);
    const fn = before.match(/([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(?[\w$,\s]*\)?\s*=>\s*$/);
    const callDirList = fn ? (callDirs[fn[1]] || []) : [];
    for (const kind of kinds) {
      let variants = [tpl.replace(new RegExp('\\$\\{\\s*' + m[2] + '\\s*\\}'), kind)];
      // Ternary holes enumerate every literal alternative (`` and `_1k`).
      for (const hole of holes) {
        if (!hole.includes('?')) continue;
        const alts = [...hole.slice(hole.indexOf('?') + 1).matchAll(/`([^`]*)`|"([^"]*)"|'([^']*)'/g)].map((x) => x[1] ?? x[2] ?? x[3]);
        variants = variants.flatMap((v) => alts.map((a) => v.replace('${' + hole + '}', a)));
      }
      for (const v of variants) {
        const dirHole = v.match(/^\$\{\s*([A-Za-z_$][\w$]*)\s*\}(.*)$/);
        if (dirHole) { for (const d of callDirList) add(d + dirHole[2], 'array-map-template'); }
        else add(v.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (a, n) => bases[n] ?? a), 'array-map-template');
      }
    }
  }
  // Helper-arg filenames: let n=`${EV}terrain/terraforma/`;
  // s=async e=>{let t=await qV(`${n}${e}`);...}; s(`height.bin`);
  // c(`layers0.bin`) — the dir lives in the helper, the filename only at
  // the call, so height/layers bins 404'd while sediment.bin (direct
  // `${n}sediment.bin`) was captured. Nearest preceding definition wins,
  // so minified name reuse cannot borrow an unrelated helper's dir.
  const helpers = [];
  for (const m of s.matchAll(/(?:\b(?:var|let|const)\s+|[,;]\s*)([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(?([A-Za-z_$][\w$]*)\)?\s*=>/g)) {
    const body = s.slice(m.index, m.index + 800);
    const t = body.match(new RegExp('`\\$\\{\\s*([A-Za-z_$][\\w$]*)\\s*\\}\\$\\{\\s*' + m[2] + '\\s*\\}([\\w./-]*)`'));
    if (!t) continue;
    const dir = bases[t[1]] ?? scopedDir(t[1], m.index);
    if (dir) helpers.push({ name: m[1], dir, suffix: t[2] || '', pos: m.index });
  }
  if (helpers.length) {
    for (const m of s.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(\s*([`"'])([\w./-]+)\2\s*\)/g)) {
      if (!ASSET_RE.test(m[3]) || m[3].startsWith('/')) continue;
      let best = null;
      for (const h of helpers) if (h.name === m[1] && h.pos < m.index && m.index - h.pos < 4000 && (!best || h.pos > best.pos)) best = h;
      if (best) add(best.dir + m[3] + best.suffix, 'helper-arg-template');
    }
  }
  const stemTemplates = [], extTemplates = [];
  for (const { buf: t, pos: tplPos } of templateLiterals) {
    if (!t.includes('${')) { add(t, 'string'); if (/^[A-Za-z0-9_./-]+$/.test(t)) literals.push(t); continue; }
    let resolved = t, unknown = false;
    resolved = resolved.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (all, name) => {
      if (bases[name] != null) return bases[name];
      unknown = true; return all;
    });
    if (!unknown) { add(resolved, 'template'); if (/^\/[\w./-]+\/$/.test(resolved)) dirs.push(resolved); continue; }
    const lone = resolved.match(/^\$\{\s*([A-Za-z_$][\w$]*)\s*\}([\w./-]+)$/);
    if (lone && ASSET_RE.test(lone[2])) {
      const dir = scopedDir(lone[1], tplPos);
      if (dir) { add(dir + lone[2], 'local-dir-template'); continue; }
      const suffix = scopedSuffixDir(lone[1], tplPos);
      if (suffix) { add(suffix + lone[2], 'suffix-dir-template'); continue; }
    }
    // Resolve default-parameter holes (t=_V -> the literal asset name),
    // scoped to the nearest preceding function definition.
    const tplAt = s.indexOf('`' + t.slice(0, 40));
    resolved = resolved.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (all, name) => scopedDefault(name, tplAt) ?? all);
    if (/^\$\{[A-Za-z_$][\w$]*\}\.[a-z0-9]+$/i.test(resolved)) extTemplates.push(resolved.slice(resolved.indexOf('}') + 1));
    else if (resolved.includes('/') && resolved.includes('${') && !ASSET_RE.test(resolved.replace(/\$\{[^}]*\}/g, 'x'))) stemTemplates.push(resolved);
    templates.push(resolved);
    const fnAt = s.indexOf('`' + t.slice(0, 40));
    if (fnAt > 0) {
      const before = s.slice(Math.max(0, fnAt - 300), fnAt);
      const assigns = [...before.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(?[\w$,\s]*\)?\s*=>/g)];
      if (assigns.length) templateFns[resolved] = assigns[assigns.length - 1][1];
    }
    if (/\$\{[^}]*\}/.test(resolved)) {
      // Concrete suffix after the last substitution can still be tried as a bare ref.
      const suffix = resolved.slice(resolved.lastIndexOf('}') + 1);
      if (isAssetRef(suffix) && /[\w-]+\.[a-z0-9]+(?:[?#].*)?$/i.test(suffix)) add(suffix.replace(/^\//, ''), 'template-suffix');
      else if (ASSET_RE.test(resolved.replace(/\$\{[^}]*\}/g, 'x'))) missedTemplates.push(t.slice(0, 200));
    }
  }
  // Stem + extension synthesis: `${EV}hdri/${name}_${res}` + `${n}.hdr`
  // -> /assets/hdri/<name>_${res}.hdr for the variant expander. Only stems
  // whose remaining holes are ternaries with literal alternatives qualify,
  // so unrelated stems/extensions never cross-multiply into guesses.
  for (const stem of stemTemplates) {
    const holes = [...stem.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
    if (!holes.length || !holes.every((h) => h.includes('?'))) continue;
    for (const ext of new Set(extTemplates)) templates.push(stem + ext);
  }
  // Identifier + literal concat: EV + "terrain/x.ktx2"
  for (const m of s.matchAll(/\b([A-Za-z_$][\w$]*)\s*\+\s*(["'])([^"']{1,300})\2/g)) {
    if (bases[m[1]] != null) add(bases[m[1]] + m[3], 'concat');
    else add(m[3], 'concat-bare');
  }
  // Literal + literal concat: "terrain/" + "pebbles.ktx2"
  for (const m of s.matchAll(/(["'])([^"']{1,200})\1\s*\+\s*(["'])([^"']{1,200})\3/g)) add(m[2] + m[4], 'concat');
  // Plain string literals (covers import(), new Worker(), fetch(), src=, href=).
  for (const m of s.matchAll(/(["'])((?:[^"'\\\s]|\\.){1,400}?)\1/g)) { add(m[2], 'string'); if (/^[A-Za-z0-9_./-]+$/.test(m[2])) literals.push(m[2]); }
  // CSS url(...) unquoted or quoted.
  for (const m of s.matchAll(/url\(\s*["']?([^)"'\s]{1,400})["']?\s*\)/gi)) add(m[1], 'css-url');
  // Pattern vocabularies: small string sets (new Set([...]) / Object.values({...}))
  // e.g. foam patterns. Shader identifiers elsewhere must not become asset guesses.
  for (const m of s.matchAll(/(?:new Set\(\[|Object\.values\(\{)([\s\S]{0,2000}?)(?:\]\)|\}\))/g)) {
    const vals = [...m[1].matchAll(/:\s*[`"']([a-z][a-z0-9_]+)[`"']|[`"']([a-z][a-z0-9_]+)[`"']/g)].map((x) => x[1] || x[2]);
    if (vals.length >= 2 && vals.length <= 16) patternSets.push(...vals);
  }
  return { refs, bases: [...new Set([...Object.values(bases), ...loaderBases])], missedTemplates: [...new Set(missedTemplates)], templates: [...new Set(templates)], literals: [...new Set(literals)], dirs: [...new Set(dirs)], patternSets: [...new Set(patternSets)], callDirs, templateFns,
    excludedPatterns: [...new Set([...s.matchAll(/!==\s*[`"']([a-z][a-z0-9_]+)[`"']/g)].map((m) => m[1]))] };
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
    case 'hdr': return ascii('#?RADIANCE') || ascii('#?RGBE');
    case 'exr': return magic(0x76, 0x2f, 0x31, 0x01);
    case 'woff': return ascii('wOFF');
    case 'woff2': return ascii('wOF2');
    case 'json': case 'gltf': { const t = buf.toString('utf8').trimStart(); return t.startsWith('{') || t.startsWith('['); }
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

// Normalize a crawl candidate: same-origin only, query stripped (dedupe), no
// asset files. A hash ROUTE (#/settings) is a distinct client-side page and
// is kept; a plain fragment (#section) is the same page and is stripped.
export function normalizePageUrl(href, origin) {
  let x; try { x = new URL(href, origin); } catch (e) { return null; }
  if (x.origin !== origin || !/^https?:$/.test(x.protocol)) return null;
  if (/\.(pdf|zip|png|jpe?g|webp|gif|svg|mp4|webm|mp3|woff2?|ktx2?|glb|wasm|css|m?js|json)$/i.test(x.pathname)) return null;
  if (!/^#\//.test(x.hash)) x.hash = '';
  x.search = '';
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

// ---- Data-driven asset variants -------------------------------------------------
// Bundles build asset URLs from data: `terrain/${set}_${res}_${luma|albedo}.ktx2`
// with set/res coming from a captured JSON manifest (terrain/sets.json), foam
// patterns from a string set, normal-map formats (bc5/eac) from a feature check.
// extractAssetRefs reports those templates; expandAssetVariants enumerates the
// concrete URLs so every variant is captured, not just the default the visit loaded.
const unwrapJson = (j) => (j && typeof j === 'object' && 'value' in j && 'url' in j ? j.value : j);
export function harvestManifestSets(jsonValues) {
  const sets = [];
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    if (typeof o.name === 'string' && Array.isArray(o.res)) sets.push({ name: o.name, res: o.res.filter((r) => /^\d+k$/.test(r)), luma: !!o.luma });
    Object.values(o).forEach(walk);
  };
  (jsonValues || []).map(unwrapJson).forEach(walk);
  return sets;
}

// Names listed in a captured JSON manifest, with the manifest's own directory:
// luts.json under /assets/lut/ lists BlueHour... and the bundle fetches
// `/assets/lut/${name}.bin`. Directory scoping stops terrain set names from
// being guessed into the lut folder (wrong-base garbage, issue #8 class).
export function harvestManifestNames(jsonValues) {
  const out = [];
  for (const j of jsonValues || []) {
    const value = unwrapJson(j);
    let dir = '';
    try { dir = new URL(j.url).pathname.replace(/[^/]*$/, ''); } catch (e) {}
    const walk = (o) => {
      if (Array.isArray(o)) return o.forEach(walk);
      if (!o || typeof o !== 'object') return;
      if (typeof o.name === 'string' && /^[\w-]+$/.test(o.name)) out.push({ name: o.name, dir });
      Object.values(o).forEach(walk);
    };
    walk(value);
  }
  return out;
}

const ternaryAlts = (expr) => { const e = String(expr); const q = e.indexOf('?'); const part = q >= 0 ? e.slice(q + 1) : e; return [...part.matchAll(/`([^`]*)`|"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? m[3]); };

export function expandAssetVariants({ templates = [], literals = [], sets = [], dirs = [], patternSets = [], callDirs = {}, templateFns = {}, excludedPatterns = [], manifestNames = [] } = {}) {
  const out = new Set();
  const names = sets.map((s) => s.name);
  const formats = ['bc5', 'eac', 'astc', 'etc2'].filter((f) => literals.includes(f));
  // Pattern names: snake_case string literals that are not set names/resolutions (foam patterns etc.)
  const patterns = [...new Set(patternSets.filter((l) => /^[a-z][a-z0-9_]+$/.test(l) && !names.includes(l)))];
  const add = (u) => { if (out.size < 600 && !u.includes('${') && !u.includes('}') && ASSET_RE.test(u)) out.add(u); };
  for (const t of templates) {
    if (!ASSET_RE.test(t.replace(/\$\{[^}]*\}/g, 'x'))) continue;
    const holes = [...t.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
    const alts = holes.flatMap(ternaryAlts).filter((a) => a !== '');
    // terrain/${set}_${res}_${luma|albedo}.ktx2  (bare or based)
    if (/\$\{[^}]*\}_\$\{[^}]*\}_\$\{[^}]*\}\.[a-z0-9]+$/i.test(t) && names.length) {
      const pre = t.slice(0, t.indexOf('${'));
      const ext = t.match(/(\.[a-z0-9]+)$/i)[1];
      for (const s of sets) for (const r of s.res) for (const a of (alts.length ? alts : ['albedo'])) {
        if (a === 'luma' && !s.luma) continue; // manifest says this set has no luma variant
        add(`${pre}${s.name}_${r}_${a}${ext}`);
      }
      continue;
    }
    // ${base}${compound}_normal_${fmt}.ktx2 where compound = terrain/${set}_${res}
    if (/_normal_\$\{[^}]*\}\.[a-z0-9]+$/i.test(t) && names.length && formats.length) {
      const pre = t.slice(0, t.indexOf('${'));
      const ext = t.match(/(\.[a-z0-9]+)$/i)[1];
      const dir = templates.some((x) => /^terrain\/\$\{/.test(x)) ? 'terrain/' : '';
      for (const s of sets) for (const r of s.res) for (const f of formats) add(`${pre}${dir}${s.name}_${r}_normal_${f}${ext}`);
      continue;
    }
    // /assets/hdri/qwantani_sunset_puresky_${res===`2k`?`2k`:`1k`}.hdr :
    // one ternary hole after a literal name_ — enumerate its alternatives.
    const tern = t.match(/^(.+_)\$\{[^}]*\}(\.[a-z0-9]+)$/i);
    if (tern && holes.length === 1 && alts.length && alts.every((a) => /^[\w-]+$/.test(a))) {
      for (const a of alts) add(`${tern[1]}${a}${tern[2]}`);
      continue;
    }
    // /assets/lut/${name}.bin : one hole as the whole filename, names from a
    // JSON manifest captured in that same directory (luts.json -> BlueHour.bin).
    const dirName = t.match(/^(\/[\w./-]+\/)\$\{[^}]*\}(\.[a-z0-9]+)$/i);
    if (dirName && holes.length === 1 && manifestNames.length) {
      const hit = manifestNames.filter((n) => n.dir === dirName[1]);
      if (hit.length) { for (const n of hit) add(`${dirName[1]}${n.name}${dirName[2]}`); continue; }
    }
    // foam/foam_${pattern}.ktx2 : one hole after a literal prefix_
    const single = t.match(/^(.*_)\$\{[^}]*\}(\.[a-z0-9]+)$/i);
    if (single && holes.length === 1 && patterns.length) {
      for (const p of patterns) if (!excludedPatterns.includes(p)) add(`${single[1]}${p}${single[2]}`);
      // excluded pattern is the bare default file: foam_${e} -> foam.ktx2
      if (patterns.some((p) => excludedPatterns.includes(p))) add(single[1].replace(/_$/, '') + single[2]);
      continue;
    }
    // ${dir}${kind}${_1k|}.ktx2 with kind from a literal array (albedo/normal) and dir from a captured ref
    if (/^\$\{[^}]*\}\$\{[^}]*\}\$\{[^}]*\}\.[a-z0-9]+$/i.test(t) && dirs.length) {
      const kinds = ['albedo', 'normal'].filter((k) => literals.includes(k));
      const ext = t.match(/(\.[a-z0-9]+)$/i)[1];
      const fnDirs = callDirs[templateFns[t]] || [];
      for (const d of fnDirs) for (const k of kinds) for (const a of ['', ...alts]) add(`${d}${k}${a}${ext}`);
    }
  }
  return [...out];
}

// ---- Runtime-request diff, loader stall, WebGL2 guard -----------------------
// Prevention for the messenger class: the visit itself is the ground truth.
// Every same-origin request the runtime made (page + workers, incl. late
// loader requests) must end up captured; anything required but missing, or
// requested and failed, makes the decode partial with exact URLs — never a
// silent "done" while the decoded copy hangs on its loader.
export function runtimeRequestDiff(requests, capturedUrls, origin) {
  const have = new Set([...(capturedUrls || [])].map((u) => String(u).split('?')[0]));
  const missing = [], failed = [];
  const seenM = new Set(), seenF = new Set();
  for (const r of requests || []) {
    if (r.raw) continue; // DEA's own raw-HTML re-fetch, not a runtime asset
    if (/^(blob|data):/i.test(r.url || '')) continue; // embedded bytes, already in the page
    let x; try { x = new URL(r.url); } catch (e) { continue; }
    if (x.origin !== origin) continue;
    const k = x.origin + x.pathname;
    if (r.error || (r.status && r.status >= 400)) {
      if (!seenF.has(k)) { seenF.add(k); failed.push({ url: k, status: r.status || 0, error: r.error || '', type: r.type || '' }); }
    } else if (r.status >= 200 && r.status < 300 && r.method !== 'POST' && !have.has(k) && !seenM.has(k)) {
      // Documents are pages, not shipped files; everything else the runtime
      // needed must be in the snapshot or fetched by the assets stage.
      if (r.type === 'document') continue;
      seenM.add(k); missing.push({ url: k, status: r.status, type: r.type || '' });
    }
  }
  return { missing, failed };
}

// Loader stall: snapshots over time {t, requests, frames, draws, canvases,
// consoleErrors}. Stalled when requests stop growing, no canvas/draws ever
// appear, and the page is still only a loader — or dynamic-import/fetch
// errors prove a required module never arrived. Static pages (no WebGL
// context expected, text present) never stall.
export function detectLoaderStall({ snapshots = [], consoleErrors = [], failedRequests = [], webglExpected = false, bodyTextLength = 0 } = {}) {
  const reasons = [];
  const importErr = (consoleErrors || []).filter((e) => /failed to fetch dynamically imported module|error loading|failed to fetch/i.test(e));
  if (importErr.length) reasons.push(`dynamic import/fetch failed: ${importErr[0].slice(0, 200)}`);
  if (snapshots.length >= 2) {
    const first = snapshots[0], last = snapshots[snapshots.length - 1];
    const reqGrew = last.requests > first.requests;
    const drew = snapshots.some((s) => (s.draws || 0) > 0);
    const canvas = snapshots.some((s) => (s.canvases || 0) > 0);
    if (webglExpected && !drew && !canvas && bodyTextLength < 200) reasons.push('WebGL expected but no canvas/draws after settle (loader never started)');
    if (!reqGrew && (failedRequests || []).length && webglExpected && !drew) reasons.push('requests stopped after failures with no draws (infinite loader)');
  }
  return { stalled: reasons.length > 0, reasons };
}

// SwiftShader WebGL2 guard: collect/verify must run WebGL2 on SwiftShader so
// GPU-less runners render like the OG instead of stalling at the loader.
export function classifyWebGL2(probe) {
  if (!probe || !probe.available) return { ok: false, swiftshader: false, note: 'WebGL2 unavailable in headless collect (SwiftShader flags missing?)' };
  const swift = /swiftshader/i.test(probe.renderer || '');
  return { ok: true, swiftshader: swift, note: swift ? `WebGL2 SwiftShader: ${probe.renderer}` : `WebGL2 non-SwiftShader renderer: ${probe.renderer || 'unknown'}` };
}

// ---- Start-screen interaction (second-stage loader) -------------------------
// Games/experiences gate their real asset load behind a start screen: first
// loader -> title -> Begin/Start/Play (often canvas-drawn, no DOM button) ->
// second loader fetching geometries/workers. A collect that never presses
// Begin captures only stage one and the decoded copy hangs on stage two
// (messenger .drc geometries). Collect + verify must press through the start
// screen and record the second-stage request set.
const START_TEXT = /\b(begin|start|play|enter|launch|explore|continue|tap to (start|begin|play)|click to (start|begin|play))\b/i;
export function isStartControl(d) {
  if (!d || d.disabled || d.visible === false || d.inForm) return false;
  if (d.type && /^(submit|reset|file|image)$/i.test(d.type)) return false;
  const label = `${d.text || ''} ${d.cls || ''} ${d.id || ''} ${d.ariaLabel || ''}`.trim();
  if (!label || CLICK_DENY.test(label)) return false;
  // Scroll hint on a website ("SCROLL TO EXPLORE", lusion.co #34) is not a
  // start screen: pressing it scrolls/loads one image per press and fakes
  // a start-probe failure. A real Begin/Start/Play beside scroll still wins.
  if (/\bscroll\b/i.test(d.text || '') && !/\b(begin|start|play)\b/i.test(d.text || '')) return false;
  if (d.href && !/^#/.test(d.href) && !/^javascript:void/i.test(d.href)) return false;
  // Class/id-only hints must be explicit start-ish names, not e.g. "restart".
  if (!d.text && !/(^|[-_\s])(begin|start|play|enter|launch)([-_\s]|$)/i.test(label)) return false;
  return START_TEXT.test(label);
}
// Gate for canvas probing when there is NO DOM start control. A canvas alone
// is not a start screen: normal websites ship WebGL hero canvases, and probing
// those clicks the hero repeatedly for the whole budget. Canvas probing needs
// real start-screen evidence — the canvas owns the viewport, the page carries
// almost no DOM text/links/controls, and the page does not scroll like a
// website. A loader/spinner over a mostly-canvas page also qualifies. A real
// DOM Begin/Start control (already deny-list/form/external guarded by
// isStartControl) always probes.
export function shouldProbeStartScreen({ hasDomStart = false, domStartText = '', canvases = 0, contexts = 0, draws = 0, offscreen = 0,
  canvasCoverage = 0, spinner = false, textLength = 0, visibleLinks = 0, visibleControls = 0, scrollRatio = 1 } = {}) {
  const websiteLike = textLength > 400 || visibleLinks > 4 || visibleControls > 4 || scrollRatio > 1.2;
  if (hasDomStart) {
    // Compound/weak labels on a website (PLAY REEL, EXPLORE on lusion)
    // are media/nav controls, not a title screen: pressing them loops.
    // Exact strong start words still probe anywhere.
    const exactStrong = /^(begin|start|play|tap to (start|begin|play)|click to (start|begin|play))$/i.test(String(domStartText).trim());
    if (websiteLike && domStartText && !exactStrong) return { probe: false, reason: 'website-media-control' };
    return { probe: true, reason: 'dom-start-control' };
  }
  const gameLike = contexts > 0 || canvases > 0 || offscreen > 0 || draws > 0;
  if (!gameLike) return { probe: false, reason: 'plain-page-no-canvas' };
  if (websiteLike) return { probe: false, reason: 'website-with-canvas' };
  if (canvasCoverage >= 0.85) return { probe: true, reason: 'fullscreen-canvas-start-screen' };
  // Letterboxed game canvas (16:9 in a taller viewport, Messenger class):
  // not website-like already, so a majority-coverage canvas is a start
  // screen even without a DOM spinner. E2E 2026-12-31: gate skipped Begin.
  if (canvasCoverage >= 0.35) return { probe: true, reason: spinner ? 'canvas-loader-start-screen' : 'letterboxed-canvas-start-screen' };
  // WebGL contexts but no DOM canvas (shadow DOM / iframe / detached canvas,
  // Messenger e2e 2026-12-31): not website-like, so probe viewport points.
  if (contexts > 0 && canvases === 0) return { probe: true, reason: 'webgl-context-no-dom-canvas' };
  return { probe: false, reason: 'canvas-not-start-screen' };
}
// Canvas start buttons are usually centred, lower-third (Begin under a title).
// Probe points in order; repeated probing covers slow intro animations.
export function startClickPoints(width, height, rect = null) {
  // Probe inside the canvas rect when known (letterboxed/embedded games);
  // viewport fractions would click outside the game.
  const pt = rect && rect.w > 0 && rect.h > 0
    ? (fx, fy, label) => ({ x: Math.round(rect.x + rect.w * fx), y: Math.round(rect.y + rect.h * fy), label })
    : (fx, fy, label) => ({ x: Math.round(width * fx), y: Math.round(height * fy), label });
  return [
    pt(0.5, 0.87, 'lower-center'), pt(0.5, 0.78, 'center-low'),
    pt(0.5, 0.65, 'center'), pt(0.5, 0.5, 'middle'),
    pt(0.25, 0.65, 'left-center'), pt(0.75, 0.65, 'right-center'),
    pt(0.25, 0.8, 'left-low'), pt(0.75, 0.8, 'right-low'),
  ];
}
// Full probe plan for a canvas start screen with no DOM control: centre
// clicks first (Messenger class), then keyboard start (Enter/Space games),
// then off-centre clicks. Repeated cycles cover slow intro animations.
export function startProbePlan(width, height, rect = null) {
  const pts = startClickPoints(width, height, rect);
  const click = (p) => ({ kind: 'click', ...p });
  return [click(pts[0]), click(pts[1]), { kind: 'key', key: 'Enter', label: 'key:Enter' },
    click(pts[2]), click(pts[3]), { kind: 'key', key: 'Space', label: 'key:Space' },
    ...pts.slice(4).map(click)];
}
// Verdict for a start-screen probe: second stage reached only when pressing
// start produced new runtime requests. If the OG reached a second stage, the
// decoded copy must too, with no failed requests or page exceptions after it.
// Attempted start probes that never reached the second stage. A skipped
// probe (attempted=false: plain website / no start screen) is clean; an
// attempted-but-not-reached probe (incl. probe error) must be loud partial,
// never silent done — gameplay assets behind Begin may be uncaptured.
// Auto-start verdict (Townscaper class): some games are already in gameplay
// on load — no Begin, no spinner, pressing produces no new requests because
// everything already loaded. That must not read as "second stage never
// reached", but it also must never loosen Messenger-class title screens
// (Begin missed, stage-2 assets uncaptured) into silent done. So EVERY
// signal must hold: fullscreen DOM canvas, sustained drawing across an
// observation window, no DOM start control ever, no visible loader/spinner,
// requests quiet through a full probe cycle, and asset closure proven by
// the assets stage (runtime diff empty, no unresolved bundle templates).
// Draws alone never decide: Messenger's title draws thousands too.
// Build auto-start evidence from before/after signal snapshots. A failed
// post-cycle snapshot (evaluate threw: renderer busy/crashed, context
// destroyed) is unavailable evidence, not zero canvas: fall back to the
// last good observation snapshot. No snapshot at all => zeros, verdict
// blocks. A real after-snapshot always wins.
export function autoStartEvidence({ before = {}, after = null, lastGood = null } = {}) {
  // Counter reset (frames/draws went backwards) = page lost/reloaded
  // mid-probe (#29: blank page, canvases 0, counters 0): unavailable too.
  const reset = !!after && ((after.frames || 0) < (before.frames || 0)
    || (after.draws || 0) < (before.draws || 0));
  const snap = (after && !reset) ? after : (lastGood || {});
  return { spinner: !!snap.spinner, canvases: snap.canvases || 0,
    canvasCoverage: snap.canvasCoverage || 0,
    drawsDelta: (snap.draws || 0) - (before.draws || 0),
    framesDelta: (snap.frames || 0) - (before.frames || 0),
    loaderHidden: !!snap.loaderHidden, snapshotUnavailable: !after || reset };
}
export function autoStartVerdict({ attempted = false, newRequests = 0, hasDomStart = false,
  spinner = false, canvases = 0, canvasCoverage = 0, drawsDelta = 0, framesDelta = 0,
  requestsQuiet = false, assetsCaptured = undefined, runtimeMissing = 0, runtimeFailed = 0,
  unresolvedTemplates = 0, badAfter = 0, exceptionsAfter = 0, error = '' } = {}) {
  const reasons = [];
  if (!attempted) reasons.push('not attempted');
  if (error) reasons.push(`probe error: ${error}`);
  if (hasDomStart) reasons.push('DOM start control present (a start screen exists)');
  if (spinner) reasons.push('loader/spinner still visible');
  if (!(canvases >= 1 && canvasCoverage >= 0.85)) reasons.push(`no fullscreen DOM canvas (canvases=${canvases}, coverage=${(+canvasCoverage).toFixed(2)})`);
  if (!(framesDelta >= 10 && drawsDelta >= 30)) reasons.push(`no sustained rendering (frames +${framesDelta}, draws +${drawsDelta})`);
  if (!requestsQuiet || newRequests > 0) reasons.push(`requests not quiet (${newRequests} new during probe)`);
  if (assetsCaptured !== true) reasons.push('asset closure not proven');
  if (runtimeMissing > 0 || runtimeFailed > 0) reasons.push(`runtime assets missing/failed (${runtimeMissing}/${runtimeFailed})`);
  if (unresolvedTemplates > 0) reasons.push(`${unresolvedTemplates} unresolved bundle asset template(s)`);
  if (badAfter > 0) reasons.push(`${badAfter} failed request(s)`);
  if (exceptionsAfter > 0) reasons.push(`${exceptionsAfter} exception(s)`);
  return { autoStart: reasons.length === 0, reasons };
}
// OG start presses on a website-like page (lusion EXPLORE, #38) capture
// lazy assets during collect, but they are not a game start screen: verify
// rightly skips probing the website, so the verdict must not demand a
// second stage from them. Game-like presses (Messenger Begin) stay.
export function gameStartInteractions(interactions = []) {
  return (interactions || []).filter((x) => {
    if (!x || !x.attempted) return false;
    const s = x.signals || {};
    const websiteLike = (s.textLength || 0) > 400 || (s.visibleLinks || 0) > 4
      || (s.visibleControls || 0) > 4 || (s.scrollRatio || 1) > 1.2;
    return !websiteLike;
  });
}
// Verify route navigation aborts in-flight lazy requests (ERR_ABORTED)
// even when the file is in dist (#38 logos/reel/hoisted.js). Recheck each
// aborted URL against the local copy: served means not a failure, a real
// 404 or unserved abort stays loud.
export async function filterAbortedServed(bad = [], fetchFn = fetch) {
  const kept = [];
  for (const b of bad || []) {
    if (b && b.error === 'net::ERR_ABORTED') {
      let served = false;
      try {
        const r = await fetchFn(b.url);
        served = !!(r && r.ok);
        try { await r?.body?.cancel?.(); } catch (e) {}
      } catch (e) {}
      if (served) continue;
    }
    kept.push(b);
  }
  return kept;
}
export function startProbeFailures(interactions = []) {
  // Confirmed auto-start is clean. An unconfirmed auto-start candidate
  // defers: collect cannot know asset closure yet, so assets/verify decide
  // and stay loud partial if closure fails. Plain misses fail here.
  return gameStartInteractions(interactions).filter((x) => !x.reached && !x.autoStart?.candidate).map((x) => ({
    url: x.url || '', newRequests: x.newRequests || 0, error: x.error || '',
    reason: `start probe failed${x.url ? ` on ${x.url}` : ''}: ${(x.clicked || []).length} press(es), ${x.newRequests || 0} new request(s), second stage never reached${x.error ? ` (probe error: ${x.error})` : ''} — gameplay assets may be missing`,
  }));
}
export function secondStageVerdict({ ogNewRequests = 0, newRequests = 0, badAfter = 0, exceptionsAfter = 0,
  ogAttempted = false, ogReached = undefined, attempted = false, reached: reachedFlag = undefined, probeError = '',
  ogAutoStart = false, autoStart = false, assetsCaptured = undefined, ogNotReached = 0 } = {}) {
  const reached = reachedFlag !== undefined ? !!reachedFlag : newRequests > 0;
  const ogDidReach = ogReached !== undefined ? !!ogReached : ogNewRequests > 0;
  // Auto-start path: both sides already in gameplay with asset closure.
  // One side only, missing closure, unreached OG paths, or failures after
  // the probe all stay loud partial — never a loosening.
  if (ogAutoStart || autoStart) {
    const reasons = [];
    if (!ogAutoStart) reasons.push('start probe failed on original: auto-start not proven during collect, so gameplay assets behind a start screen may be uncaptured');
    if (!autoStart) reasons.push('start probe failed on decoded copy: auto-start not proven (gameplay never begins)');
    if (assetsCaptured !== true) reasons.push('auto-start asset closure not proven');
    if (ogNotReached > 0) reasons.push(`decoded copy never requested ${ogNotReached} OG runtime path(s)`);
    if (badAfter > 0) reasons.push(`auto-start copy failed ${badAfter} request(s)`);
    if (exceptionsAfter > 0) reasons.push(`auto-start copy threw ${exceptionsAfter} exception(s)`);
    if (probeError) reasons.push(`probe error: ${probeError}`);
    return { reached: reasons.length === 0, autoStart: reasons.length === 0, ok: reasons.length === 0, reasons };
  }
  // Single-file parity (#41 Island): start press loaded nothing new on
  // either side, every OG runtime path was requested by the copy, and
  // nothing failed — there is no second stage to reach.
  if (ogAttempted && attempted && ogNewRequests === 0 && newRequests === 0 && assetsCaptured === true
      && ogNotReached === 0 && badAfter === 0 && exceptionsAfter === 0 && !probeError) {
    return { reached: true, ok: true, reasons: [] };
  }
  const reasons = [];
  if (ogAttempted && !ogDidReach) reasons.push(`start probe failed on original: second stage never reached during collect, so gameplay assets behind the start screen may be uncaptured`);
  if (attempted && !reached) reasons.push(`start probe failed on decoded copy: ${newRequests} new request(s) after start press, second stage never reached (gameplay never begins)${probeError ? ` (probe error: ${probeError})` : ''}`);
  else if (ogNewRequests > 0 && !reached) reasons.push(`second stage not reached: OG start press loaded ${ogNewRequests} more request(s), decoded loaded none (gameplay never begins)`);
  if (reached && badAfter > 0) reasons.push(`second stage failed ${badAfter} request(s) after start press`);
  if (reached && exceptionsAfter > 0) reasons.push(`second stage threw ${exceptionsAfter} exception(s) after start press`);
  return { reached, ok: reasons.length === 0, reasons };
}
