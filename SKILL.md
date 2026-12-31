---
name: dea-decode
description: Decode a website's public frontend with DEA. Trigger a run, wait for it, then read the private output repo from summary to detail. Use when Shifat says "decode <url>".
---

# Decode a site with DEA

Repo: `shifatmasud/dea`. The full contract is in `AGENTS.md`.

1. **Check for a wall.** Open the site once in your browser. If a Cloudflare check or captcha shows, do not solve or bypass it. Hand Shifat the live view so he passes it himself, then go to step 2B. If there is no wall, go to step 2A.
2. **Trigger.**
   - A. Live: open an issue in `shifatmasud/dea` titled `decode <url>`, with optional body lines `pages: /,/about` and `depth: 2`.
   - B. HAR: record with preserve log on, reload, scroll the whole page, and visit 2 to 5 key internal pages. Keep bodies included and use a sanitized export. Never sign in. Commit it through the GitHub contents API to `inputs/<slug>.har` (gzip it if it is over about 100 MB). Then open the issue with the body line `har: inputs/<slug>.har`.
   - Without issues: `POST .../actions/workflows/decode.yml/dispatches` with the same inputs.
3. **Wait.** Poll the issue comments every few minutes (a run takes about 10 to 40 minutes). The last comment has `<!-- dea-result {...} -->` with `status`, `exitCode`, `repo` and `run`.
4. **Read** `https://github.com/shifatmasud/<slug>-dea` in this order: `manifest.json`, `report.json`, `modules/index.json`, `modules/graph.json`, then only the files you need. Files over 256 KB come as `.partN` files.
5. **Report** to Shifat in a few short lines: the status, the stack, the counts (modules, shaders, tokens), what was skipped and why, and the repo link.

Status is `done`, `partial` or `failed`. On `partial`, say which stage and why (from `manifest.json` stages). On `failed`, read the run log, and offer the HAR route if collect was blocked.

## Success bar

Any web game, website, and authless client-side web app must work with DEA:
success means `done` only after the decoded copy verifies working (collect,
assets, site build, and verify all pass, including crawled routes and the
second stage behind a start screen, or proven auto-start with asset closure). `partial` is a defect to fix in the
loop, never a faked success and never an acceptable final for an in-scope
target. The fixture matrix in `test/fixtures.test.mjs` proves the classes it
covers (plain/multi-page, SPA history and hash routes, hero canvas,
localStorage and authless form apps, same-origin iframe, media, API GET
replay, lazy chunks, worker, WASM, DOM/off-centre/keyboard start) — it does
not prove literally every site. Out of scope, named plainly when hit:
server-side state, auth, DRM, bot walls (never bypassed), and cross-origin
secrets.
Transient navigation failures (connection timeout/reset class with a blank DOM) retry with backoff and then bail the view fast; a slow page with document/DOM alive never retries. A collect-failed or no-index decode never publishes over a previous good decode (report/artifact only).
Both forms decode whichever is given: exact URL first, then its bare-entry companion (same path, canonical slash, no query/hash; slashless companion when canonical bare was given; root is one form).
