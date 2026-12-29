// Stage 4: tokens. Cluster computed styles into Shifat's hierarchical dot notation,
// e.g. surface.color.black, text.color.gray-600, type.size.lg, space.4, radius.md, timing.duration.base.
// Values resolved per breakpoint (one per viewport in the config). Output: tokens.json, tokens.css, site-vars.json.
import fs from 'node:fs';
import path from 'node:path';
import { write, writeJSON, readJSON } from '../lib/util.mjs';

function parseColor(s) {
  const m = String(s).match(/rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/);
  if (!m) return null;
  let a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : +m[4];
  if (a < 0.04) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: Math.round(a * 100) / 100 };
}
const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('') + (c.a < 1 ? Math.round(c.a * 255).toString(16).padStart(2, '0') : '');
function colorName(c) {
  const r = c.r / 255, g = c.g / 255, b = c.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let base;
  if (s < 0.12 || d < 0.06) { if (l > 0.97) return 'white'; if (l < 0.04) return 'black'; base = 'gray'; }
  else {
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4; h = (h * 60 + 360) % 360;
    base = h < 15 ? 'red' : h < 40 ? 'orange' : h < 65 ? 'yellow' : h < 160 ? 'green' : h < 195 ? 'teal' : h < 255 ? 'blue' : h < 290 ? 'purple' : h < 335 ? 'pink' : 'red';
  }
  return `${base}-${Math.max(1, Math.min(9, Math.round((1 - l) * 10))) * 100}` + (c.a < 1 ? `-a${Math.round(c.a * 100)}` : '');
}
const dist = (a, b) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) + Math.abs(a.a - b.a) * 255;

function clusterColors(list) { // list: [{c, w}]
  const cl = [];
  for (const { c, w } of list) { const hit = cl.find((k) => dist(k.c, c) < 10); if (hit) hit.w += w; else cl.push({ c, w }); }
  return cl.sort((a, b) => b.w - a.w);
}
const px = (v) => { const m = String(v).match(/^(-?[\d.]+)px$/); return m ? +m[1] : null; };
function top(map, n, minCount = 1) { return [...map.entries()].filter(([, c]) => c >= minCount).sort((a, b) => b[1] - a[1]).slice(0, n); }
function count(arr) { const m = new Map(); for (const v of arr) if (v != null && v !== '') m.set(v, (m.get(v) || 0) + 1); return m; }

const SIZE_UP = ['lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', '7xl', '8xl', '9xl'];
const SIZE_DOWN = ['sm', 'xs', '2xs', '3xs'];
const WEIGHT = { 100: 'thin', 200: 'extralight', 300: 'light', 400: 'regular', 500: 'medium', 600: 'semibold', 700: 'bold', 800: 'extrabold', 900: 'black' };

function tokensFor(els) {
  const T = {};
  const put = (k, v) => { T[k] = v; };
  // colors by role
  const roles = {
    surface: els.map((e) => ({ c: parseColor(e['background-color']), w: Math.sqrt(e.w * e.h) })),
    text: els.filter((e) => e.text).map((e) => ({ c: parseColor(e.color), w: 1 })),
    border: els.filter((e) => parseFloat(e['border-top-width']) > 0).map((e) => ({ c: parseColor(e['border-top-color']), w: 1 })),
  };
  for (const [role, list] of Object.entries(roles)) {
    const used = {};
    for (const { c } of clusterColors(list.filter((x) => x.c)).slice(0, 14)) { let n = colorName(c); used[n] = (used[n] || 0) + 1; if (used[n] > 1) n += '-' + used[n]; put(`${role}.color.${n}`, hex(c)); }
  }
  // typography
  const txt = els.filter((e) => e.text);
  const fams = top(count(txt.map((e) => e['font-family'])), 4);
  ['primary', 'secondary', 'tertiary', 'quaternary'].forEach((r, i) => fams[i] && put(`type.family.${r}`, fams[i][0]));
  const sizes = count(txt.map((e) => px(e['font-size'])).filter((v) => v));
  const base = top(sizes, 1)[0]?.[0] || 16;
  const sorted = [...sizes.keys()].filter((v) => sizes.get(v) >= 1).sort((a, b) => a - b);
  const below = sorted.filter((v) => v < base).reverse(), above = sorted.filter((v) => v > base);
  put('type.size.base', base + 'px');
  below.slice(0, SIZE_DOWN.length).forEach((v, i) => put(`type.size.${SIZE_DOWN[i]}`, v + 'px'));
  above.slice(0, SIZE_UP.length).forEach((v, i) => put(`type.size.${SIZE_UP[i]}`, v + 'px'));
  for (const [w] of top(count(txt.map((e) => e['font-weight'])), 6)) put(`type.weight.${WEIGHT[w] || w}`, w);
  const leads = count(txt.map((e) => { const l = px(e['line-height']), f = px(e['font-size']); return l && f ? Math.round((l / f) * 20) / 20 : null; }));
  top(leads, 5, 2).map(([v]) => v).sort((a, b) => a - b).forEach((v, i, a) => put(`type.leading.${['tight', 'snug', 'normal', 'relaxed', 'loose'][Math.round((i / Math.max(1, a.length - 1)) * 4)] || i}`, String(v)));
  const track = count(txt.map((e) => { const l = px(e['letter-spacing']), f = px(e['font-size']); return l != null && f ? Math.round((l / f) * 1000) / 1000 : null; }).filter((v) => v !== 0));
  top(track, 4, 2).map(([v]) => v).sort((a, b) => a - b).forEach((v, i) => put(`type.tracking.${v < 0 ? 'tight' : 'wide'}-${i + 1}`, v + 'em'));
  const transforms = top(count(txt.map((e) => e['text-transform']).filter((v) => v !== 'none')), 2);
  transforms.forEach(([v]) => put(`type.case.${v}`, v));
  // spacing
  const sp = count(els.flatMap((e) => ['padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-bottom', 'gap', 'row-gap', 'column-gap'].map((p) => px(e[p]))).filter((v) => v && v > 0 && v < 400));
  top(sp, 14, 3).map(([v]) => v).sort((a, b) => a - b).forEach((v, i) => put(`space.${i + 1}`, v + 'px'));
  // radius
  const rad = count(els.map((e) => e['border-top-left-radius']).filter((v) => v && v !== '0px'));
  const radList = top(rad, 6, 2).map(([v]) => v).sort((a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0));
  const rn = ['xs', 'sm', 'md', 'lg', 'xl', '2xl'];
  radList.forEach((v, i) => put(`radius.${parseFloat(v) >= 999 || /%/.test(v) ? 'full' : rn[i]}`, v));
  // effects
  top(count(els.map((e) => e['box-shadow']).filter((v) => v && v !== 'none')), 5).forEach(([v], i) => put(`effect.shadow.${i + 1}`, v));
  top(count(els.map((e) => e['text-shadow']).filter((v) => v && v !== 'none')), 3).forEach(([v], i) => put(`effect.text-shadow.${i + 1}`, v));
  top(count(els.map((e) => e['backdrop-filter']).filter((v) => v && v !== 'none')), 3).forEach(([v], i) => put(`effect.backdrop.${i + 1}`, v));
  top(count(els.map((e) => e.filter).filter((v) => v && v !== 'none')), 3).forEach(([v], i) => put(`effect.filter.${i + 1}`, v));
  // timing
  const durs = count(els.flatMap((e) => [e['transition-duration'], e['animation-duration']]).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter((v) => v && v !== '0s'));
  const dl = top(durs, 5).map(([v]) => v).sort((a, b) => parseFloat(a) * (/ms/.test(a) ? 1 : 1000) - parseFloat(b) * (/ms/.test(b) ? 1 : 1000));
  const dn = dl.length <= 3 ? ['fast', 'base', 'slow'] : ['instant', 'fast', 'base', 'slow', 'slower'];
  dl.forEach((v, i) => put(`timing.duration.${dn[i] || i}`, v));
  top(count(els.flatMap((e) => [e['transition-timing-function'], e['animation-timing-function']]).flatMap((v) => String(v).split(/,(?![^(]*\))/)).map((v) => v.trim()).filter((v) => v && v !== 'ease' && v !== 'linear')), 4)
    .forEach(([v], i) => put(`timing.ease.${i + 1}`, v));
  // opacity
  top(count(els.map((e) => e.opacity).filter((v) => v && v !== '1' && v !== '0')), 5).map(([v]) => v).sort().forEach((v) => put(`opacity.${Math.round(parseFloat(v) * 100)}`, v));
  // heights of controls and bars
  top(count(els.filter((e) => /^(button|input|select|a|header|nav)$/.test(e.tag) && e.h >= 16 && e.h <= 140).map((e) => e.h)), 6, 2).map(([v]) => v).sort((a, b) => a - b).forEach((v, i) => put(`height.${['xs', 'sm', 'md', 'lg', 'xl', '2xl'][i]}`, v + 'px'));
  return T;
}

export async function tokens(out, cfg) {
  const rdir = path.join(out, 'runtime');
  const byVp = {}; const siteVars = {};
  for (const tag of fs.existsSync(rdir) ? fs.readdirSync(rdir) : []) {
    if (!fs.statSync(path.join(rdir, tag)).isDirectory()) continue;
    for (const vp of fs.readdirSync(path.join(rdir, tag))) {
      const s = readJSON(path.join(rdir, tag, vp, 'styles.json'));
      if (!s || !s.elements) continue;
      (byVp[vp] ||= []).push(...s.elements);
      Object.assign(siteVars, s.rootVars || {});
    }
  }
  const vps = Object.keys(byVp);
  if (!vps.length || !vps.some((v) => byVp[v].length)) return { skipped: true, note: 'no style samples (page did not render)' };
  const sets = Object.fromEntries(vps.map((v) => [v, tokensFor(byVp[v])]));
  const order = Object.keys(cfg.viewports).filter((v) => sets[v]);
  const primary = order[0];
  const all = {};
  for (const v of order) for (const [k, val] of Object.entries(sets[v])) (all[k] ||= {})[v] = val;
  // nest into a tree: surface.color.black -> { surface: { color: { black: { desktop, mobile } } } }
  const tree = {};
  for (const [k, vals] of Object.entries(all).sort()) { const parts = k.split('.'); let o = tree; for (const p of parts.slice(0, -1)) o = o[p] ||= {}; o[parts.at(-1)] = vals; }
  writeJSON(path.join(out, 'tokens', 'tokens.json'), { $meta: { source: cfg.url, breakpoints: Object.fromEntries(order.map((v) => [v, cfg.viewports[v].width])), note: 'Clustered from computed styles of visible elements. Names are DEA guesses; values are measured.' }, ...tree });
  writeJSON(path.join(out, 'tokens', 'tokens.flat.json'), all);
  if (Object.keys(siteVars).length) writeJSON(path.join(out, 'tokens', 'site-vars.json'), siteVars);
  const v = (k) => '--' + k.replace(/\./g, '-');
  let css = `/* DEA tokens for ${cfg.url}. Primary breakpoint: ${primary}. */\n:root {\n`;
  for (const [k, vals] of Object.entries(all).sort()) if (vals[primary] != null) css += `  ${v(k)}: ${vals[primary]};\n`;
  css += '}\n';
  for (const vp of order.slice(1)) {
    const w = cfg.viewports[vp].width; const lines = [];
    for (const [k, vals] of Object.entries(all).sort()) if (vals[vp] != null && vals[vp] !== vals[primary]) lines.push(`    ${v(k)}: ${vals[vp]};`);
    if (lines.length) css += `\n@media (max-width: ${Math.max(w, 767)}px) {\n  :root {\n${lines.join('\n')}\n  }\n}\n`;
  }
  if (Object.keys(siteVars).length) { css += `\n/* The site's own :root custom properties, as found. */\n:root {\n`; for (const [k, val] of Object.entries(siteVars)) css += `  ${k}: ${val};\n`; css += '}\n'; }
  write(path.join(out, 'tokens', 'tokens.css'), css);
  return { tokens: Object.keys(all).length, siteVars: Object.keys(siteVars).length, breakpoints: order };
}
