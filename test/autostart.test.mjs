// Auto-start verdict: Townscaper class (already gameplay, no Begin) vs
// Messenger class (title screen, Begin missed). Auto-start is never a
// loosening: every signal must hold, including asset closure, or the
// probe failure stays loud partial.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { autoStartVerdict, startProbeFailures, secondStageVerdict } from '../lib/discover.mjs';
import { collect } from '../stages/collect.mjs';
import { assets } from '../stages/assets.mjs';
import { site } from '../stages/site.mjs';
import { verify } from '../stages/verify.mjs';
import { loadConfig } from '../lib/util.mjs';

const TOWN = { attempted: true, newRequests: 0, hasDomStart: false, spinner: false,
  canvases: 1, canvasCoverage: 1, drawsDelta: 2400, framesDelta: 180,
  requestsQuiet: true, assetsCaptured: true, runtimeMissing: 0, runtimeFailed: 0,
  unresolvedTemplates: 0, badAfter: 0, exceptionsAfter: 0 };
// Messenger title screen if Begin were missed: draws a lot, no spinner, no
// DOM Begin — but no DOM canvas (coverage 0) and second-stage geometry
// templates are unresolved in the bundle scan, so closure fails.
const MESSENGER_MISSED = { ...TOWN, canvases: 0, canvasCoverage: 0, drawsDelta: 3409,
  assetsCaptured: false, unresolvedTemplates: 11 };

test('auto-start verdict: Townscaper evidence passes only with asset closure', () => {
  const v = autoStartVerdict(TOWN);
  assert.equal(v.autoStart, true, JSON.stringify(v));
  assert.equal(autoStartVerdict({ ...TOWN, assetsCaptured: false }).autoStart, false);
  assert.equal(autoStartVerdict({ ...TOWN, assetsCaptured: undefined }).autoStart, false, 'unknown closure is not closure');
  // Heavy Unity on SwiftShader: ~5fps, but hundreds of draws per frame.
  assert.equal(autoStartVerdict({ ...TOWN, framesDelta: 15, drawsDelta: 900 }).autoStart, true);
});

test('auto-start verdict: Messenger title with Begin missed never passes', () => {
  const v = autoStartVerdict(MESSENGER_MISSED);
  assert.equal(v.autoStart, false, JSON.stringify(v));
  assert.ok(v.reasons.length >= 2, JSON.stringify(v));
  // Even if closure somehow claimed, no fullscreen DOM canvas still blocks.
  assert.equal(autoStartVerdict({ ...MESSENGER_MISSED, assetsCaptured: true, unresolvedTemplates: 0 }).autoStart, false);
});

test('auto-start verdict: every missing signal blocks', () => {
  for (const patch of [
    { hasDomStart: true }, { spinner: true }, { canvasCoverage: 0.6 }, { canvases: 0 },
    { drawsDelta: 0 }, { framesDelta: 0 }, { drawsDelta: 5, framesDelta: 5 },
    { requestsQuiet: false }, { newRequests: 3 }, { runtimeMissing: 1 },
    { runtimeFailed: 1 }, { unresolvedTemplates: 1 }, { badAfter: 1 },
    { exceptionsAfter: 1 }, { attempted: false }, { error: 'boom' },
  ]) assert.equal(autoStartVerdict({ ...TOWN, ...patch }).autoStart, false, JSON.stringify(patch));
});

test('probe failures: confirmed auto-start is clean, unconfirmed candidate defers to closure, plain miss fails', () => {
  assert.deepEqual(startProbeFailures([{ attempted: true, reached: false, autoStart: { candidate: true, confirmed: true } }]), []);
  assert.deepEqual(startProbeFailures([{ attempted: true, reached: false, autoStart: { candidate: true, confirmed: false } }]), [],
    'candidate pending asset closure: collect defers, assets/verify decide');
  assert.equal(startProbeFailures([{ attempted: true, reached: false, clicked: [{}] }]).length, 1);
});

test('second-stage verdict: auto-start both sides + closure ok; one side only fails', () => {
  const ok = secondStageVerdict({ ogAttempted: true, ogReached: false, ogAutoStart: true,
    attempted: true, reached: false, autoStart: true, assetsCaptured: true, ogNotReached: 0 });
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.autoStart, true);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogAutoStart: true, attempted: true, autoStart: false, assetsCaptured: true }).ok, false,
    'decoded copy did not auto-start');
  assert.equal(secondStageVerdict({ ogAttempted: true, ogAutoStart: false, attempted: true, autoStart: true, assetsCaptured: true }).ok, false,
    'OG never proved auto-start: stage-2 assets may be uncaptured');
  assert.equal(secondStageVerdict({ ogAttempted: true, ogAutoStart: true, attempted: true, autoStart: true, assetsCaptured: false }).ok, false);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogAutoStart: true, attempted: true, autoStart: true, assetsCaptured: true, ogNotReached: 2 }).ok, false);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogAutoStart: true, attempted: true, autoStart: true, assetsCaptured: true, badAfter: 1 }).ok, false);
});

function serve(routes) {
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    const hit = routes[p] || routes['*'];
    if (!hit) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>404</h1>'); }
    const [ct, body] = hit;
    res.writeHead(200, { 'content-type': ct, 'content-length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

async function decodeFixture(routes, extra = {}) {
  const { server, base } = await serve(routes);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-autostart-'));
  try {
    const cfg = { ...loadConfig(base + '/'), pages: ['/'], discover: 0, crawlDelayMs: 0, settleMs: 350,
      scrollSteps: 0, viewports: { desktop: { width: 1280, height: 800 } },
      verifyMs: 350, startBudgetMs: 20000, startProbeWaitMs: 300, startQuietMs: 700, secondStageMs: 4000, ...extra };
    const stages = {};
    stages.collect = await collect(cfg, out);
    stages.assets = await assets(out, cfg);
    stages.site = site(out, cfg);
    stages.verify = await verify(out, cfg);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'source', 'manifest.json'), 'utf8'));
    return { stages, man };
  } finally { server.close(); fs.rmSync(out, { recursive: true, force: true }); }
}
const stageLine = (s) => Object.entries(s).map(([k, v]) => `${k}:${v.status || '?'} ${v.note || ''}`).join(' | ');

const GL_GAME = (extraJs) => `<!doctype html><title>Game</title><body style="margin:0">
<canvas id=c width=1280 height=800 style="width:100vw;height:100vh;display:block"></canvas>
<script>
const gl=document.getElementById('c').getContext('webgl');
const vs=gl.createShader(gl.VERTEX_SHADER);gl.shaderSource(vs,'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}');gl.compileShader(vs);
const fs2=gl.createShader(gl.FRAGMENT_SHADER);gl.shaderSource(fs2,'void main(){gl_FragColor=vec4(.2,.6,.9,1.);}');gl.compileShader(fs2);
const pr=gl.createProgram();gl.attachShader(pr,vs);gl.attachShader(pr,fs2);gl.linkProgram(pr);gl.useProgram(pr);
const buf=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buf);
gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([0,.8,-.8,-.8,.8,-.8]),gl.STATIC_DRAW);
const loc=gl.getAttribLocation(pr,'p');gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
(function frame(){gl.clearColor(.1,.1,.2,1);gl.clear(gl.COLOR_BUFFER_BIT);gl.drawArrays(gl.TRIANGLES,0,3);requestAnimationFrame(frame);})();
${extraJs}
</script></body>`;

test('fixture: auto-start fullscreen game (no Begin) decodes done via auto-start verdict', { timeout: 180000 }, async () => {
  const { stages, man } = await decodeFixture({
    '/': ['text/html', GL_GAME(`fetch('/assets/world.json');`)],
    '/assets/world.json': ['application/json', '{"town":true}'],
  });
  assert.equal(stages.collect.status, 'done', stageLine(stages));
  assert.equal(stages.assets.status, 'done', stageLine(stages));
  assert.equal(stages.verify.status, 'done', stageLine(stages));
  const x = (man.startInteractions || [])[0];
  assert.ok(x?.autoStart?.candidate && x?.autoStart?.confirmed, JSON.stringify(x));
  assert.equal(man.assetClosure?.captured, true, JSON.stringify(man.assetClosure));
  assert.equal(man.verify?.secondStage?.autoStart, true, JSON.stringify(man.verify?.secondStage));
});

test('fixture: title screen with missed Begin + unresolved stage-2 templates stays loud partial', { timeout: 180000 }, async () => {
  // Begin sits in the top-left corner where the probe plan never presses;
  // stage-2 geometry loads only from there, via an unresolved template.
  const { stages, man } = await decodeFixture({
    '/': ['text/html', GL_GAME(`
      const name='hero';
      document.getElementById('c').onclick=(e)=>{const r=e.target.getBoundingClientRect();
        if(e.clientX-r.left<60&&e.clientY-r.top<60) fetch(\`/assets/planets/\${name}.drc\`);};
    `)],
    '/assets/planets/hero.drc': ['application/octet-stream', 'DRC'],
  });
  assert.notEqual(stages.verify.status, 'done', stageLine(stages));
  const x = (man.startInteractions || [])[0];
  assert.ok(!x?.autoStart?.confirmed, JSON.stringify(x));
  assert.equal(man.assetClosure?.captured, false, JSON.stringify(man.assetClosure));
  assert.ok((man.assetClosure?.unresolvedTemplates || 0) >= 1, JSON.stringify(man.assetClosure));
});

test('auto-start evidence: failed post-cycle snapshot falls back to last good observation, not zeros', async () => {
  const { autoStartEvidence } = await import('../lib/discover.mjs');
  // Issue #28 Townscaper: post-cycle pageSignals evaluate failed, catch
  // returned canvases=0/no counters => negative deltas => false rejection.
  const before = { canvases: 1, canvasCoverage: 1, frames: 223, draws: 5077, spinner: false, loaderHidden: true };
  const lastGood = { canvases: 1, canvasCoverage: 1, frames: 260, draws: 6100, spinner: false, loaderHidden: true };
  const ev = autoStartEvidence({ before, after: null, lastGood });
  assert.equal(ev.snapshotUnavailable, true);
  assert.equal(ev.canvases, 1); assert.equal(ev.canvasCoverage, 1);
  assert.ok(ev.framesDelta >= 10 && ev.drawsDelta >= 30, JSON.stringify(ev));
  assert.equal(autoStartVerdict({ ...TOWN, ...ev }).autoStart, true);
  // A real post-cycle snapshot still wins over lastGood (spinner appeared).
  const ev2 = autoStartEvidence({ before, after: { ...lastGood, spinner: true }, lastGood });
  assert.equal(ev2.spinner, true); assert.equal(ev2.snapshotUnavailable, false);
  // No lastGood either: zeros, verdict blocks (never invent evidence).
  const ev3 = autoStartEvidence({ before, after: null, lastGood: null });
  assert.equal(autoStartVerdict({ ...TOWN, ...ev3 }).autoStart, false);
});

test('auto-start evidence: counter reset + canvas gone (#29) is unavailable, not negative', async () => {
  const { autoStartEvidence } = await import('../lib/discover.mjs');
  const before = { canvases: 1, canvasCoverage: 1, frames: 273, draws: 6125, spinner: false, loaderHidden: true };
  const lastGood = { ...before, frames: 310, draws: 7000 };
  // #29: post-cycle snapshot succeeded on a blank/reset page: canvases 0,
  // counters 0. That is a lost page, not evidence against auto-start.
  const after = { canvases: 0, canvasCoverage: 0, frames: 0, draws: 0, spinner: false, loaderHidden: false };
  const ev = autoStartEvidence({ before, after, lastGood });
  assert.equal(ev.snapshotUnavailable, true);
  assert.equal(ev.canvases, 1);
  assert.ok(ev.framesDelta >= 10 && ev.drawsDelta >= 30, JSON.stringify(ev));
  // Canvas genuinely shrank but counters kept rising: real snapshot wins.
  const ev2 = autoStartEvidence({ before, after: { ...lastGood, canvases: 0, canvasCoverage: 0 }, lastGood });
  assert.equal(ev2.snapshotUnavailable, false); assert.equal(ev2.canvases, 0);
});

test('fixture: late request during probe cycle + failed external fetch still auto-start done', { timeout: 180000 }, async () => {
  // Townscaper deep run: one late language-source XHR during the first probe
  // cycle permanently blocked auto-start confirmation (36 presses), and the
  // aborted cross-origin response was never captured for replay, so verify
  // flagged a live external call. Quiet must be judged per cycle, and the
  // assets stage must capture runtime external GETs the browser missed.
  const ext = http.createServer((req, res) => {
    const body = JSON.stringify({ lang: 'en' });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body); // no CORS headers: browser fetch fails, server fetch works
  });
  await new Promise((r) => ext.listen(0, '127.0.0.1', r));
  const extUrl = `http://localhost:${ext.address().port}/lang.json`; // different host = cross-origin
  try {
    const { stages, man } = await decodeFixture({
      '/': ['text/html', GL_GAME(`fetch('/assets/world.json'); setTimeout(()=>{ fetch('/assets/late.json'); fetch('${extUrl}').catch(()=>{}); }, 6000);`)],
      '/assets/world.json': ['application/json', '{"town":true}'],
      '/assets/late.json': ['application/json', '{"late":true}'],
    });
    assert.equal(stages.collect.status, 'done', stageLine(stages));
    assert.equal(stages.assets.status, 'done', stageLine(stages));
    assert.equal(stages.verify.status, 'done', stageLine(stages));
    const x = (man.startInteractions || [])[0];
    assert.ok(x?.autoStart?.candidate && x?.autoStart?.confirmed, JSON.stringify(x));
    assert.ok(Object.keys(man.files).some((u) => u === extUrl), 'external runtime GET captured: ' + Object.keys(man.files));
  } finally { ext.close(); }
});

test('single-file parity: start press loads nothing on either side (#41)', () => {
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: false, ogNewRequests: 0, attempted: true, reached: false, newRequests: 0, ogNotReached: 0, assetsCaptured: true }).ok, true);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: false, ogNewRequests: 0, attempted: true, reached: false, newRequests: 0, ogNotReached: 3, assetsCaptured: true }).ok, false);
  assert.equal(secondStageVerdict({ ogAttempted: true, ogReached: false, ogNewRequests: 0, attempted: true, reached: false, newRequests: 0, ogNotReached: 0 }).ok, false);
  assert.equal(secondStageVerdict({ attempted: true, reached: false, newRequests: 0, ogNotReached: 0, assetsCaptured: true }).ok, true);
});
