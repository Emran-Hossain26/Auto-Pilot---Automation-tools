# 🛩️ TaskPilot Browser Relay — Chrome Extension (Manifest V3)

Bridges AI chats **already open in your browser** — ChatGPT, Gemini, Claude, Z.ai — to the
local TaskPilot relay (`http://127.0.0.1:7860`). **Zero paid APIs**: the extension reads the
queued prompt from your own TaskPilot server, types it into the bound AI tab, waits for the
answer to finish streaming, extracts it cleanly, and posts it back for the next relay cycle.

```
TaskPilot server ⇄ background.js (poll 2s) ⇄ content.js (per-site DOM adapter) ⇄ ChatGPT / Gemini / Claude / Z.ai tab
```

## 1. Install (Load Unpacked)

1. Start the TaskPilot server: `node server.mjs` (from `D:\Automation tools`).
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** → select this `browser-extension` folder.
5. Pin the extension (🧩 puzzle icon → 🛩️ pin) — its popup is your control panel.

Works in Chrome, Edge, Brave, and other Chromium browsers (Edge: `edge://extensions`).

## 2. Daily Use

1. Open the AI site you want as your **Architect** (e.g. `gemini.google.com`) and log in as usual.
2. Click the 🛩️ icon → choose role **Architect** → **Bind tab** → toggle **Auto-Relay** ON.
3. In the TaskPilot dashboard, send a task/brief as usual.
4. The extension types the prompt into the bound tab automatically, waits for the full
   streamed answer (stop-button gone + text stable for 2.5s), and posts the extracted
   Markdown — code fences preserved — back to the server.
5. Optionally bind a second tab (e.g. ChatGPT as **Debugger**) for coder-side payloads.

### Roles (routing preference — never a hard filter)

| Server payload | Preferred bound role |
|---|---|
| `architect` (review / plan) | **Architect** → Reviewer → Debugger |
| `coder` (task execution) | **Debugger** → Reviewer → Architect |

A payload is always delivered to *some* live bound tab — the role only decides priority,
so work is never lost because of a label. One bound tab handles everything.

### Context Window Guard

When TaskPilot's session guard fires, the next prompt arrives with `new_chat_required` +
a compressed project-state summary. The adapter clicks **New Chat** on that site and
injects the summary + prompt as the first message of the fresh session.

## 3. Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest — permissions + host permissions (localhost + AI domains) |
| `background.js` | Service worker: 2s poll, role routing, delivery, result POST, heartbeat |
| `content.js` | Resilient per-site DOM adapters (ChatGPT / Gemini / Claude / Z.ai) |
| `popup.html` / `popup.js` | Control panel: heartbeat, auto-relay toggle, tab binding |

## 4. Security

- Talks **only** to `http://127.0.0.1:7860` — nothing leaves your machine except what you
  already type into those AI sites yourself.
- No API keys, no accounts, no analytics. The server's approval gate and pause switch
  still apply: `approval-required` payloads are not auto-answered by the bridge.

## 5. Troubleshooting

| Symptom | Fix |
|---|---|
| Popup shows "Server unreachable" | Start the server: `node server.mjs`; check the port (7860) |
| "delivery-failed / content script not reachable" | Reload the AI tab, or press **Bind tab** again (auto-injects) |
| Prompt typed but nothing sent | The site changed its submit button — see below |
| Response extracted empty / messy | Selector drift — update the selectors (below), then reload the extension |
| Extension seems asleep | Re-toggle Auto-Relay; the loop auto-resumes after browser restarts |

### When a site changes its UI (selector drift)

All selectors live as **fallback chains** at the top of each adapter class in
`content.js` (`getInput / getSubmitButton / GENERATING_SEL / assistantSelector`).
Open the site, inspect the real input/button/message elements, add the working selector
to the **front** of the relevant array, save, then hit ↻ on `chrome://extensions`.
The completion detector (`stop button` + `2.5s DOM stabilization`) rarely needs changes.

### Verifying a binding

Press **Ping** next to a binding: it should answer with the adapter name (e.g. `Gemini`)
and whether the prompt input was found.
