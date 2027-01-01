// Stage 1: collect. Visit public pages in headless Chrome (SwiftShader WebGL), at each viewport.
// Saves: page HTML (as served + rendered DOM), every shipped JS/CSS/wasm/json/font-css response,
// response headers, runtime report (network, console, WebGL, perf), compiled shaders,
// screenshots, and a computed-style sample for the tokens stage.
// Public, unauthenticated GETs only. No forms, no login. Safe clicks: allowlist-only disclosure/tab/menu
// controls (lib/discover.mjs isSafeClick) — never submit/purchase/delete/logout/auth/external.
import puppeteer from 'puppeteer';
import fs from 'node:fs';
import path from 'node:path';
import { log, mkdir, write, writeJSON, readJSON, urlToRel, BLOCKED_PATH } from '../lib/util.mjs';
import { replayHandler } from '../lib/har.mjs';
import { parseRobots, robotsAllows, normalizePageUrl, isSafeClick, detectLoaderStall, classifyWebGL2, startProbeFailures } from '../lib/discover.mjs';
import { interactStartScreen } from '../lib/start.mjs';
import { waitForQuiet } from '../lib/quiet.mjs';
import { classifySimpleSite, planForView, SIMPLE_ROUTE_CAP } from '../lib/collect-plan.mjs';
import { collectQueue, isChallengeAsset } from '../lib/collect-entry.mjs';
import { navDecision } from '../lib/nav.mjs';
import { fetchRawHtmlFull } from '../lib/raw-html.mjs';

const KEEP_TYPES = new Set(['document', 'script', 'stylesheet', 'fetch', 'xhr', 'other', 'manifest']);
const KEEP_CT = /(javascript|ecmascript|css|html|json|wasm|x-glsl|text\/plain|xml|svg)/i;
const ASSET_TYPES = new Set(['image', 'font', 'media', 'fetch', 'xhr', 'other', 'texttrack', 'manifest']);
const SKIP_HOSTS = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|segment\.(io|com)|cloudflareinsights|clarity\.ms|sentry|intercom|hs-scripts|hubspot|plausible|posthog|mixpanel|amplitude|recaptcha|challenges\.cloudflare|hcaptcha|turnstile)/i;

function instrument() {
  // Runs in the page before any site code. Read-only hooks: every hook calls the original and returns its result.
  window.__dea = { contexts: [], shaders: [], programs: 0, draws: 0, frames: 0, dpf: [], textures: 0, fbos: 0, ext: [], canvas2d: 0,
    c2d: {}, offscreen: 0, workers: [], sharedWorkers: [], serviceWorkers: [], worklets: [],
    audio: { contexts: 0, nodes: {}, connections: 0, sampleRate: 0 },
    wasm: [], gpu: { requested: false, adapter: null, device: null, error: '', wgsl: [], renderPipelines: 0, computePipelines: 0, bindGroups: 0, bindGroupLayouts: 0, buffers: 0, bufferBytes: 0, textures: [], samplers: 0, renderPasses: 0, computePasses: 0, draws: 0, dispatches: 0, submits: 0, canvasFormats: [] } };
  const D0 = window.__dea;
  const hook = (obj, name, before) => { if (!obj || typeof obj[name] !== 'function') return; const o = obj[name]; obj[name] = function () { try { before.call(this, arguments); } catch (e) {} return o.apply(this, arguments); }; };
  // Canvas 2D: count drawing ops per method on the prototype.
  try { const P2 = CanvasRenderingContext2D.prototype; ['fillRect', 'strokeRect', 'fillText', 'strokeText', 'drawImage', 'fill', 'stroke', 'putImageData', 'getImageData', 'arc', 'bezierCurveTo', 'createLinearGradient', 'createRadialGradient', 'createPattern', 'clip'].forEach((n) => hook(P2, n, () => { D0.c2d[n] = (D0.c2d[n] || 0) + 1; })); } catch (e) {}
  hook(HTMLCanvasElement.prototype, 'transferControlToOffscreen', () => { D0.offscreen++; });
  // Workers, service workers, worklets.
  try { const W = window.Worker; if (W) window.Worker = new Proxy(W, { construct(t, a) { D0.workers.push({ url: String(a[0]).slice(0, 400), opts: a[1] || {} }); return Reflect.construct(t, a); } }); } catch (e) {}
  try { const S = window.SharedWorker; if (S) window.SharedWorker = new Proxy(S, { construct(t, a) { D0.sharedWorkers.push({ url: String(a[0]).slice(0, 400) }); return Reflect.construct(t, a); } }); } catch (e) {}
  try { if (navigator.serviceWorker) hook(navigator.serviceWorker, 'register', (a) => D0.serviceWorkers.push({ url: String(a[0]).slice(0, 400), opts: a[1] || {} })); } catch (e) {}
  try { if (window.Worklet) hook(Worklet.prototype, 'addModule', function (a) { D0.worklets.push({ kind: this === window.CSS?.paintWorklet ? 'paint' : 'audio/other', url: String(a[0]).slice(0, 400) }); }); } catch (e) {}
  // Web Audio graph: count nodes by type and connections.
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      window.AudioContext = new Proxy(AC, { construct(t, a) { const c = Reflect.construct(t, a); D0.audio.contexts++; D0.audio.sampleRate = c.sampleRate; return c; } });
      const BA = window.BaseAudioContext ? BaseAudioContext.prototype : AC.prototype;
      Object.getOwnPropertyNames(BA).filter((n) => /^create/.test(n)).forEach((n) => hook(BA, n, () => { D0.audio.nodes[n.slice(6)] = (D0.audio.nodes[n.slice(6)] || 0) + 1; }));
      hook(AudioNode.prototype, 'connect', () => { D0.audio.connections++; });
      if (window.AudioWorkletNode) window.AudioWorkletNode = new Proxy(window.AudioWorkletNode, { construct(t, a) { D0.audio.nodes['AudioWorklet:' + a[1]] = (D0.audio.nodes['AudioWorklet:' + a[1]] || 0) + 1; return Reflect.construct(t, a); } });
    }
  } catch (e) {}
  // WebAssembly: record every module, its imports/exports, memory, and the JS that loaded it.
  try {
    const WA = WebAssembly; const stack = () => (new Error().stack || '').split('\n').slice(2, 6).map((s) => s.trim()).join(' | ').slice(0, 600);
    const note = (how, mod, bytes) => { try { const m = mod instanceof WA.Module ? mod : null; D0.wasm.push({ how, bytes: bytes || 0, imports: m ? WA.Module.imports(m).slice(0, 400) : [], exports: m ? WA.Module.exports(m).slice(0, 400) : [], customSections: m ? ['name', 'producers', 'sourceMappingURL', 'external_debug_info', '.debug_info'].filter((s) => WA.Module.customSections(m, s).length) : [], loader: stack() }); } catch (e) {} };
    const len = (b) => (b && (b.byteLength || (b.buffer && b.buffer.byteLength))) || 0;
    const oi = WA.instantiate, oc = WA.compile, ois = WA.instantiateStreaming, ocs = WA.compileStreaming;
    WA.instantiate = function (src, imp) { const p = oi.apply(this, arguments); p.then((r) => note('instantiate', r.module || src, len(src))).catch(() => {}); return p; };
    WA.compile = function (src) { const p = oc.apply(this, arguments); p.then((m) => note('compile', m, len(src))).catch(() => {}); return p; };
    if (ois) WA.instantiateStreaming = function () { const p = ois.apply(this, arguments); p.then((r) => note('instantiateStreaming', r.module, 0)).catch(() => {}); return p; };
    if (ocs) WA.compileStreaming = function () { const p = ocs.apply(this, arguments); p.then((m) => note('compileStreaming', m, 0)).catch(() => {}); return p; };
    const OM = WA.Memory; WA.Memory = new Proxy(OM, { construct(t, a) { D0.wasm.push({ how: 'Memory', memory: a[0] }); return Reflect.construct(t, a); } });
  } catch (e) {}
  // WebGPU: adapter/device info, WGSL modules, pipelines, bind groups, resources, passes.
  try {
    if (navigator.gpu) {
      const G = D0.gpu;
      hook(navigator.gpu, 'requestAdapter', () => { G.requested = true; });
      const ora = navigator.gpu.requestAdapter.bind(navigator.gpu);
      navigator.gpu.requestAdapter = async function (o) {
        G.requested = true;
        const ad = await ora(o).catch((e) => { G.error = String(e); return null; });
        if (!ad) { G.error = G.error || 'no adapter'; return ad; }
        try { const info = ad.info || (ad.requestAdapterInfo ? await ad.requestAdapterInfo() : {}); G.adapter = { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description, features: [...ad.features], limits: { maxTextureDimension2D: ad.limits.maxTextureDimension2D, maxBufferSize: ad.limits.maxBufferSize, maxComputeWorkgroupSizeX: ad.limits.maxComputeWorkgroupSizeX } }; } catch (e) {}
        const ord = ad.requestDevice.bind(ad);
        ad.requestDevice = async function (d) {
          const dev = await ord(d);
          G.device = { requiredFeatures: (d && d.requiredFeatures) || [], requiredLimits: (d && d.requiredLimits) || {} };
          hook(dev, 'createShaderModule', (a) => { if (G.wgsl.length < 400) G.wgsl.push({ label: a[0].label || '', code: a[0].code }); });
          hook(dev, 'createRenderPipeline', () => G.renderPipelines++); hook(dev, 'createRenderPipelineAsync', () => G.renderPipelines++);
          hook(dev, 'createComputePipeline', () => G.computePipelines++); hook(dev, 'createComputePipelineAsync', () => G.computePipelines++);
          hook(dev, 'createBindGroup', () => G.bindGroups++); hook(dev, 'createBindGroupLayout', () => G.bindGroupLayouts++);
          hook(dev, 'createBuffer', (a) => { G.buffers++; G.bufferBytes += a[0].size || 0; });
          hook(dev, 'createTexture', (a) => { if (G.textures.length < 300) G.textures.push({ label: a[0].label || '', format: a[0].format, size: a[0].size, usage: a[0].usage }); });
          hook(dev, 'createSampler', () => G.samplers++);
          hook(dev.queue, 'submit', () => G.submits++);
          const oce = dev.createCommandEncoder.bind(dev);
          dev.createCommandEncoder = function () { const enc = oce.apply(null, arguments);
            const orp = enc.beginRenderPass.bind(enc); enc.beginRenderPass = function () { G.renderPasses++; const p = orp.apply(null, arguments); hook(p, 'draw', () => G.draws++); hook(p, 'drawIndexed', () => G.draws++); hook(p, 'drawIndirect', () => G.draws++); hook(p, 'drawIndexedIndirect', () => G.draws++); return p; };
            const ocp = enc.beginComputePass.bind(enc); enc.beginComputePass = function () { G.computePasses++; const p = ocp.apply(null, arguments); hook(p, 'dispatchWorkgroups', () => G.dispatches++); hook(p, 'dispatchWorkgroupsIndirect', () => G.dispatches++); return p; };
            return enc; };
          return dev;
        };
        return ad;
      };
      if (window.GPUCanvasContext) hook(GPUCanvasContext.prototype, 'configure', (a) => G.canvasFormats.push(a[0].format));
    }
  } catch (e) {}
  const og = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = og.call(this, type, attrs);
    try {
      if (type === 'webgpu') D0.contexts.push({ type, w: this.width, h: this.height });
      if (ctx && type === '2d' && !ctx.__dea) { ctx.__dea = 1; window.__dea.canvas2d++; }
      if (ctx && /webgl|experimental/.test(type) && !ctx.__dea) {
        ctx.__dea = 1;
        const D = window.__dea;
        D.contexts.push({ type, attrs: attrs || {}, w: this.width, h: this.height });
        const wrap = (n, f) => { if (!ctx[n]) return; const o = ctx[n].bind(ctx); ctx[n] = function () { try { f && f.apply(null, arguments); } catch (e) {} return o.apply(null, arguments); }; };
        // Live shader capture with program pairing: Unity-class engines only
        // reveal shaders as they compile them, so record type + which
        // vertex/fragment pair links into each program.
        D.shaderPrograms = D.shaderPrograms || [];
        const shaderInfo = new WeakMap(); const programShaders = new WeakMap();
        const oCreate = ctx.createShader?.bind(ctx);
        if (oCreate) ctx.createShader = function (type) { const s = oCreate(type); try { shaderInfo.set(s, { type: type === ctx.VERTEX_SHADER ? 'vert' : 'frag', src: '' }); } catch (e) {} return s; };
        wrap('shaderSource', (s, src) => { if (D.shaders.length < 1500) D.shaders.push(src); const info = shaderInfo.get(s); if (info) info.src = src; });
        wrap('attachShader', (p, s) => { const list = programShaders.get(p) || []; list.push(s); programShaders.set(p, list); });
        wrap('linkProgram', (p) => { D.programs++; if (D.shaderPrograms.length < 600) D.shaderPrograms.push((programShaders.get(p) || []).map((s) => shaderInfo.get(s) || { type: 'unknown', src: '' })); });
        ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawRangeElements', 'multiDrawArraysWEBGL', 'multiDrawElementsWEBGL'].forEach((n) => wrap(n, () => D.draws++));
        wrap('createTexture', () => D.textures++);
        wrap('createFramebuffer', () => D.fbos++);
        wrap('getExtension', (n) => D.ext.push(n));
      }
    } catch (e) {}
    return ctx;
  };
  const raf = window.requestAnimationFrame; let last = 0;
  window.requestAnimationFrame = function (cb) {
    return raf.call(window, function (t) { const D = window.__dea; D.frames++; const d = D.draws - last; last = D.draws; if (D.dpf.length < 600) D.dpf.push(d); cb(t); });
  };
}

// Sample computed styles of visible elements, plus :root custom properties. Runs in page.
function sampleStyles(limit) {
  const P = ['color', 'background-color', 'border-top-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing',
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-bottom', 'gap', 'row-gap', 'column-gap',
    'border-top-left-radius', 'box-shadow', 'text-shadow', 'filter', 'backdrop-filter', 'transition-duration', 'transition-timing-function',
    'animation-duration', 'animation-timing-function', 'opacity', 'height', 'border-top-width', 'text-transform', 'max-width'];
  const out = [];
  const els = document.querySelectorAll('body *');
  for (const el of els) {
    if (out.length >= limit) break;
    if (/^(SCRIPT|STYLE|NOSCRIPT|META|LINK|TEMPLATE|PATH|DEFS|G)$/i.test(el.tagName)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
    const o = { tag: el.tagName.toLowerCase(), text: hasText ? 1 : 0, w: Math.round(r.width), h: Math.round(r.height) };
    for (const p of P) o[p] = cs.getPropertyValue(p);
    out.push(o);
  }
  const vars = {};
  const rs = getComputedStyle(document.documentElement);
  for (const sheet of document.styleSheets) {
    let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
    for (const rule of rules || []) {
      if (rule.style && /^(:root|html|body)$/.test((rule.selectorText || '').trim())) for (const n of rule.style) if (n.startsWith('--')) vars[n] = rs.getPropertyValue(n).trim() || rule.style.getPropertyValue(n).trim();
    }
  }
  const media = new Set();
  for (const sheet of document.styleSheets) { let rules; try { rules = sheet.cssRules; } catch (e) { continue; } for (const rule of rules || []) if (rule.media) media.add(rule.media.mediaText); }
  return { elements: out, rootVars: vars, media: [...media].slice(0, 100) };
}

function domOutline(maxDepth) {
  const lines = [];
  (function walk(el, d) {
    if (d > maxDepth || lines.length > 1500) return;
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 4).join('.') : '';
    lines.push('  '.repeat(d) + el.tagName.toLowerCase() + id + cls + (el.children.length ? ` (${el.children.length})` : ''));
    for (const c of el.children) if (!/^(SCRIPT|STYLE|svg|path)$/i.test(c.tagName)) walk(c, d + 1);
  })(document.body, 0);
  return lines.join('\n');
}

function pageTag(u, origin) {
  const x = new URL(u);
  const host = x.origin === origin ? '' : x.hostname.replace(/\W+/g, '_') + '_';
  const hash = /^#\//.test(x.hash) ? '_hash_' + x.hash.slice(2).replace(/[^\w-]+/g, '_') : '';
  // Both-forms queue: deep (query/hash) and slashless variants of one path
  // must not overwrite each other's runtime report / raw HTML.
  let form = '';
  if (x.search || (x.hash && !hash)) {
    let h = 0; const s = x.search + x.hash;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    form = '_deep_' + h.toString(36);
  } else if (x.pathname !== '/' && !x.pathname.endsWith('/') && !/\.[a-z0-9]+$/i.test(x.pathname)) form = '_slashless';
  return host + ((x.pathname.replace(/^\/|\/$/g, '').replace(/[^\w-]+/g, '_')) || 'home') + hash + form;
}

const CHALLENGE = /(just a moment|attention required|verify you are human|checking your browser|are you a robot|access denied|captcha|ddos protection|security check)/i;
const CHALLENGE_DOM = 'iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],#challenge-form,#cf-challenge-running,.cf-turnstile,#px-captcha,[id^="sec-if-cpt"]';

// Close cookie/consent banners. Prefer reject/necessary-only/close; accept only if nothing else exists. Never fills forms.
async function dismissBanners(page) {
  return page.evaluate(() => {
    const prefer = [/^(reject|decline|deny)( all)?$/i, /(only )?(necessary|essential)( cookies)?( only)?$/i, /^(close|dismiss|no,? thanks|got it|ok(ay)?)$/i, /^(accept|agree|allow)( all)?( cookies)?$/i, /^i (accept|agree)$/i];
    const scopes = [...document.querySelectorAll('[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[aria-label*=cookie i],[id*=onetrust],[id*=didomi],#CybotCookiebotDialog,[class*=gdpr i],[role=dialog]')];
    if (!scopes.length) return '';
    for (const re of prefer) for (const sc of scopes) for (const b of sc.querySelectorAll('button,[role=button],a')) {
      const t = (b.innerText || b.getAttribute('aria-label') || '').trim();
      if (t && t.length < 40 && re.test(t) && b.type !== 'submit') { b.click(); return t; }
    }
    return '';
  }).catch(() => '');
}

// Hover links and buttons so hover-prefetched routes and chunks load. No clicks.
async function hoverAround(page, n, delayMs = 120) {
  const boxes = await page.evaluate((n) => [...document.querySelectorAll('a[href],button,[role=button],nav *')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 4 && r.height > 4 && r.top >= 0 && r.top < innerHeight).slice(0, n).map((r) => [r.x + r.width / 2, r.y + r.height / 2]), n).catch(() => []);
  for (const [x, y] of boxes) { await page.mouse.move(x, y, { steps: 2 }).catch(() => {}); await new Promise((r) => setTimeout(r, delayMs)); }
}


// Click allowlist-only disclosure/tab/accordion/menu controls so lazy panels and chunks load.
// Descriptors are gathered in-page; the decision is the pure, tested isSafeClick. If a click
// navigates anyway, go back. Every click is recorded in the manifest.
const CLICK_SELECTOR = 'summary,[role="tab"],[aria-expanded],[aria-haspopup],button';
async function safeClickAround(page, max, waitMs = 450) {
  const descriptors = await page.evaluate((sel) => [...document.querySelectorAll(sel)].map((e, i) => {
    const r = e.getBoundingClientRect();
    return { i, tag: e.tagName.toLowerCase(), type: e.getAttribute('type') || '', role: e.getAttribute('role') || '',
      text: (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 80),
      ariaExpanded: e.getAttribute('aria-expanded'), ariaHasPopup: e.getAttribute('aria-haspopup'),
      ariaControls: e.getAttribute('aria-controls') || '', href: e.getAttribute('href') || '',
      inForm: !!e.closest('form'), disabled: !!e.disabled, visible: r.width > 0 && r.height > 0 };
  }), CLICK_SELECTOR).catch(() => []);
  const clicked = [];
  for (const d of descriptors.filter(isSafeClick).slice(0, max)) {
    const before = page.url();
    const ok = await page.evaluate((sel, i) => { const e = document.querySelectorAll(sel)[i]; if (!e) return false; e.scrollIntoView({ block: 'center' }); e.click(); return true; }, CLICK_SELECTOR, d.i).catch(() => false);
    if (!ok) continue;
    await new Promise((r) => setTimeout(r, waitMs));
    if (page.url() !== before) await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    clicked.push({ text: d.text, tag: d.tag, role: d.role || undefined });
  }
  return clicked;
}

// Rendered DOM including open shadow roots, plus same-origin iframe documents.
function deepSnapshot() {
  const comps = new Set(); let shadows = 0;
  const ser = (root) => { let html = ''; for (const n of root.childNodes) { if (n.nodeType === 1) { const el = n; if (el.tagName.includes('-')) comps.add(el.tagName.toLowerCase()); const open = el.outerHTML.slice(0, el.outerHTML.indexOf('>') + 1); let inner = ''; if (el.shadowRoot) { shadows++; inner += '<template shadowrootmode="open">' + ser(el.shadowRoot) + '</template>'; } inner += ser(el); html += /^(SCRIPT|STYLE)$/.test(el.tagName) ? el.outerHTML : open + inner + (/^(IMG|BR|HR|INPUT|META|LINK|SOURCE)$/.test(el.tagName) ? '' : `</${el.tagName.toLowerCase()}>`); } else if (n.nodeType === 3) html += n.textContent.replace(/</g, '&lt;'); } return html; };
  let shadowHtml = ''; try { shadowHtml = ser(document.documentElement); } catch (e) {}
  const frames = [...document.querySelectorAll('iframe')].map((f) => { let same = ''; try { same = f.contentDocument ? f.contentDocument.documentElement.outerHTML.slice(0, 2e6) : ''; } catch (e) {} return { src: f.src, title: f.title, sameOriginHtml: same }; });
  return { shadows, components: [...comps].slice(0, 200), shadowHtml: shadows ? shadowHtml : '', frames };
}

export async function collect(cfg, out, opts = {}) {
  const origin = new URL(cfg.url).origin;
  const deadline = Date.now() + (cfg.timeBudgetMin || 60) * 60000;
  const prev = opts.resume || opts.har ? readJSON(path.join(out, 'source', 'manifest.json')) : null;
  const manifest = prev || { origin, url: cfg.url, collectedAt: new Date().toISOString(), pages: {}, files: {}, skipped: [], thirdParty: [], blocked: [], pending: [] };
  manifest.blocked ||= []; manifest.pending = []; manifest.runtimeRequests ||= []; manifest.loaderStalls ||= [];
  const save = () => writeJSON(path.join(out, 'source', 'manifest.json'), manifest);
  const browser = await puppeteer.launch({
    headless: 'shell',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage',
      // WebGPU on a GPU-less runner: try Dawn's SwiftShader (Vulkan) adapter. If none appears, WGSL is still extracted statically.
      '--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-vulkan-surface'],
  });
  // Exact given URL first (path+query+hash); explicit pages override (issue #24).
  const queue = collectQueue(cfg, (prev && prev.pendingNext) || []).map((url) => ({ url, depth: 0 }));
  const queued = new Set(queue.map((q) => q.url));
  const seen = new Set(opts.har ? [] : Object.keys(manifest.pages));
  let discovered = 0;
  // robots.txt respected in live mode (HAR replay makes no live requests).
  let robots = [];
  if (!opts.har && cfg.robots !== false) {
    try { const r = await fetch(origin + '/robots.txt', { headers: { 'user-agent': 'Mozilla/5.0 (DEA private study)' } }); if (r.ok) robots = parseRobots(await r.text()); } catch (e) {}
  }
  const maxDepth = cfg.crawlDepth ?? 3;
  const rootUrl = queue[0]?.url;
  let siteClass = null; // set after first root load; null = uncertain = full
  const forceFull = cfg.collectFastPath === false || process.env.DEA_FORCE_FULL_COLLECT === '1';
  const maxPages = cfg.maxPages || 12;
  try {
    for (let qi = 0; qi < queue.length; qi++) {
      const { url: pageUrl, depth } = queue[qi];
      if (qi > 0 && !opts.har) await new Promise((r) => setTimeout(r, siteClass?.simple ? Math.min(cfg.crawlDelayMs ?? 400, 150) : (cfg.crawlDelayMs ?? 400))); // polite rate limit
      if (seen.has(pageUrl)) continue;
      if (seen.size >= maxPages || Date.now() > deadline) { manifest.pending.push(pageUrl); continue; }
      seen.add(pageUrl);
      if (BLOCKED_PATH.test(new URL(pageUrl).pathname)) { manifest.skipped.push({ url: pageUrl, why: 'blocked path (auth/account/admin)' }); continue; }
      if (!robotsAllows(robots, new URL(pageUrl).pathname)) { manifest.skipped.push({ url: pageUrl, why: 'robots.txt disallow' }); continue; }
      const tag = pageTag(pageUrl, origin);
      const vpEntries = Object.entries(cfg.viewports);
      // Simple site: root gets desktop+mobile, routes desktop only.
      const viewEntries = siteClass?.simple && pageUrl !== rootUrl ? vpEntries.slice(0, 1) : vpEntries;
      for (const [vpName, vp] of viewEntries) {
        const isRoot = pageUrl === rootUrl;
        let plan = planForView({ simple: !!siteClass?.simple, isRoot, cfg });
        log(`collect ${pageUrl} @ ${vpName}`);
        const page = await browser.newPage();
        try {
        if (opts.har) { await page.setRequestInterception(true); page.on('request', replayHandler(opts.har)); }
        const reqs = [], consoleMsgs = [], pending = [], rawHtmlUrls = new Set();
        const filesBeforeView = new Set(Object.keys(manifest.files));
        const t0 = Date.now();
        let docStatus = 0, docHeaders = {};
        page.on('console', (m) => consoleMsgs.length < 400 && consoleMsgs.push(m.type() + ': ' + m.text().slice(0, 300)));
        page.on('pageerror', (e) => consoleMsgs.push('pageerror: ' + String(e.message).slice(0, 300)));
        page.on('requestfailed', (r) => { const u = r.url(); reqs.push({ t: Date.now() - t0, status: 0, type: r.resourceType(), method: r.method(), len: 0, ct: '', url: u.slice(0, 500), error: r.failure()?.errorText || 'failed' }); });
        // Worker network: page response events miss worker dynamic imports
        // (draco/glyph libs), which is exactly how a decoded game hung on its
        // loader while DEA said done. CDP auto-attach captures worker targets.
        try {
          const cdp = await page.target().createCDPSession();
          cdp.on('Target.attachedToTarget', async (ev) => {
            try {
              const sid = ev.sessionId;
              await cdp.send('Network.enable', {}, sid).catch(() => {});
              await cdp.send('Runtime.enable', {}, sid).catch(() => {});
            } catch (e) {}
          });
          cdp.on('Network.responseReceived', (ev) => {
            if (!ev.sessionId) return; // main page handled by page.on('response')
            const r = ev.response;
            reqs.push({ t: Date.now() - t0, status: r.status, type: ev.type?.toLowerCase() || 'other', method: 'GET', len: 0, ct: (r.mimeType || '').slice(0, 50), url: r.url.slice(0, 500), worker: true });
          });
          cdp.on('Network.loadingFailed', (ev) => {
            if (!ev.sessionId || ev.canceled) return;
            reqs.push({ t: Date.now() - t0, status: 0, type: ev.type?.toLowerCase() || 'other', method: 'GET', len: 0, ct: '', url: '', error: ev.errorText || 'failed', worker: true });
          });
          await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
        } catch (e) {}
        page.on('response', (r) => {
          const req = r.request(); const u = r.url(); const h = r.headers(); const type = req.resourceType();
          const ct = h['content-type'] || '';
          const chain = req.redirectChain().map((x) => x.url().slice(0, 500));
          reqs.push({ t: Date.now() - t0, status: r.status(), type, method: req.method(), len: +(h['content-length'] || 0), ct: ct.slice(0, 50), url: u.slice(0, 500), ...(chain.length ? { chain } : {}), ...(rawHtmlUrls.has(u) ? { raw: true } : {}) });
          if (req.method() === 'GET' && r.status() === 206 && /^https?:/.test(u)) { manifest.later ||= []; if (!manifest.later.includes(u)) manifest.later.push(u); return; } // range piece: the assets stage fetches it whole
          if (req.method() !== 'GET' || !/^https?:/.test(u) || r.status() < 200 || r.status() >= 300) return;
          if (type === 'document' && req.frame() === page.mainFrame() && !docStatus) { docStatus = r.status(); docHeaders = h; }
          if (manifest.files[u] || rawHtmlUrls.has(u)) return; // raw-HTML re-fetch is the page, not a shipped file (it collided with <route>/index.html in build)
          if (SKIP_HOSTS.test(new URL(u).hostname) || isChallengeAsset(u, origin)) { if (!manifest.thirdParty.includes(u)) manifest.thirdParty.push(u); return; }
          const code = (KEEP_TYPES.has(type) && KEEP_CT.test(ct)) || type === 'script' || type === 'stylesheet' || /\.(m?js|css|wasm|map|glsl|frag|vert|wgsl)(\?|$)/i.test(u);
          // Same-origin iframe documents are part of the app: without saving
          // them the decoded copy 404s the frame (fixture-proved).
          const frameDoc = type === 'document' && req.frame() !== page.mainFrame() && new URL(u).origin === origin;
          // Assets (images, fonts, media, models, binary fetches) are kept too, so the output can be built and deployed as a working copy.
          const asset = frameDoc || (!code && cfg.assets !== false && ASSET_TYPES.has(type));
          if ((!code && !asset) || (type === 'document' && !frameDoc)) return;
          if (+(h['content-length'] || 0) > cfg.maxAssetMB * 1e6) { manifest.skipped.push({ url: u, why: 'too big' }); return; }
          pending.push(r.buffer().then((buf) => {
            if (manifest.files[u] || buf.length > cfg.maxAssetMB * 1e6) return;
            if (asset) { const total = Object.values(manifest.files).reduce((a, f) => a + f.bytes, 0); if (total + buf.length > (cfg.maxTotalAssetMB ?? 500) * 1e6) { manifest.skipped.push({ url: u, why: 'total size cap' }); return; } }
            const rel = path.join('source', 'shipped', urlToRel(u));
            write(path.join(out, rel), buf);
            manifest.files[u] = { path: rel, type, ct, bytes: buf.length, sourcemapHeader: h['sourcemap'] || h['x-sourcemap'] || '', firstParty: new URL(u).origin === origin || new URL(u).hostname.endsWith('.' + new URL(origin).hostname.replace(/^www\./, '')), ...(asset ? { asset: true } : {}) };
          }).catch(() => { if (asset) { manifest.later ||= []; if (!manifest.later.includes(u)) manifest.later.push(u); } })); // Chrome keeps no body for streamed media: the assets stage fetches it
        });
        await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: vp.deviceScaleFactor || 1, isMobile: !!vp.isMobile, hasTouch: !!vp.hasTouch });
        if (vp.isMobile) await page.setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36');
        await page.evaluateOnNewDocument(instrument);
        let gotoErr = '';
        // Fast path: domcontentloaded + quiet-wait (no new requests 1.5s),
        // total load wait capped ~12s. networkidle2 burned its full 90s
        // timeout per view on analytics/chat/websocket pages. settleMs is
        // the minimum post-load wait, inside the cap; hover/scroll/safe-
        // click/start-probe afterwards keep recording late requests.
        const loadT0 = Date.now();
        const loadCapMs = cfg.loadCapMs ?? 12000;
        // Issue #33: transient connection failure (origin unreachable /
        // throttling the runner) retries with backoff; a dead blank page
        // bails the view fast instead of settling/probing/fetching a corpse
        // for minutes. A slow page with document/DOM alive never retries.
        const maxNavAttempts = 1 + (cfg.navRetries ?? 2);
        let navAttempts = 0, navDead = false;
        const dir = path.join(out, 'runtime', tag, vpName);
        mkdir(dir);
        for (;;) {
          navAttempts++;
          gotoErr = '';
          await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: loadCapMs }).catch((e) => (gotoErr = e.message));
          if (!gotoErr || opts.har) break;
          const dom = await page.evaluate(() => ({ bodyTextLength: (document.body?.innerText || '').length, elements: document.querySelectorAll('*').length, canvases: document.querySelectorAll('canvas').length })).catch(() => ({ bodyTextLength: 0, elements: 0, canvases: 0 }));
          const decision = navDecision({ gotoErr, docStatus, dom, attempt: navAttempts, maxAttempts: maxNavAttempts });
          if (decision === 'proceed') break;
          if (decision === 'bail') { navDead = true; break; }
          const backoff = (cfg.navRetryDelayMs ?? 2000) * 2 ** (navAttempts - 1);
          log(`navigation failed (${gotoErr.slice(0, 120)}); retry ${navAttempts}/${maxNavAttempts - 1} in ${backoff}ms: ${pageUrl} @ ${vpName}`);
          await new Promise((r) => setTimeout(r, backoff));
        }
        if (navDead) {
          await Promise.allSettled(pending);
          (manifest.errors ||= []).push({ url: pageUrl, viewport: vpName, error: `navigation failed after ${navAttempts} attempt(s): ${gotoErr}`.slice(0, 300) });
          for (const r of reqs) manifest.runtimeRequests.push({ ...r, page: pageUrl, viewport: vpName });
          writeJSON(path.join(dir, 'report.json'), { url: pageUrl, viewport: vpName, navDead: true, navAttempts, elapsed: Date.now() - t0, gotoErr, responses: reqs, console: consoleMsgs });
          log(`navigation dead, bailing view fast: ${pageUrl} @ ${vpName} (${gotoErr.slice(0, 120)})`);
          continue;
        }
        const checkWall = () => page.evaluate((sel, reSrc) => { const re = new RegExp(reSrc, 'i'); const t = document.title + ' ' + (document.body?.innerText || '').slice(0, 600); return !!document.querySelector(sel) || (re.test(t) && (document.body?.innerText || '').length < 3000) ? (document.title || 'challenge') : ''; }, CHALLENGE_DOM, CHALLENGE.source).catch(() => '');
        // Challenge wall: detect early and bail the view — never hover, scroll,
        // safe-click or start-probe a bot check, never publish its scripts.
        await new Promise((r) => setTimeout(r, 600));
        let wall = await checkWall();
        let loadWait = { waitedMs: Date.now() - loadT0, quiet: false };
        if (!wall) {
          loadWait = await waitForQuiet({ count: () => reqs.length, quietMs: cfg.quietMs ?? 1500,
            capMs: Math.max(0, loadCapMs - (Date.now() - loadT0)), minMs: Math.min(siteClass ? plan.settleMs : Math.min(cfg.settleMs ?? 0, 2500), loadCapMs) });
          wall = await checkWall();
        }
        if (wall) { log(`blocked by site protection: ${pageUrl} (${wall})`); manifest.blocked.push({ url: pageUrl, viewport: vpName, title: wall }); }
        if (!siteClass && isRoot && vpName === vpEntries[0][0]) {
          const signals = await page.evaluate((blocked) => {
            const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const canvases = [...document.querySelectorAll('canvas')];
            const coverage = canvases.reduce((m, c) => { const r = c.getBoundingClientRect(); return Math.max(m, (r.width * r.height) / Math.max(1, innerWidth * innerHeight)); }, 0);
            const startRe = /^(begin|start|play|enter|launch)[!.]?$/i;
            const hasDomStart = [...document.querySelectorAll('button,a,[role=button]')].some((e) => vis(e) && !e.closest('form') && startRe.test((e.innerText || e.getAttribute('aria-label') || '').trim()));
            const spinner = !!document.querySelector('[class*=spinner i],[class*=loader i],[class*=loading i],[role=progressbar]');
            const D = window.__dea || {};
            return { bodyTextLength: (document.body?.innerText || '').length, elements: document.querySelectorAll('*').length,
              visibleLinks: [...document.querySelectorAll('a[href]')].filter(vis).length,
              visibleControls: [...document.querySelectorAll('button,[role=button],input,select,summary')].filter(vis).length,
              scrollRatio: document.documentElement.scrollHeight / Math.max(1, innerHeight),
              canvases: canvases.length, canvasCoverage: coverage,
              webglContexts: (D.contexts || []).filter((c) => /webgl/i.test(c.type || '')).length,
              webgpu: !!(D.gpu && D.gpu.requested), draws: D.draws || 0, offscreen: D.offscreen || 0,
              wasm: (D.wasm || []).length, workers: (D.workers || []).length + (D.sharedWorkers || []).length,
              hasDomStart, spinner, blocked };
          }, !!wall).catch((e) => ({ error: String(e.message || e) }));
          siteClass = forceFull ? { simple: false, reasons: ['forced full collect'] } : classifySimpleSite(signals);
          manifest.collectPlan = { simple: siteClass.simple, reasons: siteClass.reasons, signals,
            routeCap: siteClass.simple ? SIMPLE_ROUTE_CAP : (cfg.discover ?? 0), views: 0 };
          log(`collect plan: ${siteClass.simple ? 'SIMPLE fast path' : 'full careful'} — ${siteClass.reasons.join('; ')}`);
          plan = planForView({ simple: siteClass.simple, isRoot, cfg });
          // Uncertain/complex: top the provisional settle up to the full cfg
          // settle so game/loader capture is unchanged.
          if (!siteClass.simple && (cfg.settleMs ?? 0) > 2500) {
            const remain = (cfg.settleMs ?? 0) - (Date.now() - loadT0);
            if (remain > 0) await waitForQuiet({ count: () => reqs.length, quietMs: cfg.quietMs ?? 1500, capMs: Math.min(remain + 1500, loadCapMs), minMs: remain });
          }
        }
        if (manifest.collectPlan) manifest.collectPlan.views++;
        if (wall) {
          await Promise.allSettled(pending);
          // Purge everything this walled view captured: wall furniture is not
          // the app and must not be published as shipped files.
          for (const u of Object.keys(manifest.files)) {
            if (filesBeforeView.has(u)) continue;
            const rel = manifest.files[u].path;
            delete manifest.files[u];
            if (!Object.values(manifest.files).some((f) => f.path === rel)) fs.rmSync(path.join(out, rel), { force: true });
          }
          for (const r of reqs) manifest.runtimeRequests.push({ ...r, page: pageUrl, viewport: vpName });
          writeJSON(path.join(dir, 'report.json'), { url: pageUrl, viewport: vpName, blocked: wall, elapsed: Date.now() - t0, gotoErr, loadWait, responses: reqs, console: consoleMsgs });
          log(`challenge wall: bailing view ${pageUrl} @ ${vpName} (no probe, nothing published from it)`);
          continue;
        }
        const banner = await dismissBanners(page);
        if (banner) { (manifest.banners ||= []).push({ url: pageUrl, pressed: banner }); await new Promise((r) => setTimeout(r, 600)); }
        await hoverAround(page, plan.hover1, plan.hoverDelayMs);
        // Raw HTML as served (re-fetch is a plain GET of the same public URL).
        if (vpName === Object.keys(cfg.viewports)[0] && !opts.har) {
          try {
            rawHtmlUrls.add(pageUrl);
            // Node-side fetch, generous bound: huge single-file documents
            // (issue #41, 82MB UTF-16) killed the old 15s in-page fetch and
            // the page was discarded. Still bounded (issue #33 dead origin).
            let raw, orig = null;
            try { const full = await fetchRawHtmlFull(pageUrl, { timeoutMs: cfg.rawHtmlTimeoutMs ?? 180000 }); raw = full.text; if (full.encoding !== 'utf-8') orig = full; }
            catch (e) { consoleMsgs.push('raw html fetch failed, using rendered DOM: ' + e.message); raw = await page.content(); }
            const rel = path.join('source', 'pages', tag + '.html');
            write(path.join(out, rel), raw);
            let origPath;
            if (orig) { origPath = rel + '.orig'; write(path.join(out, origPath), orig.bytes); }
            if (!opts.har) manifest.pages[pageUrl] = { tag, path: rel, ...(origPath ? { origPath, encoding: orig.encoding } : {}), status: docStatus, headers: docHeaders };
          } catch (e) { consoleMsgs.push('raw html fetch failed: ' + e.message); }
        }
        await page.screenshot({ path: path.join(dir, '00_loaded.png') }).catch(() => {});
        const afterLoad = await page.evaluate(() => ({ frames: __dea.frames, draws: __dea.draws, programs: __dea.programs })).catch(() => ({}));
        const styles = await page.evaluate(sampleStyles, plan.styleSample).catch((e) => ({ error: e.message, elements: [] }));
        const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
        for (let i = 0; i < plan.scrollSteps; i++) {
          await page.mouse.move(vp.width * 0.4 + i * 10, vp.height * 0.5, { steps: 5 }).catch(() => {});
          await page.mouse.wheel({ deltaY: Math.round(vp.height * 0.8) }).catch(() => {});
          await new Promise((r) => setTimeout(r, plan.scrollWaitMs));
          if (plan.scrollShots && i % 2 === 1) await page.screenshot({ path: path.join(dir, `${String(i + 1).padStart(2, '0')}_scroll.png`) }).catch(() => {});
        }
        // Back to top then bottom once more, to trigger lazy sections and chunks.
        await page.evaluate(async (ms) => { for (const y of [0, document.documentElement.scrollHeight]) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, ms)); } }, plan.bottomWaitMs).catch(() => {});
        await hoverAround(page, plan.hover2, plan.hoverDelayMs);
        if (cfg.safeClicks !== false && vpName === Object.keys(cfg.viewports)[0]) {
          const clicked = await safeClickAround(page, plan.safeClickMax, plan.safeClickWaitMs);
          if (clicked.length) (manifest.safeClicks ||= []).push({ url: pageUrl, clicked });
          await new Promise((r) => setTimeout(r, 600));
        }
        // Start screen: press Begin/Start/Play (DOM or canvas-drawn) so the
        // second-stage loader's geometries/workers are requested and captured.
        // First viewport only; plain pages without canvas/start control skip.
        if (cfg.startScreen !== false && !siteClass?.simple && vpName === Object.keys(cfg.viewports)[0]) {
          const rec = await interactStartScreen(page, { width: vp.width, height: vp.height, reqCount: () => reqs.length,
            budgetMs: cfg.startBudgetMs ?? 120000, quietMs: cfg.startQuietMs ?? 6000, probeWaitMs: cfg.startProbeWaitMs ?? 3000, secondStageMs: cfg.secondStageMs ?? 90000, log });
          if (rec.attempted) {
            (manifest.startInteractions ||= []).push({ url: pageUrl, ...rec });
            log(`start-screen ${pageUrl}: ${rec.clicked.length} press(es), ${rec.newRequests} second-stage request(s), reached=${rec.reached}${rec.autoStart?.candidate ? ', auto-start candidate (asset closure decides)' : ''}`);
            await page.screenshot({ path: path.join(dir, '99_after_start.png') }).catch(() => {});
          }
        }
        const rendered = await page.content().catch(() => '');
        write(path.join(dir, 'rendered.html'), rendered);
        const deep = await page.evaluate(deepSnapshot).catch(() => ({ shadows: 0, components: [], frames: [] }));
        if (deep.shadowHtml) write(path.join(dir, 'rendered_with_shadow.html'), deep.shadowHtml);
        deep.frames.forEach((f, i) => { if (f.sameOriginHtml) write(path.join(dir, `iframe_${i}.html`), f.sameOriginHtml); delete f.sameOriginHtml; });
        delete deep.shadowHtml;
        const outline = await page.evaluate(domOutline, 12).catch(() => '');
        write(path.join(dir, 'dom_outline.txt'), outline);
        const gl = await page.evaluate(() => { const D = __dea; return { contexts: D.contexts, programs: D.programs, shaderCount: D.shaders.length, draws: D.draws, frames: D.frames, dpfTail: D.dpf.slice(-60), textures: D.textures, fbos: D.fbos, ext: [...new Set(D.ext)], canvas2d: D.canvas2d }; }).catch(() => ({}));
        const shaders = await page.evaluate(() => __dea.shaders).catch(() => []);
        const shaderPrograms = await page.evaluate(() => __dea.shaderPrograms || []).catch(() => []);
        const tech = await page.evaluate(async () => {
          const D = __dea; const gpuSnap = JSON.parse(JSON.stringify(D.gpu)); let gpuProbe = 'navigator.gpu missing';
          if (navigator.gpu) { try { const a = await navigator.gpu.requestAdapter(); gpuProbe = a ? 'adapter available' : 'no adapter'; } catch (e) { gpuProbe = 'error: ' + e.message; } }
          let swRegs = []; try { swRegs = (await navigator.serviceWorker?.getRegistrations() || []).map((r) => ({ scope: r.scope, script: r.active?.scriptURL || r.installing?.scriptURL || '' })); } catch (e) {}
          return { c2d: D.c2d, offscreen: D.offscreen, workers: D.workers, sharedWorkers: D.sharedWorkers, serviceWorkers: D.serviceWorkers, serviceWorkerRegs: swRegs, worklets: D.worklets, audio: D.audio, wasm: D.wasm, gpu: { ...gpuSnap, wgsl: gpuSnap.wgsl.length }, gpuProbe, wgsl: gpuSnap.wgsl };
        }).catch((e) => ({ error: e.message }));
        tech.cdpWorkers = page.workers().map((w) => w.url().slice(0, 400));
        tech.shadowRoots = deep.shadows; tech.customElements = deep.components; tech.iframes = deep.frames;
        const dom = await page.evaluate(() => ({
          title: document.title, lang: document.documentElement.lang, htmlClass: String(document.documentElement.className).slice(0, 300),
          canvas: [...document.querySelectorAll('canvas')].map((c) => ({ id: c.id, w: c.width, h: c.height, cssW: c.clientWidth, cssH: c.clientHeight })),
          videos: document.querySelectorAll('video').length, images: document.images.length, iframes: [...document.querySelectorAll('iframe')].map((f) => f.src).slice(0, 20),
          scrollY: window.scrollY, elements: document.querySelectorAll('*').length,
          globals: Object.keys(window).filter((k) => /^(__NEXT|__NUXT|__next|next|React|__REACT|Vue|__VUE|Svelte|__svelte|__sveltekit|Webflow|wixBiSession|__framer|Framer|Shopify|gsap|THREE|__THREE__|Lenis|lenis|barba|Alpine|jQuery|\$nuxt|__remixContext|__gatsby|ng|Ember|Astro|webpackChunk|__webpack|__vite|__qwik|Squarespace|Static|wpApiSettings)/.test(k)).slice(0, 60),
          root: { nextData: !!document.getElementById('__NEXT_DATA__'), nuxt: !!document.getElementById('__nuxt') || !!document.getElementById('__NUXT_DATA__'), astroIsland: document.querySelectorAll('astro-island').length, reactRoot: !!document.querySelector('[data-reactroot],#root,#__next'), framer: !!document.querySelector('[data-framer-name],#__framer-badge-container,[data-framer-component-type]'), webflow: !!document.documentElement.getAttribute('data-wf-site'), wix: !!document.querySelector('[data-mesh-id],#SITE_CONTAINER'), svelte: !!document.querySelector('[class*="svelte-"]'), vue: !!document.querySelector('[data-v-app],[data-server-rendered]') || [...document.querySelectorAll('*')].slice(0, 400).some((e) => [...e.attributes].some((a) => a.name.startsWith('data-v-'))) },
          generator: document.querySelector('meta[name=generator]')?.content || '',
          links: [...document.querySelectorAll('a[href]')].map((a) => a.href).filter((h) => h.startsWith(location.origin)).slice(0, 300),
        })).catch((e) => ({ error: e.message, links: [] }));
        const perf = await page.evaluate(() => ({ nav: performance.getEntriesByType('navigation').map((n) => ({ dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), transfer: n.transferSize }))[0], res: performance.getEntriesByType('resource').map((e) => ({ n: e.name.slice(0, 300), it: e.initiatorType, sz: e.transferSize, dec: e.decodedBodySize, st: Math.round(e.startTime), dur: Math.round(e.duration) })) })).catch(() => ({}));
        await Promise.allSettled(pending);
        // SwiftShader WebGL2 probe + loader-stall verdict (messenger class:
        // loader spins forever, no canvas, dynamic import 404 in a worker).
        const webgl2 = await page.evaluate(() => { try { const c = document.createElement('canvas'); const g = c.getContext('webgl2'); if (!g) return { available: false }; const d = g.getExtension('WEBGL_debug_renderer_info'); return { available: true, renderer: d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER), version: g.getParameter(g.VERSION) }; } catch (e) { return { available: false, error: String(e) }; } }).catch(() => ({ available: false }));
        const webgl2Verdict = classifyWebGL2(webgl2);
        manifest.webgl2 = { ...webgl2, ...webgl2Verdict };
        const endSnap = await page.evaluate(() => ({ frames: __dea.frames, draws: __dea.draws, canvases: document.querySelectorAll('canvas').length, bodyTextLength: (document.body?.innerText || '').length })).catch(() => ({}));
        const snapshots = [
          { t: 0, requests: Math.min(reqs.length, 1), frames: afterLoad.frames || 0, draws: afterLoad.draws || 0, canvases: 0 },
          { t: Date.now() - t0, requests: reqs.length, frames: endSnap.frames || 0, draws: endSnap.draws || 0, canvases: endSnap.canvases || 0 },
        ];
        const stall = detectLoaderStall({ snapshots, consoleErrors: consoleMsgs, failedRequests: reqs.filter((r) => r.error || r.status >= 400), webglExpected: (gl.contexts || []).length > 0 || /webgl/i.test(JSON.stringify(dom.globals || [])), bodyTextLength: endSnap.bodyTextLength || 0 });
        if (stall.stalled) { manifest.loaderStalls.push({ url: pageUrl, viewport: vpName, reasons: stall.reasons }); log(`loader stall ${pageUrl} @ ${vpName}: ${stall.reasons.join('; ')}`); }
        for (const r of reqs) manifest.runtimeRequests.push({ ...r, page: pageUrl, viewport: vpName });
        writeJSON(path.join(dir, 'report.json'), { url: pageUrl, viewport: vpName, vp, collectPlan: manifest.collectPlan ? { simple: manifest.collectPlan.simple, reasons: manifest.collectPlan.reasons } : null, elapsed: Date.now() - t0, gotoErr, navAttempts, loadWait, pageHeight, afterLoad, dom, gl, perf, responses: reqs, console: consoleMsgs, webgl2: manifest.webgl2, loaderStall: stall, snapshots });
        writeJSON(path.join(dir, 'styles.json'), styles);
        if (shaders.length) writeJSON(path.join(dir, 'compiled_shaders.json'), shaders);
        if (shaderPrograms.length) writeJSON(path.join(dir, 'shader_programs.json'), shaderPrograms);
        if (tech.wgsl && tech.wgsl.length) writeJSON(path.join(dir, 'wgsl_runtime.json'), tech.wgsl);
        delete tech.wgsl;
        writeJSON(path.join(dir, 'tech.json'), tech);
        // BFS crawl: discover same-origin pages from every visited page, capped by
        // cfg.discover (extra page count), crawlDepth, robots, and blocked paths.
        const discoverCap = siteClass?.simple ? Math.min(cfg.discover, SIMPLE_ROUTE_CAP) : cfg.discover;
        if (vpName === Object.keys(cfg.viewports)[0] && discoverCap > 0 && depth < maxDepth) {
          const cand = [...new Set((dom.links || []).map((h) => normalizePageUrl(h, origin)).filter(Boolean))]
            .filter((h) => !seen.has(h) && !queued.has(h) && !BLOCKED_PATH.test(new URL(h).pathname) && robotsAllows(robots, new URL(h).pathname));
          manifest.linksSeen = (manifest.linksSeen || 0) + cand.length;
          for (const h of cand) { if (discovered >= discoverCap) break; queue.push({ url: h, depth: depth + 1 }); queued.add(h); discovered++; }
        }
        } catch (e) {
          log(`collect error ${pageUrl} @ ${vpName}: ${e.message}`);
          (manifest.errors ||= []).push({ url: pageUrl, viewport: vpName, error: String(e.message).slice(0, 300) });
        } finally { await page.close().catch(() => {}); save(); }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  manifest.pendingNext = manifest.pending;
  save();
  const n = Object.keys(manifest.files).length;
  if (!Object.keys(manifest.pages).length) throw new Error('no page could be collected' + (manifest.blocked.length ? ' (blocked by site protection)' : ''));
  const probeFailures = startProbeFailures(manifest.startInteractions);
  const partial = manifest.blocked.length || manifest.pending.length || (manifest.errors || []).length || (manifest.loaderStalls || []).length || probeFailures.length;
  return { status: partial ? 'partial' : 'done', pages: Object.keys(manifest.pages).length, files: n, blocked: manifest.blocked.length, pending: manifest.pending.length,
    note: [manifest.blocked.length && `blocked by site protection on ${manifest.blocked.length} page view(s)`, manifest.pending.length && `${manifest.pending.length} page(s) left for --resume`, (manifest.errors || []).length && `${manifest.errors.length} page view error(s)`, (manifest.loaderStalls || []).length && `loader stall: ${manifest.loaderStalls.map((x) => x.reasons.join('; ')).join(' | ')}`, probeFailures.length && probeFailures.map((x) => x.reason).join(' | '), manifest.webgl2 && !manifest.webgl2.ok && manifest.webgl2.note].filter(Boolean).join('; ') };
}
