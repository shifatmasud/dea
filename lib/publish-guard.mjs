// Publish guard (issue #33): a failed decode must never overwrite the
// previous good decode in the output repo. Publish replaces the whole repo
// tree, so collect-failed / no-page / no-index output is kept as report +
// artifact only. A partial-but-real decode (pages collected, index built)
// still publishes, exactly as before.
export function publishBlockReason(results = [], manifest = null) {
  const collect = results.find((r) => r.stage === 'collect');
  if (collect && !collect.ok) return `collect failed (${collect.error || 'no page could be collected'})`;
  const pages = manifest && manifest.pages ? Object.keys(manifest.pages).length : 0;
  if (!pages) return 'no page was collected';
  const site = results.find((r) => r.stage === 'site');
  if (site && (!site.ok || /no index\.html/.test(site.note || ''))) return 'site build made no index.html';
  return '';
}
