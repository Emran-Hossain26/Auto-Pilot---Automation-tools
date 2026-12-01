# TaskPilot v2.0 — Step-by-Step Guide (English)

> Bangla version: [GUIDE-BN.md](GUIDE-BN.md)

TaskPilot sends commands **between any browser tab and any desktop app, in both directions**:

- 🌐 **Browser tab** — Gemini, Google AI Studio, ChatGPT, Claude, Z.ai, or any website with a text box. Delivered by the Chrome extension; the answer is captured automatically.
- 🖥️ **Desktop app** — ZCode, Notepad, VS Code, any installed app. The **ghost driver** moves the mouse, types the command, and can copy the app's answer back.

---

## Part 1 — Start everything (every time)

Open three things. Keep them running while you work.

**1. The server** (in a PowerShell window, inside `D:\Automation tools`):

```powershell
node server.mjs
```

**2. The ghost driver** (a second PowerShell window, same folder) — needed for desktop apps:

```powershell
python gui-agent/ghost_driver.py
```

> First time only: `pip install -r gui-agent/requirements.txt`

**3. The dashboard** — open in Chrome: **http://127.0.0.1:7860**

Check the status pills at the top of the dashboard:

| Pill | Green means | If not green |
|---|---|---|
| **Server** | dashboard is connected | start `node server.mjs` |
| **Desktop driver** | ghost driver is running | start `python gui-agent/ghost_driver.py` |
| **Desktop locked / minimized** (yellow) | — | bring the Remote Desktop window to the front, unlock the screen |
| **Extension** | Chrome extension is polling | see Part 5 |

> ⚠️ **Important for Remote Desktop:** keep the RDP window **open and not minimized** while TaskPilot types. With a minimized RDP window Windows silently drops all mouse/keyboard input. TaskPilot detects this and waits instead of failing.

---

## Part 2 — First live test with Notepad (desktop)

### Step 1 — Open Notepad
Press **Win + R**, type `notepad`, press Enter.

### Step 2 — Add Notepad as an endpoint
1. Dashboard → **🔀 Bridge** tab → **Endpoints** card → **＋ Add**
2. Choose **🖥️ Desktop app**
3. Fill in:
   - **Name:** `Notepad`
   - **Window title contains:** `Notepad` (tip: **List open windows** shows every open window title)
   - **After typing:** `Read the reply back`
   - **Wait before reading:** `3` · **Stable for:** `2`
4. Click **💾 Save endpoint**

### Step 3 — Calibrate (tell TaskPilot where to type)
1. On the Notepad card click **🎯 Input** → a yellow bar appears: *"press F8"*
2. Move the mouse over **Notepad's white writing area** → press **F8**
3. The card now shows a green tag **input @ x,y** ✓
4. Click **🎯 Output** → same white area → **F8** (this is where the answer is read from)

> Press **Esc** instead of F8 to cancel a calibration.

### Step 4 — Send a command (hands off!)
1. **Send to:** `Notepad` · type: `Hello TaskPilot`
2. Click **➤ Send** (or press **Ctrl + Enter**)
3. **Do not touch the mouse or keyboard for ~10 seconds.**

What you should see:
- A blue bar: *"Driver is working on Notepad — don't touch the mouse"*
- The mouse glides to Notepad, types `Hello TaskPilot`, presses Enter
- **Live activity:** `Typing…` → `Waiting reply` → green **Done**

Notepad never "answers", so the Reply is empty — that is expected. The test proves the typing works.

### Step 5 — Capture test (desktop → TaskPilot)
1. **Send to:** `Notepad` → **Mode:** **📋 Capture its text**
2. Click **📋 Capture** — hands off again
3. Click the finished command in **Live activity** → the **Reply** box shows Notepad's text

You can forward a captured text anywhere with **"Then forward the reply to"**, or press **↪ Use reply as new command**.

---

## Part 3 — Set up your real coding app (ZCode)

1. **🔀 Bridge → ＋ Add → 🖥️ Desktop app**
   - Name: `ZCode` · Window title: `ZCode`
   - After typing: `Read the reply back` · Wait: `20`–`60` (coding takes time) · Stable for: `6`
   - Optional **Standing instruction**, e.g. *"You are the coder. Apply the change, then reply with a short summary."*
2. **🎯 Input** → hover **ZCode's prompt box** → **F8**
3. **🎯 Output** → hover **the area where ZCode shows its answers** → **F8**
4. Test: send `Reply with the word PONG` and keep hands off.

### Fix the old "Coding relay" calibration
The old calibration points at a **Gemini browser window**, so Ghost Mode cannot type into ZCode.
**📋 Coding relay** tab → **🎯 Calibrate coder** → hover **ZCode's input box** → **F8**.
The orange warning under the buttons disappears when it is correct.

---

## Part 4 — Chains: browser ↔ desktop automatically

An **auto-forward route** sends one endpoint's reply to another endpoint as a new command.

Example loop — Gemini plans, ZCode codes, Gemini reviews:
1. **Auto-forward routes → ＋ Add route**
   - From `Gemini` → To `ZCode` · Template: `Implement this:\n{{reply}}`
2. Add a second route: From `ZCode` → To `Gemini` · Template: `Review this result. Reply DONE if finished:\n{{reply}}`
3. Send the first command to Gemini — the chain runs by itself.

A chain stops automatically when:
- the reply ends with the **stop word** (default `DONE`)
- it reaches **max hops** (default 6)
- the same text bounces back (echo guard)

Use **⏸ Disable** on a route to pause it, **⏸ Pause all** (top right) to stop everything, **⏹ Stop driver** to abort typing immediately.

---

## Part 5 — Browser tabs (Chrome extension)

### Install / reload the extension
1. Chrome → `chrome://extensions` → turn on **Developer mode**
2. **Load unpacked** → select `D:\Automation tools\browser-extension`
3. Already installed? Click **↻ Reload** on the TaskPilot card (needed after every update)
4. The dashboard pill turns green: **Extension · N tabs**

### Add a browser endpoint
1. Open the site in Chrome and log in (e.g. `gemini.google.com`, `aistudio.google.com`, `chatgpt.com`, `claude.ai`)
2. **🔀 Bridge → ＋ Add → 🌐 Browser tab**
   - Name: `Gemini` · **Tab URL or title contains:** `gemini.google.com`
   - Optional: **Start a fresh chat for every command**
3. The card shows **tab open ✓** when the extension sees a matching tab
4. Press **▶ Test** → the tab receives *"reply with PONG"* and the answer appears in Live activity

| Site | URL match |
|---|---|
| Gemini | `gemini.google.com` |
| Google AI Studio | `aistudio.google.com` |
| ChatGPT | `chatgpt.com` |
| Claude | `claude.ai` |
| Z.ai | `chat.z.ai` |
| Any other site | part of its URL or tab title |

> **Google AI Studio** support is new — reload the extension, then press **▶ Test** once to confirm it works on your account.

---

## Part 6 — AI provider & API (optional)

Only the **Coding relay's auto mode** uses an API. The Bridge needs **no API key**.

1. **⚙️ Settings → AI provider & API**
2. **① Choose your AI** — click a card (Gemini, OpenAI, Claude, DeepSeek, Groq, OpenRouter, Ollama, Custom). The model list appears immediately.
3. **② API key** — click **Get a key ↗**, create a key, paste it. The live model list loads automatically.
4. **③ Model** — pick from the dropdown (or **✏️ Type a model id…**)
5. **🔌 Test (no save)** → expect *"✅ Working — … answered OK"*
6. **💾 Save provider**

> ⚠️ Your current `GEMINI_API_KEY` is **rejected by Google (HTTP 401)**. Create a new key at **https://aistudio.google.com/apikey** (it starts with `AIza…`), paste it, Test, Save. Also pick a real model — `gemini-4-hydrogen` is not one.

Keys are stored only in the local `.env` file. Never paste keys into chats or screenshots.

---

## Part 7 — Other ways to send commands

**Command line** (server must be running):

```powershell
node taskpilot.mjs endpoints
```

```powershell
node taskpilot.mjs send zcode "Add a subtract function" --wait
```

Options: `--clipboard` (send clipboard text) · `--forward gemini` (forward the reply) · `--capture` (read a desktop app's text) · `--wait` (print the reply).

**Hotkey** — copy text anywhere, press **Ctrl + Alt + S**, it goes to the chosen endpoint:

```powershell
powershell -ExecutionPolicy Bypass -File hotkeys.ps1 -SendTo gemini
```

---

## Troubleshooting

| What you see | Why | Fix |
|---|---|---|
| **Desktop locked / minimized** | RDP window minimized or screen locked | bring RDP window to the front — queued commands continue by themselves |
| **stopped by you (human mouse moved)** | the mouse moved while the driver was typing (safety kill-switch) | click **↻ Send again**, keep hands off |
| **window '…' not found** | the app is closed or the title doesn't match | open the app; edit the endpoint (✎) and use a shorter, stable title part |
| **input not calibrated** (red tag) | no 🎯 Input point yet | 🎯 Input → hover → F8 |
| **no matching tab open** | the site isn't open in Chrome | open the site in the Chrome window with the extension |
| **Extension offline** | extension not loaded / not reloaded | Part 5 — Load unpacked / ↻ Reload |
| **Desktop driver off** | driver window closed | `python gui-agent/ghost_driver.py` |
| **Server offline** (red bar) | server stopped | `node server.mjs` |
| F8 does nothing | the driver isn't running, or RDP is minimized | check the Desktop driver pill is green |

**Safety:** while the driver types, moving the mouse more than 15 px or pressing **Esc** stops it instantly — Enter is never pressed on an aborted command.
