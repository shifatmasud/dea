// Start-screen interaction: press Begin/Start/Play (DOM control or canvas
// button) until the second-stage asset load begins, then wait for it to go
// quiet. Shared by collect (capture second-stage requests/files) and verify
// (prove the decoded copy reaches gameplay, not just the title screen).
import { isStartControl, startProbePlan, shouldProbeStartScreen, autoStartVerdict, autoStartEvidence } from './discover.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Find a displayed DOM start control; returns its centre or null. A Begin
// below the fold (under a fullscreen canvas) still counts: it is scrolled
// into view before pressing, instead of relying on Space-scroll luck.
async function domStartControl(page) {
  const descriptors = await page.evaluate(() => [...document.querySelectorAll('button,[role=button],a,div,span')].map((e, i) => {
    const r = e.getBoundingClientRect();
    const displayed = r.width >= 24 && r.height >= 16
      && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'
      && +getComputedStyle(e).opacity > 0.05;
    return {
      i, tag: e.tagName.toLowerCase(), type: e.getAttribute('type') || '',
      text: (e.innerText || '').trim().slice(0, 60), cls: typeof e.className === 'string' ? e.className.slice(0, 80) : '',
      id: e.id || '', ariaLabel: e.getAttribute('aria-label') || '', href: e.getAttribute('href') || '',
      inForm: !!e.closest('form'), disabled: !!e.disabled,
      visible: displayed,
      inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight + 4 && r.right <= innerWidth + 4,
      x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height),
    };
  }).filter((d) => d.visible && (d.text || d.cls || d.id))).catch(() => []);
  // Prefer in-viewport, then smallest matching control (button, not wrapper).
  const hits = descriptors.filter(isStartControl)
    .sort((a, b) => (b.inViewport - a.inViewport) || (a.w * a.h - b.w * b.h));
  const hit = hits[0] || null;
  if (hit) hit.wasInViewport = hit.inViewport;
  if (hit && !hit.inViewport) {
    const rect = await page.evaluate((i) => {
      const e = document.querySelectorAll('button,[role=button],a,div,span')[i];
      if (!e) return null;
      e.scrollIntoView({ block: 'center' });
      const r = e.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, hit.i).catch(() => null);
    hit.wasInViewport = false;
    if (rect) { hit.x = rect.x; hit.y = rect.y; hit.inViewport = true; }
  }
  return hit;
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
    const loaderEls = [...document.querySelectorAll('[class*=spinner i],[id*=spinner i],[class*=loader i],[id*=loader i],[class*=loading i],[id*=loading i],[role=progressbar]')];
    return {
      canvases: canvasCount,
      draws: window.__dea ? window.__dea.draws : 0,
      frames: window.__dea ? window.__dea.frames : 0,
      contexts: window.__dea ? window.__dea.contexts.length : 0,
      offscreen: window.__dea ? window.__dea.offscreen : 0,
      // Visible loader only: a hidden Unity loading bar means the engine
      // lifecycle completed, which is auto-start evidence, not a spinner.
      spinner: loaderEls.some(visible),
      loaderHidden: loaderEls.length > 0 && !loaderEls.some(visible),
      textLength: (document.body?.innerText || '').trim().length,
      canvasCoverage, canvasRect,
      visibleLinks: [...document.querySelectorAll('a[href]')].filter(visible).length,
      visibleControls: [...document.querySelectorAll('button,[role=button],input,select,textarea')].filter(visible).length,
      scrollRatio: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0) / vh,
    };
  }).catch(() => null); // unavailable snapshot, never fabricated zeros
}

// Probe the start screen. reqCount() returns the current runtime request
// count (page + workers). Returns a record; never throws.
export async function interactStartScreen(page, { width = 1440, height = 900, reqCount = () => 0, budgetMs = 120000, quietMs = 6000, probeWaitMs = 3000, secondStageMs = 90000, log = () => {} } = {}) {
  const t0 = Date.now();
  let before = reqCount();
  const record = { attempted: false, clicked: [], requestsBefore: before, requestsAfter: before, newRequests: 0, reached: false, waitedMs: 0 };
  try {
    let signals = (await pageSignals(page)) || { canvases: 0, draws: 0, frames: 0, contexts: 0, offscreen: 0, spinner: false, loaderHidden: false, textLength: 0, canvasCoverage: 0, canvasRect: null, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 };
    let dom = await domStartControl(page);
    let gate = shouldProbeStartScreen({ ...signals, hasDomStart: !!dom, domStartText: dom?.text || '' });
    // Loader transition: canvas present, not website-like, but not yet
    // start-screen shaped — re-check briefly instead of skipping Begin.
    for (let i = 0; i < 5 && !gate.probe && gate.reason === 'canvas-not-start-screen' && Date.now() - t0 < budgetMs; i++) {
      await sleep(3000);
      signals = (await pageSignals(page)) || signals;
      dom = await domStartControl(page);
      gate = shouldProbeStartScreen({ ...signals, hasDomStart: !!dom, domStartText: dom?.text || '' });
    }
    record.gate = gate.reason;
    record.signals = signals;
    if (!gate.probe) return record; // plain/hero-canvas website: no start screen to press
    record.attempted = true;
    const plan = startProbePlan(width, height, signals.canvasRect);
    // Auto-start observation (Townscaper class): fullscreen canvas, no DOM
    // Begin, no visible loader — watch sustained rendering + quiet requests
    // before pressing. A DOM start or spinner appearing here kills the
    // candidate and the normal full-budget probe runs instead.
    const signalsBefore = signals;
    let autoCandidate = !dom && !signals.spinner && signals.canvases >= 1 && signals.canvasCoverage >= 0.85;
    let hasDomStartEver = !!dom;
    let budgetDeadline = t0 + budgetMs;
    if (autoCandidate) {
      const reqAtObserve = reqCount();
      const observeMs = Math.min(3000, Math.max(500, budgetMs / 6));
      await sleep(observeMs);
      budgetDeadline += observeMs; // observation never eats the probe budget (Space-scroll-to-Begin class)
      const s2 = (await pageSignals(page)) || { canvases: 0, draws: 0, frames: 0, contexts: 0, offscreen: 0, spinner: false, loaderHidden: false, textLength: 0, canvasCoverage: 0, canvasRect: null, visibleLinks: 0, visibleControls: 0, scrollRatio: 1 };
      const dom2 = await domStartControl(page);
      hasDomStartEver = hasDomStartEver || !!dom2;
      autoCandidate = !dom2 && !s2.spinner && s2.canvases >= 1 && s2.canvasCoverage >= 0.85
        && (s2.frames || 0) - (signalsBefore.frames || 0) >= 10
        && (s2.draws || 0) - (signalsBefore.draws || 0) >= 30;
      // Late loading requests during observation (language source) are
      // load completing, not a second stage: quiet is judged from here.
      if (autoCandidate) { before = reqCount(); record.requestsBefore = before; }
      if (!autoCandidate) record.autoStartRejected = { hasDomStart: !!dom2, spinner: !!s2.spinner,
        canvases: s2.canvases, canvasCoverage: s2.canvasCoverage,
        framesDelta: (s2.frames || 0) - (signalsBefore.frames || 0),
        drawsDelta: (s2.draws || 0) - (signalsBefore.draws || 0),
        requestsDuringObserve: reqCount() - reqAtObserve };
      signals = s2;
      if (autoCandidate) log('start-screen: auto-start candidate (fullscreen canvas drawing, no Begin/spinner, requests quiet) — one probe cycle, then asset closure decides');
    }
    let probe = 0;
    let cycleStartCount = reqCount();
    // Press, wait briefly for new requests, press again: intro animations on
    // SwiftShader can take a minute before Begin becomes pressable, and an
    // early press is a no-op on a start screen.
    while (Date.now() < budgetDeadline) {
      const domTarget = await domStartControl(page);
      if (domTarget) { hasDomStartEver = true; autoCandidate = false; }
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
      // One full probe cycle on an auto-start candidate with zero new
      // requests IN THAT CYCLE: record evidence and stop pressing
      // (Townscaper burned 36 presses / 120s). Quiet is per cycle: one
      // late load-completing request in an earlier cycle (language source)
      // must not block confirmation forever. Confirmation still needs
      // asset closure later.
      if (autoCandidate && probe % plan.length === 0) {
        const quietCycle = reqCount() === cycleStartCount;
        cycleStartCount = reqCount();
        if (quietCycle) {
        let sAfter = await pageSignals(page);
        for (let i = 0; i < 2 && !sAfter; i++) { await sleep(500); sAfter = await pageSignals(page); }
        const domAfter = await domStartControl(page);
        const evidence = { attempted: true, newRequests: 0, hasDomStart: hasDomStartEver || !!domAfter,
          requestsQuiet: true,
          ...autoStartEvidence({ before: signalsBefore, after: sAfter, lastGood: signals }) };
        const v = autoStartVerdict({ ...evidence, assetsCaptured: true });
        if (v.autoStart) {
          record.autoStart = { candidate: true, confirmed: false, evidence };
          record.signalsAfter = sAfter || signals;
          log('start-screen: auto-start candidate recorded, asset closure decides');
          break;
        }
        record.autoStartRejected = { evidence, reasons: v.reasons, domAfter: domAfter ? { text: domAfter.text, cls: domAfter.cls, id: domAfter.id } : null };
        autoCandidate = false; // evidence broke: full-budget probe continues
        }
      }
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
