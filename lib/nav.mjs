// Navigation failure classification (issue #33). A transient connection
// failure (origin unreachable/throttling the runner) deserves a retry; a
// slow page whose document/DOM already arrived must never be retried or
// bailed — games load long after domcontentloaded.
const TRANSIENT = /(ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|Navigation timeout)/i;

export const isTransientNavError = (msg) => TRANSIENT.test(String(msg || ''));

// Blank = the browser error page / about:blank shell: no text, a handful of
// elements, no canvas. A canvas loader with zero text is alive, not blank.
export function isBlankDom(dom = {}) {
  return !(dom.bodyTextLength > 0) && (dom.elements ?? 0) <= 5 && !(dom.canvases > 0);
}

// 'proceed' | 'retry' | 'bail' after one navigation attempt.
export function navDecision({ gotoErr = '', docStatus = 0, dom = {}, attempt = 1, maxAttempts = 3 } = {}) {
  if (!gotoErr || docStatus > 0 || !isBlankDom(dom)) return 'proceed';
  if (!isTransientNavError(gotoErr)) return 'bail'; // dead + blank, retrying cannot help (cert etc.)
  return attempt < maxAttempts ? 'retry' : 'bail';
}
