// Stage: site. Make the output repo a deploy-ready static project at its root:
// package.json (dev / build / preview), scripts/build.mjs, scripts/preview.mjs, vercel.json, .gitignore.
// Then run the build once into a temp folder as a smoke test. Nothing is deployed here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, write, writeJSON } from '../lib/util.mjs';

export function site(out, cfg) {
  if (!fs.existsSync(path.join(out, 'source', 'manifest.json'))) return { skipped: true, note: 'nothing collected' };
  fs.mkdirSync(path.join(out, 'scripts'), { recursive: true });
  for (const f of ['build.mjs', 'preview.mjs']) fs.copyFileSync(path.join(ROOT, 'templates', 'site', f), path.join(out, 'scripts', f));
  writeJSON(path.join(out, 'package.json'), {
    name: `${cfg.slug}-dea`,
    version: '0.0.0',
    private: true,
    description: `Private DEA snapshot of ${cfg.url}, as a static site.`,
    type: 'module',
    scripts: { dev: 'node scripts/build.mjs && node scripts/preview.mjs', build: 'node scripts/build.mjs', preview: 'node scripts/preview.mjs', 'serve-local': 'node serve-local.mjs' },
    engines: { node: '>=18' },
  });
  writeJSON(path.join(out, 'vercel.json'), {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    framework: null,
    installCommand: 'npm install',
    buildCommand: 'npm run build',
    outputDirectory: 'dist',
    headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }] }],
  });
  write(path.join(out, '.gitignore'), 'node_modules/\ndist/\n');
  // Smoke test: build into a temp folder (never into the output repo).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-dist-'));
  try {
    const log = execFileSync(process.execPath, [path.join(out, 'scripts', 'build.mjs'), tmp], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60000 }).trim().split('\n').pop();
    const ok = fs.existsSync(path.join(tmp, 'index.html'));
    const skipped = +(log.match(/(\d+) skipped/) || [])[1] || 0;
    return { status: ok && !skipped ? 'done' : 'partial', note: !ok ? 'build ran but made no index.html' : skipped ? `build skipped ${skipped} file(s): ${log}` : log, build: 'npm run build', output: 'dist' };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
