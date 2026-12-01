// TaskPilot — ব্রাউজার ট্যাব রিডার (Chrome DevTools Protocol দিয়ে আসল ব্রাউজার থেকে)
// Chrome/Edge যেভাবে চালু থাকতে হবে: --remote-debugging-port=<cdpPort> --user-data-dir=<profile>
// (`taskpilot browser start` ঠিক এভাবেই চালু করে)
import { wsConnect, wsRequest } from './ws.js';

async function fetchJson(url, timeoutMs = 4000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${url}`);
  return res.json();
}

export function cdpUnreachableError(cdpPort) {
  return new Error(
    `Cannot connect to the browser tab reader (port ${cdpPort}).\n` +
    `  → Start it first: node taskpilot.mjs browser start\n` +
    `  → Then log in once to any site you need (e.g. aistudio.google.com) in THAT browser — the profile remembers it.`
  );
}

export async function listTabs(cdpPort) {
  let arr;
  try {
    arr = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
  } catch {
    throw cdpUnreachableError(cdpPort);
  }
  return arr
    .filter((t) => t.type === 'page')
    .map((t, i) => ({ index: i, id: t.id, title: t.title || '(no title)', url: t.url, ws: t.webSocketDebuggerUrl }));
}

const READ_EXPRESSION = `(() => ({
  title: document.title,
  url: location.href,
  text: (document.body ? document.body.innerText : '').slice(0, 20000),
  selection: (String(window.getSelection()) || '').slice(0, 5000)
}))()`;

export async function readTab(cdpPort, index) {
  const tabs = await listTabs(cdpPort);
  const tab = tabs.find((t) => t.index === Number(index));
  if (!tab) throw new Error(`Tab #${index} not found (${tabs.length} tabs total)`);
  if (!tab.ws) throw new Error(`Tab #${index} has no WebSocket URL`);

  const ws = await wsConnect(tab.ws);
  try {
    const reply = await wsRequest(ws, {
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression: READ_EXPRESSION, returnByValue: true },
    });
    if (reply.error) throw new Error(`CDP error: ${reply.error.message}`);
    const value = reply?.result?.result?.value;
    if (!value) throw new Error('Could not read tab content (empty response)');
    return { ...tab, ...value };
  } finally {
    ws.close();
  }
}

// ট্যাবের কনটেন্ট → টাস্ক বডি আকারে গুছিয়ে দেওয়া
export function tabToTaskBody(tab, extraPrompt = '') {
  const parts = [];
  if (extraPrompt && extraPrompt.trim()) parts.push(`**Instruction:** ${extraPrompt.trim()}\n`);
  parts.push(`**Source tab:** ${tab.title} — <${tab.url}>`);
  if (tab.selection && tab.selection.trim()) {
    parts.push(`**Selection:**\n\n${tab.selection.trim()}`);
  } else {
    parts.push(`**Page content:**\n\n${(tab.text || '').trim()}`);
  }
  return parts.join('\n\n');
}
