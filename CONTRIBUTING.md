# Contributing to TaskPilot

Thanks for wanting to help! Bug reports, ideas, docs fixes and code are all welcome.

## Ways to contribute

- **Report a bug** — easiest from the dashboard: **Help & feedback → Report a problem**. It fills in your version, OS and redacted logs. Or open an [issue](https://github.com/Emran-Hossain26/Auto-Pilot---Automation-tools/issues/new/choose).
- **Suggest a feature** — open a *Suggest a feature* issue and describe the problem it solves for you.
- **Improve the docs** — the English and Bangla guides (`GUIDE-EN.md`, `GUIDE-BN.md`) always benefit from clearer steps and screenshots.
- **Send code** — see below. For anything bigger than a small fix, open an issue first so we can agree on the approach.

## Development setup

Requirements: **Windows**, **Node.js 18+**, **Python 3.10+** (only for the desktop driver).

```bat
git clone https://github.com/Emran-Hossain26/Auto-Pilot---Automation-tools.git taskpilot
cd taskpilot
node taskpilot.mjs init
pip install -r gui-agent\requirements.txt
npm start                          :: dashboard on http://127.0.0.1:7860
python gui-agent\ghost_driver.py   :: second window — desktop driver
npm test
```

Load the extension from `browser-extension/` via `chrome://extensions` → *Developer mode* → *Load unpacked*. After changing extension files, press **↻ Reload** on its card.

## Project layout

| Path | What lives there |
|---|---|
| `server.mjs` | Local HTTP server + all `/api/*` routes |
| `taskpilot.mjs` | CLI (`init`, `doctor`, `send`, `endpoints`, …) |
| `lib/bridge.js` | Command Bridge: endpoints, commands, routes, executor |
| `lib/relay-engine.js`, `lib/cycle.js`, `lib/state-machine.js` | Coding relay (architect ↔ coding agent) |
| `lib/providers.js` | AI provider adapters (Gemini, OpenAI-compatible, Anthropic) |
| `lib/ghost.js` + `gui-agent/ghost_driver.py` | Desktop typing / reading (Windows GUI automation) |
| `lib/support.js` | Version, update check, redacted diagnostics |
| `browser-extension/` | Chrome extension — `content.js` holds the per-site adapters |
| `dashboard/index.html` | The whole dashboard (HTML + CSS + JS, no build step) |
| `tests/` | `node:test` suites, one process per file (`run-tests.mjs`) |

### Adding support for a new AI website

Site adapters live in `browser-extension/content.js`. Copy an existing adapter (e.g. `ClaudeAdapter`), set `matches(host)`, the input / send-button / generating / assistant-message selectors, and add it to `ADAPTERS`. Unknown sites already fall back to `GenericAdapter`, so a dedicated adapter is only needed when the generic one picks the wrong elements.

## Ground rules for code

- **Zero npm dependencies.** Node built-ins only (`node:http`, `node:fs`, `fetch`, …). This keeps the tool copy-and-run.
- **ES modules**, no build step, no TypeScript compile. Keep the dashboard a single file.
- **Localhost only.** The server binds to `127.0.0.1`; don't add anything that listens publicly.
- **No telemetry.** Never send user data anywhere. Network calls are allowed only to the AI provider the user configured and the read-only update check. Any future usage counting must be **opt-in, off by default, and anonymous**.
- **Never log or return secrets.** API keys stay in `.env`; error messages must not contain keys (see `redact()` in `lib/support.js`).
- **Safety first for GUI automation.** The kill-switch (mouse move / Esc) must always win; never press Enter after an abort.
- **Tests:** add or update a test in `tests/` for behaviour changes. `npm test` must pass.
- **Style:** 2-space indent, single quotes, semicolons, small functions with a short comment where the *why* isn't obvious.

## Pull requests

1. Fork the repo and create a branch: `git checkout -b fix/short-description`.
2. Make your change, run `npm test`, and try it in the dashboard.
3. Open a pull request and fill in the template. Screenshots help a lot for UI changes (light and dark).
4. Keep PRs focused — one fix or feature per PR.

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md). Please be kind and constructive.
