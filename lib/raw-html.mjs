// Raw page HTML capture. Issue #41: Island is one 82MB UTF-16LE HTML file
// served as charset=utf-8. The old in-page fetch().text() with a 15s abort
// died on it, manifest.pages stayed empty, and collect failed with
// "no page could be collected" even though the document loaded fine.
// Fetch from Node instead (no page-memory copy), allow huge documents
// real time, and transcode UTF-16 BOM documents to UTF-8 text so every
// later stage (split/site/verify) sees normal HTML.
export function decodeHtmlBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  return buf.toString('utf8');
}

export async function fetchRawHtml(url, { timeoutMs = 180000 } = {}) {
  const res = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/html,*/*' } });
  if (!res.ok) throw new Error(`raw html fetch HTTP ${res.status}`);
  return decodeHtmlBuffer(Buffer.from(await res.arrayBuffer()));
}
