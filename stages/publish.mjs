// Stage: publish. Push the output folder to a PRIVATE repo <owner>/<slug>-dea (created private if missing).
// Uses the gh CLI: locally it uses Shifat's gh login; in Actions it uses GH_TOKEN (the DEA_TOKEN secret).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { log, readJSON } from '../lib/util.mjs';
import { publishBlockReason } from '../lib/publish-guard.mjs';

const sh = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28, ...o }).trim();

export async function publish(out, cfg, { repo: repoArg, results = [] } = {}) {
  // Issue #33 guard: never replace a previous good decode with a failed one.
  const manifest = readJSON(path.join(out, 'source', 'manifest.json'));
  const blocked = publishBlockReason(results, manifest);
  if (blocked) {
    log(`publish skipped: ${blocked}; previous decode preserved`);
    return { status: 'partial', skipped: true, pushed: false, repo: null, visibility: 'private', note: `publish skipped: ${blocked}; previous decode preserved` };
  }
  const owner = process.env.DEA_OWNER || sh('gh', ['api', 'user', '-q', '.login']);
  const name = repoArg || cfg.repo || `${cfg.slug}-dea`;
  const full = `${owner}/${name}`;
  let exists = true;
  try { sh('gh', ['repo', 'view', full, '--json', 'name']); } catch (e) { exists = false; }
  if (!exists) {
    sh('gh', ['repo', 'create', full, '--private', '--description', `DEA decode of ${cfg.url} (private study copy)`, '--disable-wiki']);
    log(`created private repo ${full}`);
  }
  const vis = sh('gh', ['repo', 'view', full, '--json', 'visibility', '-q', '.visibility']);
  if (vis !== 'PRIVATE') { sh('gh', ['repo', 'edit', full, '--visibility', 'private', '--accept-visibility-change-consequences']); log(`made ${full} private`); }
  try { sh('gh', ['auth', 'setup-git']); } catch (e) {}
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-pub-'));
  const url = `https://github.com/${full}.git`;
  let cloned = false;
  try { sh('git', ['clone', '--depth', '1', url, tmp]); cloned = true; } catch (e) { sh('git', ['init', '-q', '-b', 'main', tmp]); sh('git', ['-C', tmp, 'remote', 'add', 'origin', url]); }
  for (const f of fs.readdirSync(tmp)) if (f !== '.git') fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
  fs.cpSync(out, tmp, { recursive: true, filter: (src) => { try { return !fs.statSync(src).isFile() || fs.statSync(src).size < 95e6; } catch (e) { return false; } } });
  fs.writeFileSync(path.join(tmp, '.gitattributes'), '* -text\n');
  const g = (...a) => sh('git', ['-C', tmp, ...a]);
  g('config', 'user.name', process.env.GIT_AUTHOR_NAME || 'DEA');
  g('config', 'user.email', process.env.GIT_AUTHOR_EMAIL || `${owner}@users.noreply.github.com`);
  g('add', '-A');
  let changed = true;
  try { g('diff', '--cached', '--quiet'); changed = false; } catch (e) {}
  if (changed) {
    g('commit', '-q', '-m', `DEA decode of ${cfg.url} (${new Date().toISOString().slice(0, 10)})`);
    const branch = cloned ? g('rev-parse', '--abbrev-ref', 'HEAD') : 'main';
    g('push', '-q', 'origin', `HEAD:${branch}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  return { repo: `https://github.com/${full}`, visibility: 'private', pushed: changed };
}
