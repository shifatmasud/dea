// Stage 3: split. Turn shipped JS into readable modules, extract shaders (GLSL + WGSL),
// and write inventories. Framework- and bundler-agnostic, with a safe fallback:
//   webpack / turbopack chunk  -> one file per module id
//   ESM / IIFE / hoisted bundle -> group top-level nodes by class / big function boundaries
//   unparsable (obfuscated, odd syntax) -> raw + prettified copy only
// Always keeps raw and prettified code. Uses original sources from source maps when present.
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import * as prettier from 'prettier';
import { log, write, writeJSON, readJSON } from '../lib/util.mjs';
import { libOf } from '../lib/signatures.mjs';
import { makeReadableEnhanced } from '../lib/webcrack-readable.mjs';
import { shaderMeta } from '../lib/agent-readable.mjs';

const GLSL = /(void\s+main\s*\(|gl_FragColor|gl_Position|gl_FragCoord|#include\s*<|precision\s+(highp|mediump|lowp)|\buniform\s+\w+\s+\w+|\bvarying\s+\w+|\bin\s+vec[234]\s|#version\s+300)/;
const WGSL = /(@vertex|@fragment|@compute|@group\s*\(\d+\)|@binding\s*\(|@builtin\s*\(|@location\s*\(\d+\)|fn\s+\w+\s*\([^)]*\)\s*->|var<(uniform|storage|private|workgroup)|textureSample\(|vec4<f32>|vec[234]f\b)/;
const WGSL_STRONG = /(@vertex|@fragment|@compute|@group\s*\(|@builtin\s*\(|var<(uniform|storage))/;

export function parse(src) {
  for (const sourceType of ['module', 'script']) {
    try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true }); } catch (e) { var err = e; }
  }
  throw err;
}

export async function pretty(code, parser = 'babel') {
  try { return await prettier.format(code, { parser, printWidth: 110 }); } catch (e) { return null; }
}

export const CAP = 256 * 1024;
// Write text; if over CAP, split at line boundaries into name.partN.ext. Returns written relative paths.
export function writeCapped(file, text) {
  if (Buffer.byteLength(text) <= CAP) { write(file, text); return [file]; }
  const ext = path.extname(file), stem = file.slice(0, -ext.length);
  const lines = text.split('\n'); const outFiles = []; let buf = [], size = 0, n = 1;
  const flush = () => { const f = `${stem}.part${n++}${ext}`; write(f, buf.join('\n')); outFiles.push(f); buf = []; size = 0; };
  for (const l of lines) { if (size + l.length > CAP && buf.length) flush(); buf.push(l); size += l.length + 1; }
  if (buf.length) flush();
  return outFiles;
}

const safe = (s) => String(s).replace(/[^\w.$-]/g, '_').replace(/\$/g, 'S').slice(0, 80) || 'anon';

// webpack / turbopack: find the object or array of module factories.
function findModuleTable(ast) {
  let best = null;
  walk.full(ast, (n) => {
    let entries = null;
    if (n.type === 'ObjectExpression' && n.properties.length >= 2) {
      const fns = n.properties.filter((p) => p.type === 'Property' && p.value && /Function/.test(p.value.type) && p.key && (p.key.type === 'Literal' || p.key.type === 'Identifier'));
      if (fns.length >= 2 && fns.length >= n.properties.length * 0.8 && fns.every((p) => p.value.params.length <= 3)) entries = fns.map((p) => ({ id: p.key.value ?? p.key.name, node: p.value }));
    } else if (n.type === 'ArrayExpression' && n.elements.length >= 3) {
      const fns = n.elements.map((e, i) => ({ id: i, node: e })).filter((e) => e.node && /Function/.test(e.node.type) && e.node.params.length <= 3);
      if (fns.length >= 3 && fns.length >= n.elements.filter(Boolean).length * 0.8) entries = fns;
    }
    if (entries) { const size = entries.reduce((a, e) => a + (e.node.end - e.node.start), 0); if (!best || size > best.size) best = { entries, size }; }
  });
  return best;
}

// Name a webpack module from its content: exported class/function or a strong string.
function nameFromBody(text) {
  const m = text.match(/\bclass\s+([A-Z][\w$]{2,})/) || text.match(/\bfunction\s+([A-Z][\w$]{2,})\s*\(/) || text.match(/displayName\s*=\s*"([\w$]{3,})"/) || text.match(/["']use client["'];?[\s\S]{0,200}?function\s+([\w$]{3,})/);
  return m ? m[1] : '';
}

// Hoisted / ESM / IIFE: group top-level nodes. If the whole file is one IIFE, descend into its body.
function topNodes(ast) {
  let body = ast.body;
  for (let i = 0; i < 3; i++) {
    const real = body.filter((n) => !(n.type === 'ExpressionStatement' && n.directive));
    if (real.length !== 1) break;
    let e = real[0].type === 'ExpressionStatement' ? real[0].expression : null;
    if (e && e.type === 'UnaryExpression') e = e.argument;
    if (e && e.type === 'CallExpression' && /Function/.test(e.callee.type) && e.callee.body.type === 'BlockStatement') body = e.callee.body.body;
    else if (e && e.type === 'CallExpression' && e.callee.type === 'MemberExpression' && /Function/.test(e.callee.object.type)) body = e.callee.object.body.body;
    else break;
  }
  return body;
}

function declName(n) {
  if (n.type === 'ExportNamedDeclaration' || n.type === 'ExportDefaultDeclaration') n = n.declaration || n;
  if (!n) return null;
  if (n.type === 'ClassDeclaration' && n.id) return n.id.name;
  if (n.type === 'FunctionDeclaration' && n.id) return n.id.name;
  if (n.type === 'VariableDeclaration' && n.declarations.length === 1) { const d = n.declarations[0]; if (d.id.type === 'Identifier' && d.init && /Class|Function/.test(d.init.type)) return d.id.name; }
  return null;
}

function groupTop(src, ast) {
  const nodes = topNodes(ast);
  // three.js core detection: everything up to the node that sets window.__THREE__ (or the THREE devtools hook).
  let coreEnd = -1;
  for (let i = 0; i < nodes.length; i++) { const t = src.slice(nodes[i].start, Math.min(nodes[i].end, nodes[i].start + 400)); if (/__THREE__/.test(t) && /window/.test(t)) coreEnd = i; }
  if (coreEnd > 0 && coreEnd > nodes.length * 0.9) coreEnd = -1; // not a leading core
  const groups = [];
  let cur = null;
  const start = (name, vendor) => { cur = { name, vendor, parts: [] }; groups.push(cur); };
  if (coreEnd >= 0) { const m = src.match(/REVISION\s*=\s*["'](\d+)/); start('three' + (m ? '_r' + m[1] : '') + '_core', 'three'); }
  else start('prelude', null);
  const total = src.length;
  const minSplit = Math.max(1500, Math.min(20000, total / 400));
  let sinceSplit = 0;
  nodes.forEach((n, i) => {
    if (i > coreEnd) {
      const nm = declName(n);
      const big = n.end - n.start;
      const isClass = /Class/.test((n.declaration || n).type) || (n.type === 'VariableDeclaration' && n.declarations[0]?.init?.type === 'ClassExpression');
      if (nm && (isClass || big > minSplit || sinceSplit > minSplit * 4) && cur.parts.length) { start(nm, null); sinceSplit = 0; }
      else if (!nm && sinceSplit > minSplit * 12 && cur.parts.length) { start(cur.name.replace(/_part\d+$/, '') + '_part' + groups.length, null); sinceSplit = 0; }
    }
    cur.parts.push(n); sinceSplit += n.end - n.start;
  });
  // tag vendor libraries by signature, and merge neighbours with the same lib
  for (const g of groups) if (!g.vendor) { const t = src.slice(g.parts[0].start, g.parts.at(-1).end); const lib = libOf(t, g.name.replace(/_part\d+$/, '')); if (lib) g.vendor = lib; }
  const merged = [];
  for (const g of groups) { const last = merged.at(-1); if (last && g.vendor && last.vendor === g.vendor) last.parts.push(...g.parts); else merged.push(g); }
  return merged.filter((g) => g.parts.length);
}

function toplevelTsv(src, ast) {
  return topNodes(ast).map((n) => {
    let names = [], kind = n.type;
    const d = n.declaration || n;
    if (d.type === 'ClassDeclaration') { names = [d.id?.name || '?']; kind = 'class' + (d.superClass ? ' extends ' + src.slice(d.superClass.start, d.superClass.end).slice(0, 40) : ''); }
    else if (d.type === 'FunctionDeclaration') { names = [d.id?.name || '?']; kind = 'function(' + d.params.map((p) => src.slice(p.start, p.end)).join(',').slice(0, 60) + ')'; }
    else if (d.type === 'VariableDeclaration') { kind = 'var'; for (const v of d.declarations) if (v.id.type === 'Identifier') names.push(v.id.name + ' :' + (v.init ? (v.init.type === 'NewExpression' ? 'new ' + src.slice(v.init.callee.start, v.init.callee.end).slice(0, 30) : v.init.type) : '')); }
    else names = [src.slice(n.start, Math.min(n.end, n.start + 80)).replace(/\s+/g, ' ')];
    return `${n.start}\t${n.end - n.start}\t${kind}\t${names.join(' | ')}`;
  }).join('\n');
}

function classInventory(src, ast, vendorRanges) {
  const rows = [];
  walk.full(ast, (n) => {
    if (n.type !== 'ClassDeclaration' && n.type !== 'ClassExpression') return;
    const vendor = vendorRanges.find(([a, b]) => n.start >= a && n.start < b);
    const fields = [], methods = [];
    for (const m of n.body.body) {
      const key = m.key ? (m.key.name || m.key.value || src.slice(m.key.start, m.key.end)) : '?';
      if (m.type === 'PropertyDefinition') fields.push((m.static ? 'static ' : '') + key);
      else if (m.type === 'MethodDefinition') methods.push(`${m.static ? 'static ' : ''}${m.kind === 'get' ? 'get ' : m.kind === 'set' ? 'set ' : ''}${key}(${m.value.params.map((p) => src.slice(p.start, p.end).replace(/\s+/g, '')).join(', ').slice(0, 80)})  [${m.end - m.start}b]`);
    }
    rows.push({ name: n.id ? n.id.name : '(anon)', sup: n.superClass ? src.slice(n.superClass.start, n.superClass.end).slice(0, 40) : '', start: n.start, size: n.end - n.start, vendor: vendor ? vendor[2] : '', fields, methods });
  });
  rows.sort((a, b) => a.start - b.start);
  return rows;
}

function extractShaders(src, ast, skipRanges, file) {
  const found = [];
  const seen = new Set();
  walk.fullAncestor(ast, (node, anc) => {
    if (skipRanges.some(([a, b]) => node.start >= a && node.start < b)) return;
    let text = null;
    if (node.type === 'TemplateLiteral') text = node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('${...}');
    else if (node.type === 'Literal' && typeof node.value === 'string') text = node.value;
    if (!text || text.length < 60 || seen.has(node.start)) return;
    const isW = WGSL_STRONG.test(text) || (WGSL.test(text) && /fn\s+\w+/.test(text));
    const isG = !isW && GLSL.test(text) && /[;{}]/.test(text);
    if (!isW && !isG) return;
    seen.add(node.start);
    let name = 'anon';
    for (let i = anc.length - 2; i >= 0; i--) {
      const a = anc[i];
      if (a.type === 'VariableDeclarator' && a.id.type === 'Identifier') { name = a.id.name; break; }
      if (a.type === 'Property' && a.key) { name = a.key.name || a.key.value || 'prop'; for (let j = i - 1; j >= 0; j--) { if (anc[j].type === 'ClassDeclaration' && anc[j].id) { name = anc[j].id.name + '.' + name; break; } if (anc[j].type === 'VariableDeclarator' && anc[j].id.type === 'Identifier') { name = anc[j].id.name + '.' + name; break; } } break; }
      if (a.type === 'AssignmentExpression') { name = src.slice(a.left.start, a.left.end).slice(0, 40); for (let j = i - 1; j >= 0; j--) if (anc[j].type === 'ClassDeclaration' && anc[j].id) { name = anc[j].id.name + '.' + name; break; } break; }
      if (a.type === 'MethodDefinition' && a.key) { name = (a.key.name || 'method'); for (let j = i - 1; j >= 0; j--) if (anc[j].type === 'ClassDeclaration' && anc[j].id) { name = anc[j].id.name + '.' + name; break; } break; }
    }
    let kind;
    if (isW) kind = /@compute/.test(text) ? 'compute.wgsl' : /@vertex/.test(text) && /@fragment/.test(text) ? 'wgsl' : /@vertex/.test(text) ? 'vert.wgsl' : /@fragment/.test(text) ? 'frag.wgsl' : 'chunk.wgsl';
    else kind = /gl_Position/.test(text) ? 'vert.glsl' : /gl_FragColor|gl_FragData|pc_fragColor|out\s+(highp\s+)?vec4|discard/.test(text) ? 'frag.glsl' : 'chunk.glsl';
    found.push({ name, start: node.start, text, kind, file });
  });
  return found;
}

export async function split(out) {
  const man = readJSON(path.join(out, 'source', 'manifest.json'));
  for (const d of ['modules', path.join('shaders', 'static'), path.join('shaders', 'runtime')]) fs.rmSync(path.join(out, d), { recursive: true, force: true });
  const maps = readJSON(path.join(out, 'source', 'maps.json'), []);
  const mapped = new Set(maps.filter((m) => m.withContent > 0).map((m) => m.file));
  const js = Object.entries(man.files).filter(([u, f]) => (/\.m?js(\?|$)/i.test(u) || /javascript|ecmascript/.test(f.ct)) && f.firstParty !== false);
  const thirdJs = Object.entries(man.files).filter(([u, f]) => (/\.m?js(\?|$)/i.test(u) || /javascript/.test(f.ct)) && f.firstParty === false);
  // Inline <script> blocks from pages count too.
  const inline = [];
  for (const p of Object.values(man.pages)) {
    const html = fs.readFileSync(path.join(out, p.path), 'utf8');
    let i = 0; for (const m of html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)) { const ty = (m[1].match(/\btype\s*=\s*["']?([^\s"'>]+)/i) || [])[1] || ''; if (ty && !/^(module|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript)$/i.test(ty) && !/x-shader/i.test(ty)) continue; if (m[2].trim().length > 200) inline.push({ url: `inline:${p.tag}#${i++}`, code: m[2], shaderTag: /x-shader/i.test(m[1]) }); }
  }
  const all = [...js.map(([u, f]) => ({ url: u, code: fs.readFileSync(path.join(out, f.path), 'utf8'), rel: f.path })), ...inline, ...thirdJs.map(([u, f]) => ({ url: u, code: fs.readFileSync(path.join(out, f.path), 'utf8'), rel: f.path, third: true }))];
  if (!all.length) return { skipped: true, note: 'site ships no JavaScript' };
  const single = js.length === 1 || (js.length && js.map(([, f]) => f.bytes).sort((a, b) => b - a)[0] > 0.7 * js.reduce((a, [, f]) => a + f.bytes, 0));
  const index = [], shaders = [], classes = [], problems = [], modIndex = [], graphNodes = [], fileGraph = [], readableMap = [];
  let modules = 0;
  for (const f of all) {
    const base = f.url.startsWith('inline:') ? 'inline/' + safe(f.url.slice(7)) : (f.third ? 'third_party/' : '') + safe(path.basename(new URL(f.url).pathname).replace(/\.m?js$/, '') || 'index');
    const dir = path.join(out, 'modules', single && !f.third && !f.url.startsWith('inline:') && f.code.length > 200000 ? '' : base);
    // prettified copy always
    const pr = await pretty(f.code);
    if (!f.third) writeCapped(path.join(out, 'modules', '_pretty', base + '.pretty.js'), pr || f.code);
    if (f.shaderTag) { shaders.push({ name: safe(f.url), start: 0, text: f.code, kind: 'glsl', file: f.url }); continue; }
    let ast;
    try { ast = parse(f.code); } catch (e) { problems.push(`${f.url}: parse failed (${e.message}); kept raw + prettified only`); continue; }
    if (f.third) { continue; }
    const table = findModuleTable(ast);
    const vendorRanges = [];
    let groups;
    if (table && table.size > f.code.length * 0.4) {
      groups = table.entries.map((e) => { const t = f.code.slice(e.node.start, e.node.end); const lib = libOf(t); return { name: (nameFromBody(t) ? safe(nameFromBody(t)) + '__' : '') + 'm' + safe(e.id), vendor: lib, s: e.node.start, e: e.node.end }; });
    } else {
      groups = groupTop(f.code, ast).map((g) => ({ name: safe(g.name), vendor: g.vendor, s: g.parts[0].start, e: g.parts.at(-1).end }));
    }
    const src = f.code;
    // --- module graph: who declares what, who uses what ---
    const tops = topNodes(ast);
    const ownerOf = (pos) => groups.findIndex((g) => pos >= g.s && pos < g.e);
    const declared = new Map();
    for (const n of tops) { const gi = ownerOf(n.start); if (gi < 0) continue; const d = n.declaration || n; const names = []; if (d.id && d.id.name) names.push(d.id.name); if (d.type === 'VariableDeclaration') for (const v of d.declarations) if (v.id.type === 'Identifier') names.push(v.id.name); for (const nm of names) declared.set(nm, gi); }
    const isTable = table && table.size > f.code.length * 0.4;
    const ids = new Set(groups.map((g) => g.name.split('__m').pop()));
    groups.forEach((g, gi) => {
      g.decl = [...declared].filter(([, i]) => i === gi).map(([n]) => n);
      const uses = new Set();
      if (isTable) { for (const m of src.slice(g.s, g.e).matchAll(/\b[\w$]{1,3}\((\d{1,6}|"[^"]{1,80}")\)/g)) { const id = m[1].replace(/"/g, ''); if (ids.has(safe(id))) uses.add(id); } g.uses = [...uses]; return; }
      try { for (const n of tops.filter((t) => t.start >= g.s && t.end <= g.e)) walk.full(n, (x) => { if (x.type === 'Identifier' && declared.has(x.name) && declared.get(x.name) !== gi) uses.add(x.name); }); } catch (e) {}
      g.uses = [...uses];
    });
    for (const g of groups) g.importsFrom = [...new Set(g.uses.map((u) => isTable ? groups.find((h) => h.name.split('__m').pop() === safe(u))?.name : groups[declared.get(u)]?.name).filter(Boolean))];
    const usedBy = new Map(); for (const g of groups) for (const u of g.uses) usedBy.set(u, (usedBy.get(u) || 0) + 1);
    const esmImports = tops.filter((n) => n.type === 'ImportDeclaration').map((n) => n.source.value);
    const dynImports = []; try { walk.simple(ast, { ImportExpression(n) { if (n.source.type === 'Literal') dynImports.push(n.source.value); } }); } catch (e) {}
    fileGraph.push({ file: f.url, format: isTable ? 'module-table' : 'top-level', imports: esmImports, dynamicImports: dynImports, modules: groups.length });
    let k = 0;
    for (const g of groups) {
      const code = src.slice(g.s, g.e);
      const fname = g.vendor ? `vendor/${String(k).padStart(3, '0')}_lib_${g.vendor}${g.vendor === g.name ? '' : '__' + g.name}.js` : `app/${String(k).padStart(3, '0')}_${g.name}.js`;
      k++;
      if (g.vendor) vendorRanges.push([g.s, g.e, g.vendor]);
      const body = (code.length < 400000 && (await pretty(code))) || code;
      const written = writeCapped(path.join(dir, fname), `// bytes ${g.s}-${g.e} of ${f.url}\n` + body);
      const relName = path.relative(path.join(out, 'modules'), path.join(dir, fname));
      g.rel = relName;
      index.push(`${relName}\t${f.url}\t${g.s}\t${g.e - g.s}\t${g.vendor || ''}`);
      const cls = []; try { for (const n of tops.filter((t) => t.start >= g.s && t.end <= g.e)) walk.simple(n, { ClassDeclaration(c) { cls.push({ name: c.id?.name, sup: c.superClass ? src.slice(c.superClass.start, c.superClass.end).slice(0, 30) : '', methods: c.body.body.filter((m) => m.type === 'MethodDefinition').map((m) => m.key?.name || m.key?.value).filter(Boolean) }); } }); } catch (e) {}
      const purpose = g.vendor ? `third-party: ${g.vendor}` : cls.length ? cls.slice(0, 2).map((c) => `class ${c.name}${c.sup ? ' extends ' + c.sup : ''}` + (c.methods.length ? ` (${c.methods.slice(0, 6).join(', ')}${c.methods.length > 6 ? ', ...' : ''})` : '')).join('; ') : g.decl.length ? `defines ${g.decl.slice(0, 6).join(', ')}${g.decl.length > 6 ? ', ...' : ''}` : 'top-level code';
      // Readable copy (app modules only): guessed semantic names beside the
      // prettified module. Shipped code and dist build never read this.
      let readableRel = null, compHints = [];
      if (!g.vendor && code.length < 400000) {
        try {
          // Sourcemap name recovery needs the raw whole file (positions must
          // align with the map); only for groups covering ~the whole file.
          let sourceMap = null, rdInput = body;
          if (f.rel && code.length > src.length * 0.95) {
            const mapPath = path.join(out, 'source', 'maps', f.rel.replace(/^source\/shipped\//, '') + '.map');
            if (fs.existsSync(mapPath)) { sourceMap = fs.readFileSync(mapPath, 'utf8'); rdInput = code; }
          }
          const rd = await makeReadableEnhanced(rdInput, { sourceMap });
          const rdBody = (await pretty(rd.code)) || rd.code;
          readableRel = path.join('_readable', relName);
          writeCapped(path.join(out, 'modules', readableRel),
            `// readable copy of ${relName} (bytes ${g.s}-${g.e} of ${f.url}); guessed names, not original\n` + rdBody);
          compHints = rd.components;
          readableMap.push({ module: relName, readable: readableRel, source: f.url,
            renames: rd.renames, components: rd.components, notes: rd.notes, webcrack: rd.webcrack, wakaru: rd.wakaru });
        } catch (e) { readableRel = null; }
      }
      modIndex.push({ module: relName, files: written.map((w) => path.relative(path.join(out, 'modules'), w)), source: f.url, bytes: g.e - g.s, lines: body.split('\n').length, vendor: g.vendor || null, purpose, readable: readableRel, components: compHints });
      graphNodes.push({ id: relName, source: f.url, vendor: g.vendor || null, exports: g.decl.filter((d) => usedBy.has(d)).slice(0, 80), imports: g.importsFrom.slice(0, 120).map((n) => groups.find((h) => h.name === n)?.rel || n), shaders: [] });
      modules++;
    }
    // imports were recorded by group name before rel paths existed; resolve now
    for (const nd of graphNodes.filter((x) => x.source === f.url)) nd.imports = nd.imports.map((n) => groups.find((h) => h.name === n)?.rel || n);
    const coreSkip = vendorRanges.filter((r) => r[2] === 'three');
    const found = extractShaders(src, ast, coreSkip, f.url);
    for (const sh of found) { const g = groups.find((h) => sh.start >= h.s && sh.start < h.e); sh.owner = g?.rel || null; }
    shaders.push(...found);
    classes.push(...classInventory(src, ast, vendorRanges).map((c) => ({ ...c, file: f.url })));
    write(path.join(dir, '_analysis', 'toplevel.tsv'), toplevelTsv(src, ast));
    log(`split ${f.url}: ${groups.length} modules (${table && table.size > f.code.length * 0.4 ? 'module table' : 'top-level groups'})`);
  }
  write(path.join(out, 'modules', 'INDEX.tsv'), 'module\tsource\tstart\tlength\tvendor\n' + index.join('\n'));
  let inv = '';
  for (const r of classes) { inv += `\n## ${r.name}${r.sup ? ' extends ' + r.sup : ''}  (${r.file.split('/').pop()} byte ${r.start}, ${r.size} bytes${r.vendor ? ', third-party: ' + r.vendor : ''})\n`; if (r.fields.length) inv += 'fields: ' + r.fields.join('; ') + '\n'; for (const m of r.methods) inv += '  - ' + m + '\n'; }
  write(path.join(out, 'modules', 'class_inventory.md'), inv || 'No classes found.\n');
  // shaders: static
  const used = {}; const shIndex = [];
  for (const s of shaders) {
    let n = safe(s.name); used[n + s.kind] = (used[n + s.kind] || 0) + 1; if (used[n + s.kind] > 1) n += '_' + used[n + s.kind];
    const rel = path.join(/wgsl/.test(s.kind) ? 'wgsl' : 'glsl', `${n}.${s.kind}`);
    write(path.join(out, 'shaders', 'static', rel), `// extracted from ${s.file} at byte ${s.start}\n` + s.text);
    const uniforms = [...s.text.matchAll(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?\w+\s+(\w+)/g)].map((m) => m[1]);
    const bindings = [...s.text.matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g)].map((m) => `g${m[1]}b${m[2]}:${m[3]}`);
    shIndex.push(`${rel}\t${s.file}\t${s.start}\t${s.text.length}\t${[...uniforms, ...bindings].join(',')}`);
    const node = graphNodes.find((x) => x.id === s.owner); if (node) node.shaders.push('static/' + rel);
    s.rel = 'static/' + rel; s.uniforms = [...uniforms, ...bindings];
  }
  // shaders: runtime-compiled (GLSL from WebGL hooks, WGSL from WebGPU hooks), deduped
  let runtimeN = 0, runtimeW = 0;
  const rdir = path.join(out, 'runtime');
  for (const tag of fs.existsSync(rdir) ? fs.readdirSync(rdir) : []) {
    if (!fs.statSync(path.join(rdir, tag)).isDirectory()) continue;
    const seen = new Set();
    for (const vp of fs.readdirSync(path.join(rdir, tag))) {
      for (const [file, ext] of [['compiled_shaders.json', 'glsl'], ['wgsl_runtime.json', 'wgsl']]) {
        const list = readJSON(path.join(rdir, tag, vp, file), []);
        for (const it of list) {
          const text = typeof it === 'string' ? it : it.code; if (!text || seen.has(text)) continue; seen.add(text);
          const i = seen.size;
          const meta = ext === 'wgsl' ? null : shaderMeta(text);
          const kind = ext === 'wgsl' ? 'wgsl' : `${meta.kind}.glsl`;
          const rel = path.join('runtime', tag, `${String(i).padStart(3, '0')}${it.label ? '_' + safe(it.label) : ''}.${kind}`);
          write(path.join(out, 'shaders', rel), text);
          // Runtime shaders (Unity class: only exist compiled live) get the
          // same agent index rows as static ones: kind, uniforms, hash.
          shIndex.push(`${rel}\truntime:${tag}\t0\t${text.length}\t${meta ? [...meta.uniforms, ...meta.attributes.map((a) => 'attr:' + a)].join(',') + `\thash:${meta.hash}` : ''}`);
          ext === 'wgsl' ? runtimeW++ : runtimeN++;
        }
      }
    }
    // Program pairing captured live: which vertex+fragment link together,
    // referenced by hash so agents can match INDEX.tsv rows.
    const programs = [];
    const seenProg = new Set();
    for (const vp of fs.readdirSync(path.join(rdir, tag))) {
      for (const prog of readJSON(path.join(rdir, tag, vp, 'shader_programs.json'), [])) {
        const entry = prog.filter((s) => s.src).map((s) => ({ type: s.type, hash: shaderMeta(s.src).hash, uniforms: shaderMeta(s.src).uniforms }));
        const key = entry.map((e) => e.hash).join('+');
        if (entry.length && !seenProg.has(key)) { seenProg.add(key); programs.push(entry); }
      }
    }
    if (programs.length) writeJSON(path.join(out, 'shaders', 'runtime', tag, 'programs.json'), { note: 'Vertex/fragment pairs as linked live; hash matches shaders/INDEX.tsv.', programs });
  }
  if (shIndex.length || runtimeN || runtimeW) write(path.join(out, 'shaders', 'INDEX.tsv'), 'file\tsource\tstart\tlength\tuniforms/bindings\n' + shIndex.join('\n'));
  // entry points: scripts the pages load directly
  const entries = [];
  for (const p of Object.values(man.pages)) { const html = fs.readFileSync(path.join(out, p.path), 'utf8'); for (const m of html.matchAll(/<script[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) { try { entries.push({ page: p.tag, script: new URL(m[1], man.origin).href, module: /type=["']module/.test(m[0]) }); } catch (e) {} } for (const m of html.matchAll(/<link[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+)/gi)) { try { entries.push({ page: p.tag, script: new URL(m[1], man.origin).href, preload: true }); } catch (e) {} } }
  writeJSON(path.join(out, 'modules', 'graph.json'), { version: 1, entryPoints: entries, files: fileGraph, nodes: graphNodes, shaderOwners: shaders.map((s) => ({ shader: s.rel, owner: s.owner || null, uniforms: s.uniforms || [] })) });
  writeJSON(path.join(out, 'modules', 'index.json'), { version: 1, cap: CAP, note: 'One line per module. Files over the cap are split into .partN files.', modules: modIndex });
  if (readableMap.length) writeJSON(path.join(out, 'modules', '_readable', 'rename-map.json'),
    { version: 1, note: 'Guessed semantic names inferred from usage, not original source. Shipped code untouched; original names/comments/types need source maps.', modules: readableMap });
  writeJSON(path.join(out, 'modules', 'split.json'), { modules, problems,
    readableModules: readableMap.length,
    renames: readableMap.reduce((a, m) => a + m.renames.length, 0),
    components: readableMap.reduce((a, m) => a + m.components.length, 0),
    webcrackApplied: readableMap.filter((m) => m.webcrack?.applied).length,
    webcrackFallbacks: readableMap.filter((m) => m.webcrack && !m.webcrack.applied).length,
    wakaruApplied: readableMap.filter((m) => m.wakaru?.applied).length,
    wakaruFallbacks: readableMap.filter((m) => m.wakaru && !m.wakaru.applied).length, staticShaders: shaders.length, glslStatic: shaders.filter((s) => /glsl/.test(s.kind)).length, wgslStatic: shaders.filter((s) => /wgsl/.test(s.kind)).length, runtimeGlsl: runtimeN, runtimeWgsl: runtimeW, classes: classes.length, appClasses: classes.filter((c) => !c.vendor).length });
  return { status: problems.length ? 'partial' : 'done', modules, shaders: shaders.length, runtimeShaders: runtimeN + runtimeW, wgslStatic: shaders.filter((s) => /wgsl/.test(s.kind)).length, classes: classes.length, note: problems.join('; ') };
}
