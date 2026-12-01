// TaskPilot Browser Relay — background service worker (MV3)
// Polls the local TaskPilot server for the next relay prompt, routes it to a bound
// browser AI tab (by role preference), and posts the extracted response back.
//
// Keep-alive: the chained 2s poll loop's fetch() calls reset the MV3 service-worker
// idle timer (Chrome 116+), so the worker stays alive while Auto-Relay is ON.
// If the worker is ever suspended/restarted, the top-level resume hook restarts the loop.
const SERVER = 'http://127.0.0.1:7860';
const POLL_MS = 2000;
const DELIVERY_HARD_CAP_MS = 360000; // 6 min — matches the content script's hard timeout

// Role binding is a ROUTING PREFERENCE, never a filter that drops work:
// server 'architect' payloads prefer Architect/Reviewer tabs, 'coder' payloads
// prefer Debugger-bound tabs, with a fallback to any live bound tab.
const ROLE_PREF = {
  architect: ['Architect', 'Reviewer', 'Debugger'],
  coder: ['Debugger', 'Reviewer', 'Architect'],
};

let loopRunning = false;
let busy = false; // one in-flight delivery at a time

async function getStore() {
  return chrome.storage.local.get({ autoRelay: false, bindings: [], heartbeat: {} });
}

async function heartbeat(patch) {
  const { heartbeat: hb } = await getStore();
  await chrome.storage.local.set({ heartbeat: { ...hb, ...patch, at: Date.now() } });
}

async function tabAlive(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return !!tab && !tab.discarded && /^https?:/i.test(tab.url || '');
  } catch {
    return false;
  }
}

async function findBinding(bindings, prefs) {
  for (const role of prefs) {
    for (const b of bindings.filter((x) => x.role === role)) {
      if (await tabAlive(b.tabId)) return b;
    }
  }
  for (const b of bindings) {
    if (await tabAlive(b.tabId)) return b;
  }
  return null;
}

async function deliverToTab(binding, payloadText, flags, taskId) {
  const requestId = 'req-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  busy = true;
  await heartbeat({ status: 'delivering', taskId, tabId: binding.tabId, requestId });
  try {
    await chrome.tabs.sendMessage(binding.tabId, { type: 'TASKPILOT_PROMPT', requestId, text: payloadText, flags: flags || {} });
  } catch {
    // content script not loaded in that tab yet (extension reloaded / fresh tab) → inject + retry once
    try {
      await chrome.scripting.executeScript({ target: { tabId: binding.tabId }, files: ['content.js'] });
      await sleep(400);
      await chrome.tabs.sendMessage(binding.tabId, { type: 'TASKPILOT_PROMPT', requestId, text: payloadText, flags: flags || {} });
    } catch (e) {
      busy = false;
      await heartbeat({ status: 'delivery-failed', lastError: String(e.message || e) });
      return false;
    }
  }
  // The result comes back asynchronously as TASKPILOT_RESULT (clears `busy`).
  // Hard cap so a crashed tab can never wedge the relay permanently.
  setTimeout(() => { busy = false; }, DELIVERY_HARD_CAP_MS);
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollOnce() {
  const { autoRelay, bindings } = await getStore();
  if (!autoRelay) return;
  if (busy) { await heartbeat({ status: 'busy', serverOk: true }); return; }
  if (!bindings.length) { await heartbeat({ status: 'no-binding', serverOk: true }); return; }

  let data;
  try {
    const res = await fetch(SERVER + '/api/relay/next-prompt', { signal: AbortSignal.timeout(8000) });
    data = await res.json();
    if (!data.ok) throw new Error(data.error || 'server returned not-ok');
    await heartbeat({ serverOk: true, status: data.payload ? ('payload:' + data.target_role) : (data.reason || 'idle') });
  } catch (e) {
    await heartbeat({ serverOk: false, status: 'server-unreachable', lastError: String(e.message || e) });
    return;
  }

  if (!data.payload) {
    // gates: idle / paused / operator-question / approval-required — nothing for the bridge
    return;
  }
  if (data.flags?.approval_required) {
    await heartbeat({ status: 'approval-required', taskId: data.task_id });
    return;
  }

  const prefs = ROLE_PREF[data.target_role] || ROLE_PREF.architect;
  const binding = await findBinding(bindings, prefs);
  if (!binding) {
    await heartbeat({ status: 'no-live-binding', lastError: 'No live bound tab — re-bind in the popup.' });
    return;
  }

  let text = data.payload;
  if (data.flags?.new_chat_required && data.summary) {
    // context window guard fired: prepend the compressed summary to the fresh chat
    text = data.summary + '\n\n---\n\n' + text;
  }
  await deliverToTab(binding, text, data.flags || {}, data.task_id);
}

// ================= Command Bridge lane (any site, matched by URL/title) =================
// Independent of the legacy architect/coder relay: always polls while the server is up.
// One in-flight command per tab; the reply is posted to /api/bridge/browser-result.
const bridgeInFlight = new Map(); // tabId → { id, at }
const NEW_CHAT_URL = {
  'chatgpt.com': 'https://chatgpt.com/',
  'chat.openai.com': 'https://chatgpt.com/',
  'gemini.google.com': 'https://gemini.google.com/app',
  'claude.ai': 'https://claude.ai/new',
  'chat.z.ai': 'https://chat.z.ai/',
  'aistudio.google.com': 'https://aistudio.google.com/prompts/new_chat',
};

async function listHttpTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((t) => /^https?:/i.test(t.url || '') && !t.discarded && !String(t.url).startsWith(SERVER));
}

function tabMatches(tab, needle) {
  const n = String(needle || '').toLowerCase();
  return !!n && ((tab.url || '').toLowerCase().includes(n) || (tab.title || '').toLowerCase().includes(n));
}

async function waitTabComplete(tabId, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete') return true;
    } catch { return false; }
    await sleep(300);
  }
  return false;
}

async function postBridgeResult(body) {
  try {
    await fetch(SERVER + '/api/bridge/browser-result', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    await heartbeat({ status: 'bridge-result-post-failed', lastError: String(e.message || e) });
  }
}

async function bridgePollOnce() {
  // stale in-flight guard (crashed tab / navigated away)
  for (const [tabId, f] of bridgeInFlight) {
    if (Date.now() - f.at > DELIVERY_HARD_CAP_MS) bridgeInFlight.delete(tabId);
  }
  const tabs = await listHttpTabs();
  let data;
  try {
    const res = await fetch(SERVER + '/api/bridge/browser-next', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ tabs: tabs.map((t) => ({ id: t.id, title: (t.title || '').slice(0, 120), url: (t.url || '').slice(0, 200), active: t.active })) }),
      signal: AbortSignal.timeout(8000),
    });
    data = await res.json();
  } catch {
    return; // server down — legacy loop reports that in the heartbeat
  }
  const cmd = data?.command;
  if (!cmd) return;

  const candidates = tabs.filter((t) => tabMatches(t, cmd.urlMatch) && !bridgeInFlight.has(t.id));
  const tab = candidates.find((t) => t.active) || candidates.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (!tab) {
    await postBridgeResult({ id: cmd.id, ok: false, error: `No open tab matches "${cmd.urlMatch}" — open that site in this Chrome window first.` });
    return;
  }
  bridgeInFlight.set(tab.id, { id: cmd.id, at: Date.now() });
  await heartbeat({ status: 'bridge-delivering', bridgeCommand: cmd.id, tabId: tab.id });

  try {
    if (cmd.newChat) {
      const host = new URL(tab.url).host.replace(/^www\./, '');
      const url = NEW_CHAT_URL[host];
      if (url) { await chrome.tabs.update(tab.id, { url }); await sleep(500); await waitTabComplete(tab.id); await sleep(1500); }
    }
    const msg = { type: 'TASKPILOT_PROMPT', requestId: 'bridge:' + cmd.id, bridgeId: cmd.id, text: cmd.text, flags: {} };
    try {
      await chrome.tabs.sendMessage(tab.id, msg);
    } catch {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await sleep(400);
      await chrome.tabs.sendMessage(tab.id, msg);
    }
  } catch (e) {
    bridgeInFlight.delete(tab.id);
    await postBridgeResult({ id: cmd.id, ok: false, error: `Could not reach the tab "${tab.title}": ${e.message || e}` });
  }
}

function startLoop() {
  if (loopRunning) return;
  loopRunning = true;
  const tick = async () => {
    try {
      await pollOnce();
    } catch (e) {
      heartbeat({ lastError: String(e.message || e) }).catch(() => {});
    }
    try {
      await bridgePollOnce();
    } catch (e) {
      heartbeat({ lastError: 'bridge: ' + String(e.message || e) }).catch(() => {});
    }
    setTimeout(tick, POLL_MS); // chained fetches keep the service worker alive
  };
  tick();
}

// ---- message hub: popup commands + content-script results ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'TASKPILOT_RESULT' && msg.bridgeId) {
      if (sender?.tab?.id != null) bridgeInFlight.delete(sender.tab.id);
      await postBridgeResult({ id: msg.bridgeId, ok: !!msg.ok, text: msg.text || '', error: msg.error || null, tab: msg.tab || null });
      await heartbeat({ status: 'bridge-result-sent', bridgeCommand: msg.bridgeId });
      sendResponse({ ok: true });
      return;
    }

    if (msg?.type === 'TASKPILOT_RESULT') {
      busy = false;
      if (msg.ok) {
        try {
          const res = await fetch(SERVER + '/api/relay/browser-response', {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ text: msg.text, duration_ms: msg.duration_ms ?? null, via: 'extension' }),
          });
          const j = await res.json();
          if (!j.ok) throw new Error(j.error || 'server rejected the response');
          await heartbeat({ status: 'response-sent', lastResult: j.result?.type || 'ok' });
        } catch (e) {
          await heartbeat({ status: 'response-post-failed', lastError: String(e.message || e) });
        }
      } else {
        await heartbeat({ status: 'delivery-error', lastError: msg.error || 'unknown content-script error' });
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg?.type === 'TASKPILOT_SET_AUTORELAY') {
      await chrome.storage.local.set({ autoRelay: !!msg.value });
      if (msg.value) startLoop();
      sendResponse({ ok: true });
      return;
    }

    if (msg?.type === 'TASKPILOT_BIND') {
      const { bindings } = await getStore();
      let site = 'unknown';
      try {
        const tab = await chrome.tabs.get(msg.tabId);
        site = new URL(tab.url || '').host || 'unknown';
      } catch { /* tab vanished */ }
      const next = bindings.filter((b) => b.tabId !== msg.tabId).concat({ tabId: msg.tabId, role: msg.role, site, boundAt: Date.now() });
      await chrome.storage.local.set({ bindings: next });
      sendResponse({ ok: true, bindings: next });
      return;
    }

    if (msg?.type === 'TASKPILOT_UNBIND') {
      const { bindings } = await getStore();
      const next = bindings.filter((b) => b.tabId !== msg.tabId);
      await chrome.storage.local.set({ bindings: next });
      sendResponse({ ok: true, bindings: next });
      return;
    }

    if (msg?.type === 'TASKPILOT_PING_TAB') {
      try {
        const r = await chrome.tabs.sendMessage(msg.tabId, { type: 'TASKPILOT_PING' });
        sendResponse(r);
      } catch (e) {
        sendResponse({ ok: false, error: 'Content script not reachable — reload the tab or re-bind (the relay injects it automatically).' });
      }
      return;
    }

    sendResponse({ ok: false, error: 'unknown message type' });
  })();
  return true; // async sendResponse
});

// resume the loop after browser/SW restarts when auto-relay was ON
chrome.runtime.onStartup.addListener(() => startLoop());
chrome.runtime.onInstalled.addListener(() => startLoop());
getStore().then(({ autoRelay }) => { if (autoRelay) startLoop(); });

// MV3 safety net: if Chrome ever suspends the worker, an alarm wakes it and restarts the
// poll loop (the chained fetch loop normally keeps it alive on its own).
chrome.alarms?.create('taskpilot-keepalive', { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener((a) => { if (a.name === 'taskpilot-keepalive') startLoop(); });
startLoop();
