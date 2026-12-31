// Collect entry resolution (issue #24): the exact given URL is the entry.
// Default queue used to be ['/'] resolved against cfg.url, so a deep link
// like /Townscaper/#seed silently collected the origin root instead (which
// redirected to a Tumblr challenge) and dropped the hash seed. Explicit
// --pages / site-config pages still override.
//
// Both forms (Shifat, issue #33): bare and deep must both decode whichever
// form is given. The queue is the exact given URL first, then its bare
// entry companion: same path, canonical trailing slash, no query/hash.
// If the canonical bare form was given, the slashless form is the companion.
// Root is one form only. Explicit pages override with no companion.
export function bareEntryOf(url) {
  const x = new URL(url);
  let p = x.pathname;
  if (!p.endsWith('/') && !/\.[a-z0-9]+$/i.test(p)) p += '/';
  return x.origin + p;
}

export function collectQueue(cfg, pendingNext = []) {
  if (cfg.pages && cfg.pages.length) {
    return [...new Set([...cfg.pages.map((p) => new URL(p, cfg.url).href), ...pendingNext])];
  }
  const exact = new URL(cfg.url).href;
  const bare = bareEntryOf(cfg.url);
  let companion = bare;
  if (companion === exact) {
    const x = new URL(cfg.url);
    companion = x.pathname !== '/' && x.pathname.endsWith('/')
      ? x.origin + x.pathname.replace(/\/$/, '')
      : exact;
  }
  return [...new Set([exact, companion, ...pendingNext])];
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
