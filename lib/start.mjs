// Start-screen interaction: press Begin/Start/Play (DOM control or canvas
// button) until the second-stage asset load begins, then wait for it to go
// quiet. Shared by collect (capture second-stage requests/files) and verify
// (prove the decoded copy reaches gameplay, not just the title screen).
import { isStartControl, startProbePlan, shouldProbeStartScreen } from './discover.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Find a visible DOM start control; returns its centre or null.
async function domStartControl(page) {
  const descriptors = await page.evaluate(() => [...document.querySelectorAll('button,[role=button],a,div,span')].map((e) => {
    const r = e.getBoundingClientRect();
    return {
      tag: e.tagName.toLowerCase(), type: e.getAttribute('type') || '',
      text: (e.innerText || '').trim().slice(0, 60), cls: typeof e.className === 'string' ? e.className.slice(0, 80) : '',
      id: e.id || '', ariaLabel: e.getAttribute('aria-label') || '', href: e.getAttribute('href') || '',
      inForm: !!e.closest('form'), disabled: !!e.disabled,
      visible: r.width >= 24 && r.height >= 16 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight + 4 && r.right <= innerWidth + 4
        && getComputedStyle(e).visibility !== 'hidden' && +getComputedStyle(e).opacity > 0.05,
      x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height),
    };
  }).filter((d) => d.visible && (d.text || d.cls || d.id))).catch(() => []);
  // Prefer the smallest matching control (the button, not a wrapping section).
  const hits = descriptors.filter(isStartControl).sort((a, b) => a.w * a.h - b.w * b.h);
  return hits[0] || null;
}

async function pageSignals(page) {
  return page.evaluate(() => {
    window.scrollTo(0, 0); // start screens live at the top; collect may end scrolled down
    const vw = innerWidth || 1, vh = innerHeight || 1;
    const visible = (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw
        && getComputedStyle(e).visibility !== 'hidden' && +getComputedStyle(e).opacity > 0.05;
    };
    let canvasCoverage = 0, canvasRect = null, canvasCount = 0;
    const allCanvases = [];
    const collectCanvases = (root) => {
      for (const c of root.querySelectorAll('canvas')) allCanvases.push(c);
      for (const e of root.querySelectorAll('*')) if (e.shadowRoot) collectCanvases(e.shadowRoot);
    };
    try { collectCanvases(document); } catch (e) {}
    for (const f of document.querySelectorAll('iframe')) {
      try { if (f.contentDocument) collectCanvases(f.contentDocument); } catch (e) {}
    }
    canvasCount = allCanvases.length;
    for (const c of allCanvases) {
      const r = c.getBoundingClientRect();
      const cov = (Math.min(r.width, vw) * Math.min(r.height, vh)) / (vw * vh);
      if (cov > canvasCoverage) { canvasCoverage = cov; canvasRect = { x: r.x, y: r.y, w: r.width, h: r.height }; }
    }
    return {
      canvases: canvasCount,
      draws: window.__dea ? window.__dea.draws : 0,
      contexts: window.__dea ? window.__dea.contexts.length : 0,
      offscreen: window.__dea ? window.__dea.offscreen : 0,
      spinner: !!document.querySelector('[class*=spinner i],[class*=loader i],[class*=loading i]'),
      textLength: (document.body?.innerText || '').trim().length,
      canvasCoverage, canvasRect,
      visibleLinks: [...document.querySelectorAll('a[href]')].filter(visible).length,
      visibleControls: [...document.querySelectorAll('button,[role=button],input,select,textarea')].filter(visible).length,
      scrollRatio: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0) / vh,
    };
  }).catch(() => ({ canvases: 0, draws: 0, contexts: 0, offscreen: 0, spinner: false, textLength: 0, canvasCoverage: 0, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 }));
}

// Probe the start screen. reqCount() returns the current runtime request
// count (page + workers). Returns a record; never throws.
export async function interactStartScreen(page, { width = 1440, height = 900, reqCount = () => 0, budgetMs = 120000, quietMs = 6000, probeWaitMs = 3000, secondStageMs = 90000, log = () => {} } = {}) {
  const t0 = Date.now();
  const before = reqCount();
  const record = { attempted: false, clicked: [], requestsBefore: before, requestsAfter: before, newRequests: 0, reached: false, waitedMs: 0 };
  try {
    let signals = await pageSignals(page);
    let dom = await domStartControl(page);
    let gate = shouldProbeStartScreen({ ...signals, hasDomStart: !!dom });
    // Loader transition: canvas present, not website-like, but not yet
    // start-screen shaped — re-check briefly instead of skipping Begin.
    for (let i = 0; i < 5 && !gate.probe && gate.reason === 'canvas-not-start-screen' && Date.now() - t0 < budgetMs; i++) {
      await sleep(3000);
      signals = await pageSignals(page);
      dom = await domStartControl(page);
      gate = shouldProbeStartScreen({ ...signals, hasDomStart: !!dom });
    }
    record.gate = gate.reason;
    record.signals = signals;
    if (!gate.probe) return record; // plain/hero-canvas website: no start screen to press
    record.attempted = true;
    const plan = startProbePlan(width, height, signals.canvasRect);
    let probe = 0;
    // Press, wait briefly for new requests, press again: intro animations on
    // SwiftShader can take a minute before Begin becomes pressable, and an
    // early press is a no-op on a start screen.
    while (Date.now() - t0 < budgetMs) {
      const domTarget = await domStartControl(page);
      const action = domTarget ? { kind: 'click', ...domTarget } : plan[probe % plan.length];
      const label = action.label || `dom:${(action.text || action.cls || 'start').slice(0, 40)}`;
      const urlBefore = page.url();
      if (action.kind === 'key') {
        // Keyboard start (Enter/Space games). Never type into a form field:
        // if focus is in an input/textarea/select/editor, skip this action.
        const safe = await page.evaluate(() => {
          const e = document.activeElement;
          return !e || !/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) && !e.isContentEditable;
        }).catch(() => false);
        if (safe) await page.keyboard.press(action.key).catch(() => {});
        record.clicked.push({ key: action.key, label, atMs: Date.now() - t0 });
      } else {
        await page.mouse.move(action.x, action.y, { steps: 3 }).catch(() => {});
        await sleep(250);
        await page.mouse.down().catch(() => {});
        await sleep(120);
        await page.mouse.up().catch(() => {});
        record.clicked.push({ x: action.x, y: action.y, label, atMs: Date.now() - t0 });
      }
      probe++;
      // Wait briefly for the second stage, then re-probe: a short wait lets
      // the plan reach off-centre/keyboard actions inside the budget, and
      // repeated cycles still cover slow intro animations.
      const waitEnd = Date.now() + probeWaitMs;
      while (Date.now() < waitEnd) {
        await sleep(250);
        if (reqCount() > before + 2) break;
      }
      if (page.url() !== urlBefore) {
        // Start press navigated (same-site route): that is the second stage.
        if (reqCount() > before) break;
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      }
      if (reqCount() > before + 2) break;
      log(`start-screen probe ${probe} (${label}) no second stage yet, ${reqCount() - before} new request(s)`);
    }
    record.newRequests = reqCount() - before;
    record.reached = record.newRequests > 2;
    if (record.reached) {
      // Let the second-stage loader finish: quiet = no new requests for quietMs.
      let last = reqCount(); let quietSince = Date.now();
      const end = Date.now() + secondStageMs;
      while (Date.now() < end) {
        await sleep(1500);
        const now = reqCount();
        if (now !== last) { last = now; quietSince = Date.now(); }
        else if (Date.now() - quietSince >= quietMs) break;
      }
      record.newRequests = reqCount() - before;
    }
  } catch (e) {
    record.error = String(e.message || e).slice(0, 200);
  }
  record.requestsAfter = reqCount();
  record.newRequests = record.requestsAfter - before;
  record.reached = record.newRequests > 2;
  record.waitedMs = Date.now() - t0;
  return record;
}
