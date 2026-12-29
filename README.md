# DEA (Decode Anything)

Shifat's private, white-hat frontend decoder. It takes a public site (live, or from a HAR he captured) and produces a private repo with readable modules, a module graph, shaders, wasm, design tokens and runtime notes. It is built for AI agents first.

- Agents: read `AGENTS.md` (contract) or `SKILL.md` (recipe).
- One-time setup: move `workflows/decode.yml` to `.github/workflows/decode.yml` (needs a token with the workflow scope, or the GitHub web editor).
- Trigger: the `decode` workflow (workflow_dispatch, or an issue titled `decode <url>`).
- Output schema: `schema/manifest.v1.json`.
- Setup: add a `DEA_TOKEN` repo secret (a token that can create private repos and push). Without it, runs still work and the output is kept as a run artifact.

Client-side code only. No logins, no backends, no bot-wall bypass. Output repos are private study copies.
