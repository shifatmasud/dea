// Quiet-wait: replace networkidle2 (analytics/chat/websocket connections
// keep >2 sockets open, so the full goto timeout burned per page view).
// Wait until no new requests for quietMs, at least minMs, never past capMs.
// Late requests still get recorded by the caller's listeners during the
// interactions that follow; this only bounds the load wait.
export async function waitForQuiet({ count, quietMs = 1500, capMs = 12000, minMs = 0, pollMs = 100,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const start = now();
  let last = count();
  let lastChange = start;
  for (;;) {
    const elapsed = now() - start;
    if (elapsed >= minMs && now() - lastChange >= quietMs) return { quiet: true, waitedMs: elapsed, requests: last };
    if (elapsed >= capMs) return { quiet: false, waitedMs: elapsed, requests: last };
    await sleep(Math.max(1, Math.min(pollMs, capMs - elapsed)));
    const c = count();
    if (c !== last) { last = c; lastChange = now(); }
  }
}
