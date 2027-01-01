// Stage: assets. Make the snapshot complete enough to run on its own.
// 1. Media that arrived in pieces (HTTP 206 range requests) is fetched whole.
// 2. Saved first-party HTML, CSS and JS are scanned for same-origin asset paths that the visit never loaded
//    (lazy chunks, models, textures, fonts). Those are fetched too.
// Live mode fetches only from the site's own origin, politely (4 at a time, size caps). HAR mode reads the HAR only.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, write, urlToRel, log, BLOCKED_PATH } from '../lib/util.mjs';
import { extractAssetRefs, validateAssetBytes, harvestManifestSets, harvestManifestNames, expandAssetVariants, isValidBase, runtimeRequestDiff } from '../lib/discover.mjs';


export async function assets(out, cfg, { har } = {}) {
  const mp = path.join(out, 'source', 'manifest.json');
  const man = readJSON(mp); if (!man) return { skipped: true, note: 'nothing collected' };
  const origin = new URL(man.origin);
  const host = origin.hostname.replace(/^www\./, '');
  const own = (x) => x.hostname === origin.hostname || x.hostname === host || x.hostname === 'www.' + host;
  const have = new Set(Object.keys(man.files).map((u) => u.split('?')[0]));
  const want = new Map();
  const consider = (u, why) => {
    let x; try { x = new URL(u); } catch (e) { return; }
    if (!/^https?:$/.test(x.protocol) || !own(x) || BLOCKED_PATH.test(x.pathname)) return;
    const k = x.origin + x.pathname; if (have.has(k) || want.has(k)) return;
    want.set(k, why);
  };
  for (const u of man.later || []) consider(u, 'range');
  // Runtime ground truth: every same-origin request collect actually made
  // (page + workers, incl. late loader imports) must be captured. Worker
  // dynamic imports (draco/glyph libs) never reached manifest.files through
  // the page response handler, so the decoded game hung on its loader while
  // assets reported done. Fetch whatever runtime needed but we do not have.
  for (const r of man.runtimeRequests || []) {
    if (!r.raw && r.status >= 200 && r.status < 300 && r.type !== 'document') consider(r.url, 'runtime');
  }
  // Scan saved text: pages, first-party JS/CSS/JSON. Files found by the scan are scanned too (a worker that loads a wasm).
  // .gltf is JSON: its images[].uri / buffers[].uri (textures/duck_*.ktx2)
  // resolve relative to the .gltf URL, but only if the file is scanned.
  const isText = (u, f) => (f.firstParty !== false && /(javascript|ecmascript|css|json|html|svg|gltf)/i.test(f.ct || '')) || /\.(m?js|css|json|gltf)(\?|$)/i.test(u);
  const kindOf = (u, f) => (/css/.test(f.ct || '') || /\.css(\?|$)/.test(u) ? 'css' : 'js');
  const missedList = [];
  const allTemplates = [], allLiterals = [], allBases = new Set(), jsonValues = [], variantUrls = new Set(), allDirs = new Set(), allPatterns = new Set(), allCallDirs = {}, allTemplateFns = {}, allExcluded = new Set();
  const noteMissed = (entry) => { if (missedList.length < 200) missedList.push(entry); };
  const scan = (items) => {
    for (const [u, rel, kind] of items) {
      let s; try { const b = fs.readFileSync(path.join(out, rel)); if (b.length > 30e6) continue; s = b.toString('utf8'); } catch (e) { continue; }
      const { refs, bases, missedTemplates, templates, literals, dirs, patternSets, callDirs, templateFns, excludedPatterns } = extractAssetRefs(s); excludedPatterns.forEach((p) => allExcluded.add(p)); dirs.forEach((d) => allDirs.add(d)); patternSets.forEach((p) => allPatterns.add(p)); for (const [k, v] of Object.entries(callDirs)) (allCallDirs[k] ||= []).push(...v); Object.assign(allTemplateFns, templateFns);
      allTemplates.push(...templates); allLiterals.push(...literals); bases.forEach((b) => { if (isValidBase(b)) allBases.add(b); });
      if (/\.json(\?|$)/i.test(u)) { try { jsonValues.push({ url: u, value: JSON.parse(s) }); } catch (e) {} }
      for (const t of missedTemplates) noteMissed({ pattern: t, from: u, reason: 'unresolved-template' });
      for (const { ref } of refs) {
        if (/^(https?:)?\/\//.test(ref) || ref.startsWith('/')) consider(new URL(ref, man.origin).href, 'scan');
        else {
          // ./x.js in a module, url(../x.png) in CSS, bare terrain/pebbles.ktx2 in a bundle:
          // relative to the containing file, plus each base constant the file defines (/assets/ + ref).
          consider(new URL(ref, u).href, 'scan');
          if (kind === 'js') for (const base of bases) consider(new URL(base + ref, man.origin).href, 'scan-base');
        }
      }
    }
  };
  scan([...Object.entries(man.pages).map(([u, p]) => [u, p.path, 'html']), ...Object.entries(man.files).filter(([u, f]) => isText(u, f)).map(([u, f]) => [u, f.path, kindOf(u, f)])]);
  // Data-driven variants: names x resolutions x suffix patterns from captured JSON
  // manifests + bundle templates (terrain sets, foam patterns, terraforma kinds).
  // Two-pass: a manifest like terrain/sets.json is often only *discovered* by the
  // first scan and fetched in round 1, so expansion must re-run after each fetch
  // round once that JSON is actually in hand. Expanding only once, before any
  // fetch, enumerates with sets=[] and misses every terrain variant (issue #7).
  const expandVariants = () => {
    const sets = harvestManifestSets(jsonValues);
    const dirRefs = [...allTemplates, ...[...want.keys()].map((u) => new URL(u).pathname)]
      .filter((p) => /\/$/.test(p) && p.startsWith('/'));
    const before = variantUrls.size;
    for (const v of expandAssetVariants({ templates: allTemplates, literals: allLiterals, sets, dirs: [...new Set([...dirRefs, ...allDirs])], patternSets: [...allPatterns], callDirs: allCallDirs, templateFns: allTemplateFns, excludedPatterns: [...allExcluded], manifestNames: harvestManifestNames(jsonValues) })) {
      if (v.includes('${')) continue; // never a concrete URL
      if (v.startsWith('/')) { const u = new URL(v, man.origin).href; variantUrls.add(u); consider(u, 'variant'); }
      else {
        // Prefer the base the site actually uses for this directory (a captured
        // /assets/terrain/sets.json proves terrain/ lives under /assets/, not
        // under every other harvested base like /assets/audio/). Only captured
        // (`have`) paths prove a base: `want` holds unproven scan-base guesses
        // (e.g. /assets/audio/terrain/pebbles.ktx2), and letting them match
        // enumerated every terrain variant under the wrong base too, so 18
        // wrong-base 404s reported partial while every real file was captured
        // (issue #8). Shortest matching base wins if several are proven.
        const bases = [...allBases].filter(isValidBase);
        const seg = v.split('/')[0] + '/';
        const known = [...have].map((u) => { try { return new URL(u).pathname; } catch (e) { return ''; } });
        const matching = bases.filter((b) => known.some((p) => p.startsWith(b + seg))).sort((a, b) => a.length - b.length);
        const use = matching.length ? [matching[0]] : (bases.length ? [bases.sort((a, b) => a.length - b.length)[0]] : ['/assets/']);
        for (const base of use) { const u = new URL(base + v, man.origin).href; variantUrls.add(u); consider(u, 'variant'); }
      }
    }
    if (variantUrls.size > before) log(`assets: ${variantUrls.size} data-driven variants enumerated (${sets.length} manifest sets)`);
  };
  expandVariants();
  const maxN = cfg.maxScanAssets ?? 2500, cap = (cfg.maxAssetMB || 90) * 1e6;
  // Priority: runtime-required and variant URLs before scan guesses. Loader
  // setPath bases multiply bare-ref guesses (atlas.png x 6 dirs); slicing
  // want in insertion order let guesses fill the 800 cap and starve the
  // draco/glyph worker libs the runtime actually needed (messenger).
  const prio = (u) => ({ runtime: 0, range: 0, variant: 1, scan: 2, 'scan-base': 3 }[want.get(u)] ?? 2);
  const prioritized = (urls) => [...urls].sort((a, b) => prio(a) - prio(b));
  let budget = (cfg.maxTotalAssetMB ?? 500) * 1e6 - Object.values(man.files).reduce((a, f) => a + f.bytes, 0);
  let list = prioritized(want.keys()).slice(0, maxN);
  let got = 0, missing = 0, tooBig = 0, invalid = 0;
  const save = (u, buf, ct, why) => {
    const rel = path.join('source', 'shipped', urlToRel(u));
    write(path.join(out, rel), buf);
    man.files[u] = { path: rel, type: why === 'range' ? 'media' : 'asset', ct, bytes: buf.length, sourcemapHeader: '', firstParty: true, asset: true, via: why };
    have.add(u); budget -= buf.length; got++;
  };
  const one = async (u) => {
    if (budget <= 0) { noteMissed({ url: u, why: want.get(u), reason: 'budget' }); return; }
    const why = want.get(u);
    if (har) {
      const rec = har.map.get(u); if (!rec || rec.status === 206) { missing++; noteMissed({ url: u, why, reason: 'har-missing' }); return; }
      if (rec.body.length > cap) { tooBig++; noteMissed({ url: u, why, reason: 'too-big' }); return; }
      if (validateAssetBytes(u, rec.body) === false) { invalid++; noteMissed({ url: u, why, reason: 'invalid-bytes' }); return; }
      return save(u, rec.body, rec.ct, why);
    }
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 30000);
    try {
      const r = await fetch(u, { signal: ac.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (DEA private study)', referer: man.origin } });
      if (!r.ok || new URL(r.url).origin !== new URL(u).origin) { missing++; noteMissed({ url: u, why, reason: 'not-found-' + r.status }); return; }
      const ct = r.headers.get('content-type') || '';
      if (/text\/html/.test(ct) && !/\.html?$/i.test(u)) { missing++; noteMissed({ url: u, why, reason: 'html-fallback' }); return; } // SPA fallback page, not the asset
      if (+(r.headers.get('content-length') || 0) > cap) { tooBig++; noteMissed({ url: u, why, reason: 'too-big' }); return; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > cap) { tooBig++; noteMissed({ url: u, why, reason: 'too-big' }); return; }
      if (validateAssetBytes(u, buf) === false) { invalid++; noteMissed({ url: u, why, reason: 'invalid-bytes' }); return; }
      save(u, buf, ct, why);
    } catch (e) { missing++; noteMissed({ url: u, why, reason: 'fetch-error' }); } finally { clearTimeout(t); }
  };
  const done = new Set();
  for (let round = 0; round < 4 && list.length; round++) {
    for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(one));
    list.forEach((u) => done.add(u));
    const fresh = list.filter((u) => man.files[u] && isText(u, man.files[u])).map((u) => [u, man.files[u].path, kindOf(u, man.files[u])]);
    scan(fresh);
    expandVariants(); // pass 2+: JSON manifests fetched this round now populate sets
    list = prioritized([...want.keys()].filter((u) => !done.has(u))).slice(0, Math.max(0, maxN - done.size));
  }
  // Cross-origin runtime GETs the browser missed (aborted/CORS-opaque, e.g.
  // Townscaper language source): fetch server-side so the decoded copy can
  // replay them locally instead of calling live. Public GET only, no
  // credentials, analytics/bot-check hosts excluded, size/time capped.
  const SKIP_EXT = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|segment\.(io|com)|cloudflareinsights|clarity\.ms|sentry|intercom|hs-scripts|hubspot|plausible|posthog|mixpanel|amplitude|recaptcha|challenges\.cloudflare|hcaptcha|turnstile)/i;
  let externalMissing = 0;
  if (!har) {
    const extWant = new Map();
    for (const r of man.runtimeRequests || []) {
      if (r.raw || r.method !== 'GET' || !/^https?:/.test(r.url || '')) continue;
      if (!['fetch', 'xhr', 'script', 'stylesheet', 'other'].includes(r.type)) continue;
      let x; try { x = new URL(r.url); } catch (e) { continue; }
      if (own(x) || SKIP_EXT.test(x.hostname) || man.files[r.url]) continue;
      if (!extWant.has(r.url)) extWant.set(r.url, r);
    }
    for (const u of [...extWant.keys()].slice(0, 50)) {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 30000);
      try {
        const r = await fetch(u, { signal: ac.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (DEA private study)', referer: man.origin } });
        if (!r.ok) throw new Error('status ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > cap || buf.length > budget) throw new Error('too big');
        const rel = path.join('source', 'shipped', urlToRel(u));
        write(path.join(out, rel), buf);
        man.files[u] = { path: rel, type: 'asset', ct: r.headers.get('content-type') || '', bytes: buf.length, sourcemapHeader: '', firstParty: false, asset: true, via: 'runtime-external' };
        have.add(u.split('?')[0]); budget -= buf.length; got++;
        log(`assets: captured external runtime GET ${u.slice(0, 120)} (${buf.length} bytes)`);
      } catch (e) {
        externalMissing++;
        noteMissed({ url: u, why: 'runtime-external', reason: 'external-runtime-fetch-failed: ' + String(e.message || e).slice(0, 80) });
      } finally { clearTimeout(t); }
    }
  }
  // Byte-validate everything captured before publish: an HTML fallback saved as
  // .ktx2 must fail loudly here, not in the browser as Missing KTX 2.0 identifier.
  let capturedInvalid = 0;
  for (const [u, f] of Object.entries(man.files)) {
    try { const head = fs.readFileSync(path.join(out, f.path)).subarray(0, 1024);
      if (validateAssetBytes(u, head) === false) { capturedInvalid++; noteMissed({ url: u, why: f.via || 'captured', reason: 'captured-invalid-bytes' }); }
    } catch (e) {}
  }
  const variantMissed = missedList.filter((m) => m.why === 'variant').length;
  // Final runtime diff: required-but-uncaptured and requested-but-failed
  // same-origin URLs fail loud with exact URLs, never silent done.
  const diff = runtimeRequestDiff(man.runtimeRequests || [], Object.keys(man.files), origin.origin);
  for (const m of diff.missing) { noteMissed({ url: m.url, why: 'runtime', reason: 'runtime-required-uncaptured' }); log(`assets: runtime missing ${m.url} type=${m.type || ''} status=${m.status}`); }
  for (const f of diff.failed) noteMissed({ url: f.url, why: 'runtime', reason: 'runtime-request-failed-' + (f.status || f.error) });
  man.runtimeDiff = diff;
  delete man.later;
  man.assetsMissed = missedList;
  // Asset closure: the auto-start verdict's hard gate. Captured only when
  // every runtime request is in hand and no bundle asset template is left
  // unresolved (Messenger stage-2 .drc templates). Scan-guess 404s do not
  // block: they are DEA guesses, not runtime truth.
  const unresolvedTemplates = missedList.filter((m) => m.reason === 'unresolved-template').length;
  man.assetClosure = { captured: diff.missing.length === 0 && diff.failed.length === 0
      && unresolvedTemplates === 0 && variantMissed === 0 && capturedInvalid === 0 && externalMissing === 0,
    runtimeMissing: diff.missing.length, runtimeFailed: diff.failed.length,
    unresolvedTemplates, variantMissed, capturedInvalid, externalMissing };
  for (const x of man.startInteractions || []) {
    if (x.autoStart?.candidate) {
      x.autoStart.confirmed = man.assetClosure.captured;
      x.autoStart.closure = man.assetClosure;
      if (x.autoStart.confirmed) log('assets: auto-start confirmed by asset closure (all runtime assets captured, no unresolved templates)');
      else log(`assets: auto-start NOT confirmed — closure failed ${JSON.stringify(man.assetClosure)}`);
    }
  }
  writeJSON(mp, man);
  log(`assets: ${want.size} candidates, ${got} saved, ${missing} not found, ${tooBig} too big, ${invalid} invalid bytes, runtime missing ${diff.missing.length}, runtime failed ${diff.failed.length}`);
  const loud = variantMissed + capturedInvalid + diff.missing.length + diff.failed.length + externalMissing;
  return { status: loud ? 'partial' : 'done', candidates: want.size, saved: got, notFound: missing, tooBig, invalid, variants: variantUrls.size, variantMissed, capturedInvalid, runtimeMissing: diff.missing.length, runtimeFailed: diff.failed.length, missed: missedList.length,
    note: [want.size > maxN ? `capped at ${maxN}` : '', loud ? `${loud} variant/captured/runtime asset(s) missing, invalid or failed: ${missedList.slice(0, 5).map((m) => m.url || m.pattern || m.reason).join(', ')}` : ''].filter(Boolean).join('; ') || undefined };
}
