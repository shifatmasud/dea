// Shared helpers: config, paths, logging. No hardcoded site paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function slugOf(url) {
  const u = new URL(url);
  return u.hostname.replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
}

export const DEFAULTS = {
  pages: [],               // empty = exact given URL (path+query+hash); explicit paths override
  discover: 4,             // extra same-origin pages BFS-crawled from links on every page (0 = off)
  crawlDepth: 3,           // max link depth for discovered pages
  crawlDelayMs: 400,       // polite delay between page visits
  maxSafeClicks: 12,       // allowlist-only disclosure/tab/menu clicks per page (safeClicks:false disables)
  viewports: { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } },
  scrollSteps: 8,          // wheel steps per page (scroll depth)
  settleMs: 6000,          // wait after load
  startBudgetMs: 120000,   // press Begin/Start (DOM or canvas) until second-stage load begins (startScreen:false disables)
  secondStageMs: 90000,    // wait for second-stage loader to go quiet after start press
  maxAssetMB: 90,          // skip single shipped files bigger than this (Unity .data/.wasm class; under publish 95MB + GitHub 100MB)
  styleSample: 2500,       // elements sampled per page/viewport for tokens
};

// Per-site config: sites/<slug>.json in the engine repo, or --config <file>. All keys optional.
export function loadConfig(url, file) {
  const slug = slugOf(url);
  const cands = [file, path.join(ROOT, 'sites', slug + '.json')].filter(Boolean);
  let cfg = {};
  for (const c of cands) if (fs.existsSync(c)) { cfg = JSON.parse(fs.readFileSync(c, 'utf8')); break; }
  return { ...DEFAULTS, ...cfg, viewports: { ...DEFAULTS.viewports, ...(cfg.viewports || {}) }, url, slug };
}

export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
export const mkdir = (d) => fs.mkdirSync(d, { recursive: true });
export const writeJSON = (f, o) => { mkdir(path.dirname(f)); fs.writeFileSync(f, JSON.stringify(o, null, 1)); };
export const readJSON = (f, d = null) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
export function write(f, data) { mkdir(path.dirname(f)); fs.writeFileSync(f, data); }

// Map a URL to a safe relative file path: <host>/<path>, query hashed in.
export function urlToRel(u) {
  const x = new URL(u);
  let p = decodeURIComponent(x.pathname);
  if (p.endsWith('/')) p += 'index.html';
  p = p.split('/').filter((s) => s && s !== '..' && s !== '.').map((s) => s.replace(/[^\w.@+-]/g, '_').slice(0, 120)).join('/');
  if (x.search) {
    let h = 0; for (const c of x.search) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const ext = path.extname(p);
    p = p.slice(0, p.length - ext.length) + '__q' + h.toString(36) + ext;
  }
  return path.join(x.hostname, p || 'index.html');
}

// Paths DEA never visits: anything that smells like auth, accounts, carts or admin.
export const BLOCKED_PATH = /(log-?in|sign-?in|sign-?up|register|auth|oauth|account|admin|wp-admin|dashboard|checkout|cart|password|logout|session|api\/)/i;

export function stage(name) {
  return (fn) => async (ctx) => {
    const t = Date.now();
    log(`[${name}] start`);
    try {
      const r = await fn(ctx);
      log(`[${name}] done in ${((Date.now() - t) / 1000).toFixed(1)}s`);
      return { stage: name, ok: true, ...(r || {}) };
    } catch (e) {
      log(`[${name}] FAILED: ${e.stack || e}`);
      return { stage: name, ok: false, error: String(e.message || e) };
    }
  };
}
