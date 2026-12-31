# AGENTS.md: DEA (Decode Anything)

DEA decodes the public, client-side frontend of a website into a private GitHub repo that agents can read fast.
You are the main user. This file is the contract. `SKILL.md` has the same steps as a recipe.

## Three operations

These map 1:1 to a future MCP front door (`decode`, `status`, `read`). Nothing here changes when it is added.

### 1. decode

A. Live site (no bot wall):

```
POST /repos/shifatmasud/dea/actions/workflows/decode.yml/dispatches
{ "ref": "main", "inputs": { "url": "https://oryzo.ai/", "pages": "", "depth": "", "stages": "", "issue": "" } }
```

This returns 204 with no run id. To get a handle you can poll, prefer B.

B. Through an issue (best for agents: the issue is your handle, and the result is posted on it):

```
POST /repos/shifatmasud/dea/issues
{ "title": "decode https://oryzo.ai/", "body": "pages: /,/about\ndepth: 2" }
```

Body lines are optional: `har:`, `pages:`, `depth:`, `stages:`, `repo:`.

C. HAR import (site has a bot wall): first capture and commit a HAR (see "HAR capture"), then trigger A or B with `har: inputs/<slug>.har`.

Inputs
- `url` (required).
- `har`: path in this repo, such as `inputs/<slug>.har`. It can be `.har.gz` or a folder of parts.
- `pages`: comma list of paths. Default: the exact given URL (path + query + hash seed, so deep links like `/Townscaper/#seed` decode that page, never the origin root); explicit `pages:` overrides. Both forms decode whichever is given: exact URL first, then its bare-entry companion (same path, canonical slash, no query/hash; slashless companion when canonical bare was given; root is one form). Verify opens the entry path, and `dist/` root redirects to a subpath entry. A challenge wall bails the view fast (no hover/scroll/safe-click/start-probe, challenge scripts never published) and reports loud partial. Transient navigation failures (connection timeout/reset class with a blank DOM) retry with backoff and then bail the view fast; a slow page with document/DOM alive never retries. A collect-failed or no-index decode never publishes over a previous good decode (report/artifact only). Single-file asset cap is 90 MB (Unity `.data`/`.wasm` class, under publish/GitHub limits); bigger fails loud with the exact URL.
- `depth`: extra internal pages to BFS-crawl from links on every visited page (same-origin, robots.txt respected, rate-limited, depth-capped). `0` means only the listed pages. Collect classifies after the first root load: simple only on positive website evidence (copy, links/controls, scroll) with no game/heavy signals (Begin/Start, fullscreen canvas, WebGL contexts incl. no-DOM-canvas, loader, WASM, workers); uncertain defaults full careful, reasons+signals in `manifest.collectPlan` (force full: `DEA_FORCE_FULL_COLLECT=1`). Simple collect = root desktop+mobile + up to 3 routes desktop-only, shorter settle/hover/scroll, disclosure safe-clicks only; crawl/bundle scan/verify routes unchanged. Collect also safe-clicks allowlist-only disclosure/tab/accordion/menu controls to load lazy panels — never submit/purchase/delete/logout/auth/external. Collect records every runtime network request (page + workers via CDP, incl. late loader imports), failed requests, loader-stall snapshots, and a SwiftShader WebGL2 probe (`--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`). The assets stage scans bundles for lazy assets (bare relative, base-constant/suffix-dir templates, concat, dynamic import, workers, wasm/ktx2/fonts/media), fetches runtime-required-but-uncaptured URLs, byte-validates known formats, and fails loud `partial` with exact URLs (`assetsMissed`/`runtimeDiff`) when a runtime request is missing or failed. Collect also presses through start screens (Begin/Start/Play DOM control, or canvas lower-centre probes only when the canvas owns the viewport with almost no DOM text/links and no page scroll — a normal website with a hero canvas and no start button skips probing fast; repeated for slow intro animations) so second-stage loader assets (geometries/workers) are requested and captured; the interaction is recorded in `manifest.startInteractions`. The verify stage builds `dist/`, serves it locally, opens it under SwiftShader WebGL2, presses through the start screen the same way, and diffs its requests/console against the OG runtime set; a loader stall, failed request, second stage not reached (OG reached it, decoded did not), or post-start exceptions is `partial`, never silent `done`. Title-screen-only is not gameplay proof. 1:1 parity: captured third-party responses replay locally in the decoded copy (fetch/XHR map in build, incl. redirect-chain starts and WASM-baked URLs); verify flags any remaining live external call as partial. Auto-start games (already in gameplay, Townscaper class) pass only when every signal holds: fullscreen DOM canvas, sustained frames/draws, no DOM Begin ever, no visible loader/spinner, requests quiet through a full probe cycle, and asset closure proven (`manifest.assetClosure`: runtime diff empty, zero unresolved bundle templates); Messenger-class title screens fail closure/coverage and stay loud partial.
- `stages`: comma list from `collect, assets, sourcemaps, detect, split, tokens, webgpu, wasm, workers, audio, canvas, dom, site, verify, report, publish`. Default: all.
- `repo`: output repo name. Default: `<slug>-dea`.
- `issue`: issue number to comment on.

`slug` is the host with dots turned into dashes, without `www.` (oryzo.ai becomes `oryzo-ai`).

### 2. status

- With an issue: read its comments. The final comment holds a machine line `<!-- dea-result {"status":...,"exitCode":...,"repo":...,"run":...} -->`.
- Without one: `GET /repos/shifatmasud/dea/actions/workflows/decode.yml/runs?per_page=5`. The run name is `decode <url>`. When `conclusion` is set, download the `dea-result` artifact (result.json), or read the run's job summary.
- A run takes about 10 to 40 minutes.

`status` values: `done`, `partial` (output exists, but something was skipped, blocked or failed), `failed` (nothing collected).
CLI exit codes: `0` done, `10` partial, `20` failed, `30` publish failed, `2` usage, `1` crash.

### 3. read

The output repo is `https://github.com/shifatmasud/<slug>-dea` (private). Read it from summary to detail, and stop when you have enough:

1. `manifest.json`: schema `dea.manifest/v1` (see `schema/manifest.v1.json`). It holds site, date, source (`live` or `har`), stack, stage statuses, counts, and every file with size and purpose.
2. `report.json` (or `report.md` for people).
3. `modules/index.json`: one line per module, with purpose, bytes and files.
4. `modules/graph.json`: entry points, imports and exports between modules, and the owner module of each shader.
5. The files themselves: `modules/app/*`, `modules/vendor/*`, `shaders/*` (runtime shaders captured live as compiled, indexed with uniforms/hash in `shaders/INDEX.tsv`, vertex/fragment pairing in `shaders/runtime/<page>/programs.json`), `wasm/` (agent-readable WAT at any size: small binaries one `.wat`, large ones chunked gzipped parts + plain `INDEX.tsv` function map; Unity builds also get `wasm/unity.json`), `tokens/tokens.json`, `source/original/*`. For minified app code, `modules/_readable/*` is a reading copy cleaned by webcrack (MIT, optional dep; deobfuscate/unminify/JSX) and Wakaru (Apache-2.0, optional dep; sourcemap name recovery, modern-bundle unpack, transpiler-helper recovery), signal-gated so plain modules skip both tools and rename only (force: `DEA_FORCE_READABLE_TOOLS=1`), skips/fallbacks noted in the rename map with guessed semantic names (rename map: `modules/_readable/rename-map.json`, confidence + evidence per rename; component hints in `modules/index.json`). Guessed names are never original; shipped code is untouched.

Each output repo has its own `AGENTS.md` with this map and its largest modules. Files over 256 KB are split into `.partN` files. Read through the contents API: `GET /repos/shifatmasud/<slug>-dea/contents/<path>`.

## HAR capture (for sites with a bot wall)

Use whatever browser you have. DEA has no capture tool on purpose.

A good HAR
- Start recording before the first load, with "preserve log" on, and reload once so the first requests are in it.
- Scroll the whole page slowly to the bottom, so lazy chunks, shaders, wasm and fonts load. Hover the main controls.
- Visit the 2 to 5 key internal pages (nav links). Skip login, account, cart and checkout pages.
- Response bodies must be included. A HAR without bodies decodes to nothing.
- Export without sensitive data when the browser offers it (Chrome: "Export HAR (sanitized)"). Never sign in to an account for a capture.

Commit it (a browser cannot upload files, so use the GitHub API):

```
PUT /repos/shifatmasud/dea/contents/inputs/<slug>.har
{ "message": "HAR for <slug>", "content": "<base64 of the file>" }
```

The contents API takes files up to about 100 MB. If the HAR is bigger, gzip it (`inputs/<slug>.har.gz`), or split it into valid HAR parts under `inputs/<slug>/part-01.har ...` and pass the folder as `har`.

DEA strips cookies, auth headers and tokens, never copies the HAR into the output, and replays it offline, so runtime stages make no live requests. The report says "source: HAR import".

## Hard rules

- Never solve, click through or bypass a Cloudflare check, a captcha or any bot check. Never turn on captcha solving, stealth or anti-bot options in any browser or service. If a check appears, stop and hand Shifat the live view. He passes it himself as a normal visitor, and then you continue the capture.
- Public, client-side code only. Never touch login, admin, account, checkout or API endpoints. Never send credentials.
- Output repos are private study copies. Never make them public, deploy them or redistribute them.
- Do not touch Vercel or other Shifat projects from DEA.

## Local run

```
npm ci
node bin/dea.mjs decode https://oryzo.ai/ [--har inputs/oryzo-ai.har] [--pages /,/about] [--depth 2] [--stages split,tokens] [--json] [--publish]
```

`--json` prints one JSON result to stdout (logs go to stderr). The result also lands in `out/<slug>.result.json`.

## Deployable output
Every output repo is created private and stays private (publish re-checks and forces private). It is also a static site project at its root:
- `package.json` with `dev`, `build`, `preview`. `npm install && npm run build` writes `dist/` (no dependencies).
- `vercel.json`: framework none, build `npm run build`, output `dist`. Shifat imports the repo into Vercel himself. Agents never touch Vercel.
- The `assets` stage saves images, fonts, media and lazy files (workers, wasm) the page needs; the `site` stage writes the project files and test-builds once.
- `serve-local.mjs` stays as a fallback preview.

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
