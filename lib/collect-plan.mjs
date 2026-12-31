// Simple-site collect fast path. Classification is positive-evidence only:
// a site is "simple" only when it positively looks like a content website
// (real copy, links, controls, page scroll) AND carries no game/heavy
// signals. Anything uncertain defaults to the full careful collect.
//
// How DEA knows a game (existing evidence, reused here):
// - DOM Begin/Start/Play control (isStartControl, deny-list guarded)
// - fullscreen / letterboxed canvas with low text, links and scroll
// - WebGL contexts with no DOM canvas (shadow DOM / iframe canvas)
// - loader/spinner over a mostly-canvas page
// - WebGL/WebGPU draws, WASM, workers (heavy runtime)
// shouldProbeStartScreen encodes the start-screen half of that; this module
// adds the positive-website half and the per-view work plan.
import { shouldProbeStartScreen } from './discover.mjs';

export const SIMPLE_ROUTE_CAP = 3; // root + up to 3 same-origin routes

export function classifySimpleSite(s = {}) {
  const reasons = [];
  const probe = shouldProbeStartScreen({
    hasDomStart: !!s.hasDomStart, canvases: s.canvases || 0, contexts: s.webglContexts || 0,
    draws: s.draws || 0, offscreen: s.offscreen || 0, canvasCoverage: s.canvasCoverage || 0,
    spinner: !!s.spinner, textLength: s.bodyTextLength || 0, visibleLinks: s.visibleLinks || 0,
    visibleControls: s.visibleControls || 0, scrollRatio: s.scrollRatio ?? 1,
  });
  if (probe.probe) reasons.push('start-screen evidence: ' + probe.reason);
  if (s.hasDomStart) reasons.push('Begin/Start control present');
  if ((s.webglContexts || 0) > 0) reasons.push(`WebGL contexts (${s.webglContexts})${(s.canvases || 0) === 0 ? ' with no DOM canvas' : ''}`);
  if (s.webgpu) reasons.push('WebGPU requested');
  if ((s.draws || 0) > 0) reasons.push(`WebGL draws (${s.draws})`);
  if ((s.canvasCoverage || 0) >= 0.35) reasons.push(`canvas covers ${Math.round(s.canvasCoverage * 100)}% of viewport`);
  if ((s.wasm || 0) > 0) reasons.push(`WASM modules (${s.wasm})`);
  if ((s.workers || 0) > 0) reasons.push(`workers (${s.workers})`);
  if (s.spinner && (s.bodyTextLength || 0) <= 400) reasons.push('loader/spinner with little page text');
  if (s.blocked) reasons.push('blocked by site protection');
  // Positive website evidence: real copy + navigation + scrollable page.
  // An app shell / loader / game title screen fails this and stays full.
  const website = (s.bodyTextLength || 0) >= 400 && (s.elements || 0) >= 20 &&
    ((s.visibleLinks || 0) >= 3 || (s.visibleControls || 0) >= 3) && (s.scrollRatio ?? 1) > 1.05;
  if (!website) reasons.push(`no positive website evidence (text ${s.bodyTextLength || 0}, elements ${s.elements || 0}, links ${s.visibleLinks || 0}, controls ${s.visibleControls || 0}, scrollRatio ${(s.scrollRatio ?? 1).toFixed ? (s.scrollRatio ?? 1).toFixed(2) : s.scrollRatio})`);
  const simple = website && reasons.length === 0;
  return { simple, reasons: simple ? ['positive website evidence, no game/heavy signals'] : reasons, startProbe: probe };
}

// Per-view work plan. Simple views settle/hover/scroll/click less; full views
// keep cfg exactly. Explicit smaller cfg values always win (fixtures).
export function planForView({ simple, isRoot, cfg = {} }) {
  const settle = cfg.settleMs ?? 6000, scroll = cfg.scrollSteps ?? 8;
  const clicks = cfg.maxSafeClicks ?? 12, sample = cfg.styleSample ?? 2500;
  if (!simple) return { settleMs: settle, scrollSteps: scroll, hover1: 25, hover2: 15, hoverDelayMs: 120,
    safeClickMax: clicks, safeClickWaitMs: 450, bottomWaitMs: 700, scrollWaitMs: 900, styleSample: sample, scrollShots: true };
  return {
    settleMs: Math.min(settle, isRoot ? 2000 : 1200),
    scrollSteps: Math.min(scroll, isRoot ? 2 : 1),
    hover1: 8, hover2: 5, hoverDelayMs: 60,
    safeClickMax: Math.min(clicks, 6), safeClickWaitMs: 250,
    bottomWaitMs: 250, scrollWaitMs: 400, styleSample: isRoot ? sample : Math.min(sample, 800), scrollShots: false,
  };
}
