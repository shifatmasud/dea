# DEA (Decode Anything)

Shifat's private, white-hat frontend decoder. It takes a public site (live, or from a HAR he captured) and produces a private repo with readable modules, a module graph, shaders, wasm, design tokens and runtime notes. It is built for AI agents first.

- Agents: read `AGENTS.md` (contract) or `SKILL.md` (recipe).
- One-time setup: move `workflows/decode.yml` to `.github/workflows/decode.yml` (needs a token with the workflow scope, or the GitHub web editor).
- Trigger: the `decode` workflow (workflow_dispatch, or an issue titled `decode <url>`).
- Output schema: `schema/manifest.v1.json`.
- Setup: add a `DEA_TOKEN` repo secret (a token that can create private repos and push). Without it, runs still work and the output is kept as a run artifact.

Client-side code only. No logins, no backends, no bot-wall bypass. Output repos are private study copies.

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
