# TaskPilot

[![MIT license](https://img.shields.io/badge/license-MIT-6a7bff)](LICENSE)
![Windows](https://img.shields.io/badge/platform-Windows-0b7bc4)
![Node 18+](https://img.shields.io/badge/node-18%2B-3ecf8e)
![Zero dependencies](https://img.shields.io/badge/npm%20dependencies-0-3ecf8e)
[![Opt-in installs](https://img.shields.io/endpoint?url=https%3A%2F%2Ftaskpilot-installs.emranhossain-it.workers.dev%2Fbadge)](https://taskpilot-installs.emranhossain-it.workers.dev/stats)

**A local command bridge between any browser tab and any desktop app.** Send a prompt to Gemini, ChatGPT, Claude or AI Studio in your browser, have the answer typed into a desktop coding agent like ZCode or Cursor, and send its result back for review — automatically, in both directions, with no API keys required.

![TaskPilot dashboard — dark theme](docs/screenshots/bridge-dark.png)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/bridge-light.png" alt="Bridge — light theme"></td>
    <td width="50%"><img src="docs/screenshots/activity-detail-dark.png" alt="Activity feed with a captured reply and log"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/add-endpoint-dark.png" alt="Adding a desktop app endpoint"></td>
    <td><img src="docs/screenshots/settings-dark.png" alt="AI provider settings"></td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/mobile-dark.png" alt="Mobile, dark" width="240">
  &nbsp;&nbsp;
  <img src="docs/screenshots/mobile-light.png" alt="Mobile, light" width="240">
</p>

### What it does

- **Browser ↔ desktop routing** — browser tabs are driven by a Chrome extension; desktop apps by a small Python driver that types into the calibrated input box and reads the answer back.
- **Auto-forward routes** — chain endpoints (e.g. *Gemini → ZCode → Gemini*) with a stop word, a hop limit and an echo guard so loops always end.
- **Coding relay** — task-by-task workflow between an architect model and a local coding agent, with approval gates, loop guards and a live pipeline view.
- **Any AI provider** — Gemini (AI Studio or Vertex keys), OpenAI, Anthropic, DeepSeek, Groq, OpenRouter, Ollama, or any OpenAI-compatible URL.
- **Safe by default** — runs only on `127.0.0.1`, keys stay in a local `.env`, and moving the mouse or pressing Esc instantly stops desktop typing.
- **Zero npm dependencies** — plain Node.js; light and dark themes; works on desktop and mobile screens.

### How the coding relay fits in

```
 Architect (AI Studio / any API)         GLM (ZCode, project folder)
        │ ▲                                       │ ▲
        │ │ tasks / questions                     │ │ task files
        ▼ │                                       ▼ │
   ┌────────────────────────────────────────────────────┐
   │        TaskPilot  (local, zero-dependency)         │
   │  capture (hotkey/clipboard/browser-tab) → tasks →  │
   │  per-app inbox/outbox → report relay → dashboard   │
   └────────────────────────────────────────────────────┘
```

## Quick start

Requires **Windows**, **Node.js 18+**, and **Python 3.10+** (only for typing into desktop apps).

```bat
git clone https://github.com/Emran-Hossain26/Auto-Pilot---Automation-tools.git taskpilot && cd taskpilot
node taskpilot.mjs init                     :: creates config.json + .env
pip install -r gui-agent\requirements.txt   :: desktop driver dependencies
npm start                                   :: dashboard → http://127.0.0.1:7860
python gui-agent\ghost_driver.py            :: (second window) desktop driver
npm test                                    :: 63 tests
```

Then load `browser-extension/` in Chrome (`chrome://extensions` → Developer mode → Load unpacked).

> 📘 **Step-by-step guides:** [English](GUIDE-EN.md) · [বাংলা](GUIDE-BN.md)

## 🔀 Command Bridge (v2.0) — any browser tab ↔ any desktop app

Dashboard → **Bridge** tab. Works in both directions, with no API key:

1. **Start**: `node server.mjs` + `python gui-agent/ghost_driver.py` (desktop typing) + load `browser-extension/` in Chrome (`chrome://extensions` → Developer mode → Load unpacked).
2. **Add endpoints**: 🌐 *Browser tab* (URL contains e.g. `gemini.google.com`, `aistudio.google.com`, `chatgpt.com`, `claude.ai`, or any site) and 🖥️ *Desktop app* (window title contains e.g. `ZCode`).
3. **Calibrate** each desktop app once: 🎯 Input (hover the text box → F8); for read-back also 🎯 Output (hover the answer area → F8).
4. **Send** a command to any endpoint, optionally "then forward the reply to …", or add **auto-forward routes** (A's reply → B). Chains stop on the stop word (`DONE`), at max hops, or when text bounces back.

Also: `node taskpilot.mjs send <endpoint> "text" [--wait] [--clipboard] [--forward <id>] [--capture]`, and the hotkey `hotkeys.ps1 -SendTo <endpoint>` (Ctrl+Alt+S → clipboard to that endpoint).

> Desktop typing needs a **visible, unlocked desktop**. With a minimized Remote Desktop window, Windows drops injected input. TaskPilot detects this, shows "Desktop locked / minimized", and waits instead of failing. Moving the mouse or pressing Esc during typing stops it (kill-switch).

## Two modes

- **Manual** (default, no API key): architect lives in AI Studio; select reply → Ctrl+C → hotkey `Ctrl+Alt+A` (or paste in dashboard) → task dispatched to the app's inbox. GLM report → **Run Cycle** → copied to clipboard → paste back into AI Studio.
- **Auto**: configure provider/model/key in **Dashboard → Settings** (Gemini, any OpenAI-compatible endpoint — OpenAI/DeepSeek/Groq/OpenRouter/Ollama — or Anthropic). Then `node taskpilot.mjs cycle --watch` runs the whole loop: report → architect review → next task. Architect questions pause the loop for the human (human-in-the-loop).

## Highlights

- **Any API, any model** — provider adapters, config-driven, model names never hard-coded
- **App routing** — register any number of project folders; each gets `taskpilot\inbox` + `taskpilot\outbox` + a copy of the GLM protocol
- **Browser tab reader** — list real Chrome/Edge tabs and turn page/selection content into tasks (CDP, isolated profile)
- **Dashboard** — tasks, architect conversation, browser tabs, apps, settings; localhost-only
- **Safety** — API keys only in local `.env`; architect output is treated as a work spec, never as permission to override agent safety rules; pause/kill switch; destructive commands stay behind agent permission gates
- **Zero dependencies** — Node built-ins only; copy the folder to another machine and it just runs

Full step-by-step walkthrough (Bangla): [README-bn.md](README-bn.md).

## Privacy & support

- **No tracking by default.** TaskPilot never sends your data anywhere — it runs on `127.0.0.1` and only talks to the AI providers *you* configure.
- **Opt-in install count (off by default).** If you turn on *Settings → About & support → Share an anonymous install count*, TaskPilot sends exactly two things, once per version: a random ID created on your PC and the version number. No name, e-mail, IP address, settings, prompts or logs. Turning it off deletes the ID. The counter is a ~60-line [Cloudflare Worker](telemetry-worker/worker.js) you can read, and the [totals are public](https://taskpilot-installs.emranhossain-it.workers.dev/stats).
- **Update check:** the dashboard reads the latest public release from GitHub (sends nothing about you). Turn it off in *Settings → About & support*.
- **Found a bug or have an idea?** Use **Help & feedback** in the dashboard — it opens a pre-filled GitHub issue with redacted diagnostics that you review before submitting. Or open one directly: [Issues](https://github.com/Emran-Hossain26/Auto-Pilot---Automation-tools/issues/new/choose).

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, project layout and ground rules, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) — free to use, modify and share, including commercially. Keep the copyright notice.

---

*Built with the help of AI tools: [Google AI Studio](https://aistudio.google.com) and [Claude](https://claude.ai) by Anthropic.*
