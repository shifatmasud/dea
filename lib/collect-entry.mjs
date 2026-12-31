// Collect entry resolution (issue #24): the exact given URL is the entry.
// Default queue used to be ['/'] resolved against cfg.url, so a deep link
// like /Townscaper/#seed silently collected the origin root instead (which
// redirected to a Tumblr challenge) and dropped the hash seed. Explicit
// --pages / site-config pages still override.
export function collectQueue(cfg, pendingNext = []) {
  const listed = cfg.pages && cfg.pages.length
    ? cfg.pages.map((p) => new URL(p, cfg.url).href)
    : [new URL(cfg.url).href];
  return [...new Set([...listed, ...pendingNext])];
}

// Path + query + hash of the entry URL, for verify / dist root redirect.
export function entryPathOf(url) {
  const x = new URL(url);
  return x.pathname + x.search + x.hash;
}

// Challenge-wall scripts must never be captured/published as shipped files.
// Path-based (not host-based): a cross-origin app CDN file is legitimate,
// a /__challenge/ or challenge-platform script never is.
const CHALLENGE_PATH = /(\/__challenge\/|challenge-platform|\/cdn-cgi\/challenge|\/challenge\.js(\?|$))/i;
export function isChallengeAsset(url, origin) {
  try {
    const x = new URL(url);
    if (CHALLENGE_PATH.test(x.pathname)) return true;
    // Same-host challenge endpoints under a challenge segment.
    if (origin && x.origin === new URL(origin).origin && /\/challenge\//i.test(x.pathname)) return true;
    return false;
  } catch (e) { return false; }
}
