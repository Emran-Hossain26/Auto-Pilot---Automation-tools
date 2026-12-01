# TaskPilot v2.0 — ধাপে ধাপে গাইড (বাংলা)

> English version: [GUIDE-EN.md](GUIDE-EN.md)

TaskPilot **যেকোনো ব্রাউজার ট্যাব আর যেকোনো ডেস্কটপ অ্যাপের মধ্যে, দুই দিকেই** কমান্ড আদান-প্রদান করে:

- 🌐 **ব্রাউজার ট্যাব** — Gemini, Google AI Studio, ChatGPT, Claude, Z.ai, অথবা লেখার বক্স আছে এমন যেকোনো ওয়েবসাইট। Chrome এক্সটেনশন কমান্ড পৌঁছে দেয়, উত্তর নিজে থেকেই তুলে আনে।
- 🖥️ **ডেস্কটপ অ্যাপ** — ZCode, Notepad, VS Code, যেকোনো ইনস্টল করা অ্যাপ। **ঘোস্ট ড্রাইভার** মাউস নাড়িয়ে কমান্ড টাইপ করে, আর চাইলে অ্যাপের উত্তর কপি করে ফেরত আনে।

---

## পর্ব ১ — সব কিছু চালু করা (প্রতিবার)

তিনটা জিনিস খুলবেন। কাজ চলার সময় এগুলো খোলা রাখবেন।

**১. সার্ভার** (একটা PowerShell উইন্ডোতে, `D:\Automation tools` ফোল্ডারের ভেতরে):

```powershell
node server.mjs
```

**২. ঘোস্ট ড্রাইভার** (আরেকটা PowerShell উইন্ডো, একই ফোল্ডার) — ডেস্কটপ অ্যাপের জন্য লাগে:

```powershell
python gui-agent/ghost_driver.py
```

> শুধু প্রথমবার: `pip install -r gui-agent/requirements.txt`

**৩. ড্যাশবোর্ড** — Chrome-এ খুলুন: **http://127.0.0.1:7860**

ড্যাশবোর্ডের উপরের স্ট্যাটাস পিলগুলো দেখুন:

| পিল | সবুজ মানে | সবুজ না হলে |
|---|---|---|
| **Server** | ড্যাশবোর্ড কানেক্টেড | `node server.mjs` চালান |
| **Desktop driver** | ঘোস্ট ড্রাইভার চলছে | `python gui-agent/ghost_driver.py` চালান |
| **Desktop locked / minimized** (হলুদ) | — | Remote Desktop উইন্ডো সামনে আনুন, স্ক্রিন আনলক করুন |
| **Extension** | Chrome এক্সটেনশন কাজ করছে | পর্ব ৫ দেখুন |

> ⚠️ **Remote Desktop-এর জন্য জরুরি:** TaskPilot যখন টাইপ করবে, তখন RDP উইন্ডো **খোলা রাখবেন, minimize করবেন না**। RDP minimize থাকলে Windows চুপচাপ সব মাউস/কিবোর্ড ইনপুট ফেলে দেয়। TaskPilot এটা ধরতে পারে, তখন ফেল না করে অপেক্ষা করে।

---

## পর্ব ২ — Notepad দিয়ে প্রথম লাইভ টেস্ট (ডেস্কটপ)

### ধাপ ১ — Notepad খুলুন
**Win + R** চাপুন, `notepad` লিখুন, Enter চাপুন।

### ধাপ ২ — Notepad-কে এন্ডপয়েন্ট হিসেবে যোগ করুন
1. ড্যাশবোর্ড → **🔀 Bridge** ট্যাব → **Endpoints** কার্ড → **＋ Add**
2. **🖥️ Desktop app** বেছে নিন
3. পূরণ করুন:
   - **Name:** `Notepad`
   - **Window title contains:** `Notepad` (টিপস: **List open windows** চাপলে খোলা সব উইন্ডোর নাম দেখা যায়)
   - **After typing:** `Read the reply back`
   - **Wait before reading:** `3` · **Stable for:** `2`
4. **💾 Save endpoint** চাপুন

### ধাপ ৩ — ক্যালিব্রেট করুন (কোথায় টাইপ করবে সেটা দেখিয়ে দেওয়া)
1. Notepad কার্ডে **🎯 Input** চাপুন → উপরে হলুদ বার আসবে: *"press F8"*
2. মাউস **Notepad-এর সাদা লেখার জায়গার উপর** রাখুন → কিবোর্ডে **F8** চাপুন
3. কার্ডে সবুজ ট্যাগ দেখাবে **input @ x,y** ✓
4. **🎯 Output** চাপুন → একই সাদা জায়গায় মাউস রাখুন → **F8** (এখান থেকেই উত্তর পড়া হবে)

> ক্যালিব্রেশন বাতিল করতে F8-এর বদলে **Esc** চাপুন।

### ধাপ ৪ — কমান্ড পাঠান (হাত সরিয়ে রাখুন!)
1. **Send to:** `Notepad` · বক্সে লিখুন: `Hello TaskPilot`
2. **➤ Send** চাপুন (অথবা **Ctrl + Enter**)
3. **প্রায় ১০ সেকেন্ড মাউস বা কিবোর্ড ছোঁবেন না।**

যা দেখার কথা:
- উপরে নীল বার: *"Driver is working on Notepad — don't touch the mouse"*
- মাউস নিজে নিজে Notepad-এ গিয়ে `Hello TaskPilot` টাইপ করবে, Enter চাপবে
- **Live activity**-তে: `Typing…` → `Waiting reply` → সবুজ **Done**

Notepad কোনো "উত্তর" দেয় না, তাই Reply খালি থাকবে — এটাই স্বাভাবিক। এই টেস্টে দেখা হচ্ছে টাইপিং ঠিকমতো কাজ করে কিনা।

### ধাপ ৫ — ক্যাপচার টেস্ট (ডেস্কটপ → TaskPilot)
1. **Send to:** `Notepad` → **Mode:** **📋 Capture its text**
2. **📋 Capture** চাপুন — আবার হাত সরিয়ে রাখুন
3. **Live activity**-তে শেষ হওয়া কমান্ডে ক্লিক করুন → **Reply** বক্সে Notepad-এর লেখা দেখাবে

তুলে আনা লেখা **"Then forward the reply to"** দিয়ে যেকোনো জায়গায় পাঠাতে পারবেন, অথবা **↪ Use reply as new command** চাপতে পারবেন।

---

## পর্ব ৩ — আসল কোডিং অ্যাপ (ZCode) সেটআপ

1. **🔀 Bridge → ＋ Add → 🖥️ Desktop app**
   - Name: `ZCode` · Window title: `ZCode`
   - After typing: `Read the reply back` · Wait: `20`–`60` (কোডিংয়ে সময় লাগে) · Stable for: `6`
   - চাইলে **Standing instruction**, যেমন: *"You are the coder. Apply the change, then reply with a short summary."*
2. **🎯 Input** → মাউস **ZCode-এর প্রম্পট বক্সের উপর** → **F8**
3. **🎯 Output** → মাউস **যেখানে ZCode উত্তর দেখায় সেখানে** → **F8**
4. টেস্ট: `Reply with the word PONG` পাঠান, হাত সরিয়ে রাখুন।

### পুরনো "Coding relay" ক্যালিব্রেশন ঠিক করুন
পুরনো ক্যালিব্রেশন একটা **Gemini ব্রাউজার উইন্ডোতে** সেট করা, তাই Ghost Mode ZCode-এ টাইপ করতে পারছে না।
**📋 Coding relay** ট্যাব → **🎯 Calibrate coder** → মাউস **ZCode-এর ইনপুট বক্সের উপর** → **F8**।
ঠিক হলে বাটনের নিচের কমলা সতর্কবার্তা চলে যাবে।

---

## পর্ব ৪ — চেইন: ব্রাউজার ↔ ডেস্কটপ নিজে নিজে

**Auto-forward route** একটা এন্ডপয়েন্টের উত্তরকে আরেকটা এন্ডপয়েন্টে নতুন কমান্ড হিসেবে পাঠিয়ে দেয়।

উদাহরণ লুপ — Gemini পরিকল্পনা করে, ZCode কোড লেখে, Gemini রিভিউ করে:
1. **Auto-forward routes → ＋ Add route**
   - From `Gemini` → To `ZCode` · Template: `Implement this:\n{{reply}}`
2. দ্বিতীয় রুট: From `ZCode` → To `Gemini` · Template: `Review this result. Reply DONE if finished:\n{{reply}}`
3. প্রথম কমান্ডটা Gemini-তে পাঠান — বাকি চেইন নিজেই চলবে।

চেইন নিজে থেকে থামবে যখন:
- উত্তরের শেষ লাইনে **stop word** থাকবে (ডিফল্ট `DONE`)
- **max hops**-এ পৌঁছাবে (ডিফল্ট ৬)
- একই লেখা ফিরে ফিরে আসবে (echo guard)

কোনো রুট থামাতে **⏸ Disable**, সব থামাতে উপরে ডানে **⏸ Pause all**, টাইপিং সঙ্গে সঙ্গে বন্ধ করতে **⏹ Stop driver**।

---

## পর্ব ৫ — ব্রাউজার ট্যাব (Chrome এক্সটেনশন)

### এক্সটেনশন ইনস্টল / রিলোড
1. Chrome → `chrome://extensions` → **Developer mode** চালু করুন
2. **Load unpacked** → `D:\Automation tools\browser-extension` ফোল্ডার বেছে নিন
3. আগে থেকে ইনস্টল করা? TaskPilot কার্ডে **↻ Reload** চাপুন (প্রতিটা আপডেটের পর লাগে)
4. ড্যাশবোর্ডের পিল সবুজ হবে: **Extension · N tabs**

### ব্রাউজার এন্ডপয়েন্ট যোগ করা
1. Chrome-এ সাইটটা খুলে লগইন করুন (যেমন `gemini.google.com`, `aistudio.google.com`, `chatgpt.com`, `claude.ai`)
2. **🔀 Bridge → ＋ Add → 🌐 Browser tab**
   - Name: `Gemini` · **Tab URL or title contains:** `gemini.google.com`
   - চাইলে: **Start a fresh chat for every command**
3. এক্সটেনশন মিলে যাওয়া ট্যাব দেখলে কার্ডে দেখাবে **tab open ✓**
4. **▶ Test** চাপুন → ট্যাবে *"reply with PONG"* যাবে, উত্তর Live activity-তে আসবে

| সাইট | URL match-এ লিখবেন |
|---|---|
| Gemini | `gemini.google.com` |
| Google AI Studio | `aistudio.google.com` |
| ChatGPT | `chatgpt.com` |
| Claude | `claude.ai` |
| Z.ai | `chat.z.ai` |
| অন্য যেকোনো সাইট | তার URL বা ট্যাব টাইটেলের একটা অংশ |

> **Google AI Studio** সাপোর্ট নতুন যোগ হয়েছে — এক্সটেনশন রিলোড করে একবার **▶ Test** চাপুন, আপনার অ্যাকাউন্টে কাজ করছে কিনা নিশ্চিত হতে।

---

## পর্ব ৬ — AI provider & API (ঐচ্ছিক)

শুধু **Coding relay-এর অটো মোড** API ব্যবহার করে। Bridge-এর জন্য **কোনো API key লাগে না**।

1. **⚙️ Settings → AI provider & API**
2. **① Choose your AI** — একটা কার্ডে ক্লিক করুন (Gemini, OpenAI, Claude, DeepSeek, Groq, OpenRouter, Ollama, Custom)। সঙ্গে সঙ্গে মডেলের লিস্ট আসবে।
3. **② API key** — **Get a key ↗** চেপে key বানান, পেস্ট করুন। আসল মডেল লিস্ট নিজে থেকেই লোড হবে।
4. **③ Model** — ড্রপডাউন থেকে বেছে নিন (অথবা **✏️ Type a model id…**)
5. **🔌 Test (no save)** → দেখার কথা *"✅ Working — … answered OK"*
6. **💾 Save provider**

> ⚠️ আপনার এখনকার `GEMINI_API_KEY` **Google বাতিল করে দিচ্ছে (HTTP 401)**। **https://aistudio.google.com/apikey** থেকে নতুন key বানান (এটা `AIza…` দিয়ে শুরু হয়), পেস্ট করুন, Test করুন, Save করুন। আর একটা আসল মডেল বেছে নিন — `gemini-4-hydrogen` আসল মডেল না।

Key শুধু লোকাল `.env` ফাইলে থাকে। কখনো চ্যাটে বা স্ক্রিনশটে key দেবেন না।

---

## পর্ব ৭ — কমান্ড পাঠানোর আরও উপায়

**কমান্ড লাইন** (সার্ভার চালু থাকতে হবে):

```powershell
node taskpilot.mjs endpoints
```

```powershell
node taskpilot.mjs send zcode "Add a subtract function" --wait
```

অপশন: `--clipboard` (ক্লিপবোর্ডের লেখা পাঠায়) · `--forward gemini` (উত্তর আরেক জায়গায় পাঠায়) · `--capture` (ডেস্কটপ অ্যাপের লেখা পড়ে) · `--wait` (উত্তর দেখায়)।

**হটকি** — যেকোনো জায়গায় লেখা কপি করে **Ctrl + Alt + S** চাপলে সেটা নির্দিষ্ট এন্ডপয়েন্টে চলে যাবে:

```powershell
powershell -ExecutionPolicy Bypass -File hotkeys.ps1 -SendTo gemini
```

---

## সমস্যা হলে

| যা দেখছেন | কারণ | সমাধান |
|---|---|---|
| **Desktop locked / minimized** | RDP উইন্ডো minimize বা স্ক্রিন লক | RDP উইন্ডো সামনে আনুন — অপেক্ষায় থাকা কমান্ড নিজে থেকেই চলবে |
| **stopped by you (human mouse moved)** | ড্রাইভার টাইপ করার সময় মাউস নড়েছে (নিরাপত্তার জন্য থেমে যায়) | **↻ Send again** চাপুন, হাত সরিয়ে রাখুন |
| **window '…' not found** | অ্যাপ বন্ধ, বা টাইটেল মিলছে না | অ্যাপ খুলুন; এন্ডপয়েন্ট এডিট (✎) করে টাইটেলের ছোট, স্থির একটা অংশ দিন |
| **input not calibrated** (লাল ট্যাগ) | এখনো 🎯 Input সেট হয়নি | 🎯 Input → মাউস রাখুন → F8 |
| **no matching tab open** | Chrome-এ সাইটটা খোলা নেই | এক্সটেনশন আছে এমন Chrome উইন্ডোতে সাইটটা খুলুন |
| **Extension offline** | এক্সটেনশন লোড/রিলোড হয়নি | পর্ব ৫ — Load unpacked / ↻ Reload |
| **Desktop driver off** | ড্রাইভারের উইন্ডো বন্ধ | `python gui-agent/ghost_driver.py` |
| **Server offline** (লাল বার) | সার্ভার বন্ধ | `node server.mjs` |
| F8 চাপলে কিছু হয় না | ড্রাইভার চলছে না, অথবা RDP minimize | Desktop driver পিল সবুজ কিনা দেখুন |

**নিরাপত্তা:** ড্রাইভার টাইপ করার সময় মাউস ১৫ পিক্সেলের বেশি নড়ালে বা **Esc** চাপলে সঙ্গে সঙ্গে থেমে যায় — থেমে যাওয়া কমান্ডে কখনো Enter চাপা হয় না।
