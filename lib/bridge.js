// TaskPilot — Command Bridge: any BROWSER tab ↔ any DESKTOP app, both directions.
//
//   Endpoint  = a place commands can be sent to.
//     • browser: an open tab whose URL/title contains `urlMatch` (delivered by the
//                Chrome extension, reply captured automatically)
//     • desktop: an installed app window (title contains `windowTitle`), typed into by the
//                ghost driver at the calibrated `input` point; the reply is read back by
//                Ctrl+A/Ctrl+C at the calibrated `output` point (reply: 'read') or skipped.
//   Command   = one message to one endpoint: queued → sending → waiting-reply → done | failed
//   Route     = "when <from> replies, forward the reply to <to>" (template, stop word, max hops)
//
// The desktop lane is strictly serial (one OS mouse/keyboard); the browser lane runs in
// parallel (one in-flight command per browser endpoint). Everything is persisted to
// data/bridge.json so a server restart never loses the queue.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonAtomic } from './config.js';
import { log } from './log.js';
import { bus } from './events.js';
import { driverRequest, ghostDriverHealth } from './ghost.js';
import { similarity } from './anti-echo.js';

const BRIDGE_FILE = () => path.join(DATA_DIR, 'bridge.json');
const MAX_COMMANDS = 300;
const BROWSER_TIMEOUT_MS = 7 * 60 * 1000;
const DESKTOP_JOB_TIMEOUT_MS = 3 * 60 * 1000;
export const OPERATOR = 'operator';

// ---------- persistence ----------

function emptyStore() {
  return { endpoints: [], routes: [], commands: [], seq: 0 };
}

export function loadBridge() {
  const s = readJson(BRIDGE_FILE(), null) || emptyStore();
  s.endpoints ||= [];
  s.routes ||= [];
  s.commands ||= [];
  s.seq ||= s.commands.length;
  return s;
}

function saveBridge(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (s.commands.length > MAX_COMMANDS) {
    // keep every unfinished command, trim the oldest finished ones
    const open = s.commands.filter((c) => !isFinal(c.status));
    const done = s.commands.filter((c) => isFinal(c.status)).slice(-(MAX_COMMANDS - open.length));
    s.commands = [...done, ...open].sort((a, b) => a.seq - b.seq);
  }
  writeJsonAtomic(BRIDGE_FILE(), s);
  bus.emit('bridge-change', { at: Date.now() });
}

function mutate(fn) {
  const s = loadBridge();
  const out = fn(s);
  saveBridge(s);
  return out;
}

const nowIso = () => new Date().toISOString();
const isFinal = (st) => ['done', 'failed', 'cancelled'].includes(st);

function slug(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9ঀ-৿]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// ---------- endpoints ----------

function normalizeEndpoint(input, existing = {}) {
  const kind = input.kind ?? existing.kind;
  if (!['browser', 'desktop'].includes(kind)) throw new Error('Endpoint kind must be "browser" or "desktop"');
  const name = String(input.name ?? existing.name ?? '').trim();
  if (!name) throw new Error('Endpoint name is required');
  const ep = {
    ...existing,
    id: existing.id || slug(name) || `ep-${Date.now()}`,
    name,
    kind,
    instruction: String(input.instruction ?? existing.instruction ?? ''),
    updatedAt: nowIso(),
    createdAt: existing.createdAt || nowIso(),
  };
  if (kind === 'browser') {
    ep.urlMatch = String(input.urlMatch ?? existing.urlMatch ?? '').trim();
    if (!ep.urlMatch) throw new Error('Browser endpoint needs a URL match (e.g. gemini.google.com)');
    ep.newChat = Boolean(input.newChat ?? existing.newChat ?? false);
  } else {
    ep.windowTitle = String(input.windowTitle ?? existing.windowTitle ?? '').trim();
    if (!ep.windowTitle) throw new Error('Desktop endpoint needs a window title (part of the title bar text)');
    ep.reply = ['read', 'none'].includes(input.reply ?? existing.reply) ? (input.reply ?? existing.reply) : 'none';
    ep.submit = (input.submit ?? existing.submit ?? true) !== false;
    ep.fast = Boolean(input.fast ?? existing.fast ?? false);
    ep.replyWaitSec = clampNum(input.replyWaitSec ?? existing.replyWaitSec, 2, 900, 20);
    ep.stableSec = clampNum(input.stableSec ?? existing.stableSec, 2, 120, 6);
    ep.input = existing.input || null;
    ep.output = existing.output || null;
  }
  return ep;
}

function clampNum(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function saveEndpoint(input) {
  return mutate((s) => {
    const idx = input.id ? s.endpoints.findIndex((e) => e.id === input.id) : -1;
    if (idx >= 0) {
      s.endpoints[idx] = normalizeEndpoint(input, s.endpoints[idx]);
      log(`Bridge: endpoint updated — ${s.endpoints[idx].id}`);
      return s.endpoints[idx];
    }
    const ep = normalizeEndpoint(input);
    let id = ep.id;
    for (let i = 2; s.endpoints.some((e) => e.id === id) || id === OPERATOR; i++) id = `${ep.id}-${i}`;
    ep.id = id;
    s.endpoints.push(ep);
    log(`Bridge: endpoint added — ${ep.id} (${ep.kind})`);
    return ep;
  });
}

export function removeEndpoint(id) {
  return mutate((s) => {
    const before = s.endpoints.length;
    s.endpoints = s.endpoints.filter((e) => e.id !== id);
    if (s.endpoints.length === before) throw new Error(`Unknown endpoint: ${id}`);
    s.routes = s.routes.filter((r) => r.from !== id && r.to !== id);
    for (const c of s.commands) {
      if (c.to === id && !isFinal(c.status)) failCmd(c, 'endpoint removed');
    }
    log(`Bridge: endpoint removed — ${id}`);
    return { ok: true };
  });
}

/** Per-endpoint calibration (fixes the single global calibration slot). */
export function saveEndpointCalibration(endpointId, slot, { x, y, windowTitle }) {
  if (!['input', 'output'].includes(slot)) throw new Error('slot must be input | output');
  return mutate((s) => {
    const ep = s.endpoints.find((e) => e.id === endpointId);
    if (!ep) throw new Error(`Unknown endpoint: ${endpointId}`);
    if (ep.kind !== 'desktop') throw new Error('Only desktop endpoints are calibrated');
    ep[slot] = { x: Math.round(Number(x)), y: Math.round(Number(y)), capturedTitle: String(windowTitle || ''), at: nowIso() };
    ep.updatedAt = nowIso();
    log(`Bridge: ${endpointId} ${slot} calibrated @ ${ep[slot].x},${ep[slot].y} ("${ep[slot].capturedTitle}")`);
    return ep;
  });
}

function getEndpoint(s, id) {
  return s.endpoints.find((e) => e.id === id) || null;
}

// ---------- routes ----------

export function saveRoute(input) {
  return mutate((s) => {
    const from = String(input.from || '');
    const to = String(input.to || '');
    if (!getEndpoint(s, from)) throw new Error(`Route "from" must be an endpoint (got "${from}")`);
    if (!getEndpoint(s, to)) throw new Error(`Route "to" must be an endpoint (got "${to}")`);
    if (from === to) throw new Error('A route cannot forward an endpoint to itself');
    const route = {
      id: input.id || `rt-${Date.now().toString(36)}`,
      from,
      to,
      enabled: input.enabled !== false,
      template: String(input.template || '{{reply}}'),
      stopWord: String(input.stopWord ?? 'DONE').trim(),
      maxHops: clampNum(input.maxHops, 1, 50, 6),
      updatedAt: nowIso(),
    };
    const idx = s.routes.findIndex((r) => r.id === route.id);
    if (idx >= 0) s.routes[idx] = route; else s.routes.push(route);
    log(`Bridge: route ${route.from} → ${route.to} ${route.enabled ? 'enabled' : 'disabled'}`);
    return route;
  });
}

export function removeRoute(id) {
  return mutate((s) => {
    s.routes = s.routes.filter((r) => r.id !== id);
    return { ok: true };
  });
}

// ---------- commands ----------

function addLog(c, msg) {
  c.log ||= [];
  c.log.push({ at: nowIso(), msg });
  if (c.log.length > 40) c.log = c.log.slice(-40);
  c.updatedAt = nowIso();
}

function failCmd(c, error) {
  c.status = 'failed';
  c.error = error;
  c.stage = null;
  addLog(c, `✖ ${error}`);
  log(`Bridge: ${c.id} failed — ${error}`);
}

/**
 * Queue a command.  { to, text, from?, forwardTo?, readOnly? }
 *  - forwardTo: one-off "then send the reply to <endpoint>"
 *  - readOnly : desktop only — skip typing, just capture the output area (desktop → X)
 */
export function sendCommand({ to, text, from = OPERATOR, forwardTo = null, readOnly = false, chainId = null, hop = 0, routeId = null }) {
  return mutate((s) => {
    const ep = getEndpoint(s, to);
    if (!ep) throw new Error(`Unknown target endpoint: "${to}"`);
    const body = String(text || '');
    if (!readOnly && !body.trim()) throw new Error('Command text is empty');
    if (readOnly && ep.kind !== 'desktop') throw new Error('Capture (read only) is only for desktop endpoints');
    if (forwardTo && !getEndpoint(s, forwardTo)) throw new Error(`Unknown forward endpoint: "${forwardTo}"`);
    if (forwardTo === to) throw new Error('Cannot forward a reply back to the same endpoint');
    s.seq += 1;
    const c = {
      id: `cmd-${String(s.seq).padStart(4, '0')}`,
      seq: s.seq,
      from,
      to,
      kind: ep.kind,
      text: body,
      readOnly: Boolean(readOnly),
      forwardTo: forwardTo || null,
      chainId: chainId || `ch-${s.seq}`,
      hop,
      routeId,
      status: 'queued',
      stage: null,
      reply: null,
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      log: [],
    };
    addLog(c, readOnly ? `queued: capture text from ${ep.name}` : `queued for ${ep.name} (${body.length} chars)`);
    s.commands.push(c);
    log(`Bridge: ${c.id} ${from} → ${to}${readOnly ? ' (capture)' : ''}`);
    return c;
  });
}

export function cancelCommand(id) {
  return mutate((s) => {
    const c = s.commands.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown command: ${id}`);
    if (isFinal(c.status)) return c;
    c.status = 'cancelled';
    c.stage = null;
    addLog(c, 'cancelled by operator');
    return c;
  });
}

export function retryCommand(id) {
  const s = loadBridge();
  const c = s.commands.find((x) => x.id === id);
  if (!c) throw new Error(`Unknown command: ${id}`);
  return sendCommand({ to: c.to, text: c.text, from: c.from, forwardTo: c.forwardTo, readOnly: c.readOnly });
}

export function clearFinished() {
  return mutate((s) => {
    const before = s.commands.length;
    s.commands = s.commands.filter((c) => !isFinal(c.status));
    return { removed: before - s.commands.length };
  });
}

function composeText(ep, text) {
  const instr = String(ep.instruction || '').trim();
  return instr ? `${instr}\n\n${text}` : text;
}

/** Extract only the NEW part of a desktop window's text after a command was typed. */
export function diffNewText(before, after, sentText = '') {
  const a = String(before || '');
  const b = String(after || '');
  let out;
  if (!a) out = b;
  else if (b.startsWith(a)) out = b.slice(a.length);
  else {
    let i = 0;
    const n = Math.min(a.length, b.length);
    while (i < n && a[i] === b[i]) i++;
    // fall back to the tail when the window re-rendered everything
    out = i > a.length * 0.5 ? b.slice(i) : (b.length > a.length ? b.slice(a.length) : b);
  }
  out = out.replace(/\r\n/g, '\n');
  const sent = String(sentText || '').trim();
  if (sent) {
    const idx = out.indexOf(sent);
    if (idx >= 0 && idx < 200) out = out.slice(idx + sent.length);
  }
  return out.trim();
}

// ---------- completion + routing ----------

function completeWithReply(s, c, reply) {
  c.reply = String(reply ?? '');
  c.status = 'done';
  c.stage = null;
  addLog(c, c.reply ? `✔ reply captured (${c.reply.length} chars)` : '✔ delivered');
  log(`Bridge: ${c.id} done${c.reply ? ` — reply ${c.reply.length} chars` : ''}`);
  forwardReply(s, c);
}

function forwardReply(s, c) {
  if (!c.reply || !c.reply.trim()) return;
  const targets = [];
  if (c.forwardTo) targets.push({ to: c.forwardTo, template: '{{reply}}', stopWord: 'DONE', maxHops: 1, routeId: null });
  for (const r of s.routes) {
    if (r.enabled && r.from === c.to) targets.push({ to: r.to, template: r.template, stopWord: r.stopWord, maxHops: r.maxHops, routeId: r.id });
  }
  for (const t of targets) {
    const ep = getEndpoint(s, t.to);
    if (!ep) continue;
    if (t.stopWord && new RegExp(`(^|\\n)\\s*${t.stopWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i').test(c.reply.trim())) {
      addLog(c, `⏹ stop word "${t.stopWord}" — chain finished, not forwarded to ${ep.name}`);
      continue;
    }
    if (t.routeId && c.hop + 1 > t.maxHops) {
      addLog(c, `⏹ max hops (${t.maxHops}) reached — not forwarded to ${ep.name}`);
      continue;
    }
    // anti-echo: never bounce the same content back and forth
    const prevToTarget = [...s.commands].reverse().find((x) => x.chainId === c.chainId && x.to === t.to);
    if (prevToTarget && similarity(prevToTarget.text, c.reply) >= 0.85) {
      addLog(c, `⏹ echo guard — reply is ~the same as what ${ep.name} got before; chain stopped`);
      continue;
    }
    const text = t.template.replace(/\{\{\s*reply\s*\}\}/gi, c.reply).replace(/\{\{\s*from\s*\}\}/gi, getEndpoint(s, c.to)?.name || c.to);
    s.seq += 1;
    const next = {
      id: `cmd-${String(s.seq).padStart(4, '0')}`,
      seq: s.seq,
      from: c.to,
      to: t.to,
      kind: ep.kind,
      text,
      readOnly: false,
      forwardTo: null,
      chainId: c.chainId,
      hop: c.hop + 1,
      routeId: t.routeId,
      status: 'queued',
      stage: null,
      reply: null,
      error: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      log: [],
    };
    addLog(next, `queued by ${t.routeId ? 'route' : 'forward'} from ${c.id} (hop ${next.hop})`);
    s.commands.push(next);
    addLog(c, `↪ forwarded to ${ep.name} as ${next.id}`);
    log(`Bridge: ${c.id} reply → ${next.id} (${c.to} → ${t.to})`);
  }
}

// ---------- browser lane (pulled by the extension) ----------

let lastExtensionSeenAt = 0;
let extensionInfo = null;

export function extensionStatus() {
  return { connected: Date.now() - lastExtensionSeenAt < 10000, lastSeenAt: lastExtensionSeenAt || null, info: extensionInfo };
}

/** GET /api/bridge/browser-next — the extension asks for the next browser command. */
export function nextBrowserCommand({ tabs = null } = {}) {
  lastExtensionSeenAt = Date.now();
  if (tabs) extensionInfo = { tabs: Array.isArray(tabs) ? tabs.slice(0, 60) : [], at: nowIso() };
  return mutate((s) => {
    const busyEndpoints = new Set(s.commands.filter((c) => c.kind === 'browser' && c.status === 'sending').map((c) => c.to));
    const c = s.commands.find((x) => x.kind === 'browser' && x.status === 'queued' && !busyEndpoints.has(x.to));
    if (!c) return null;
    const ep = getEndpoint(s, c.to);
    if (!ep) { failCmd(c, 'endpoint missing'); return null; }
    c.status = 'sending';
    c.stage = 'browser';
    c.sentAt = nowIso();
    addLog(c, `→ extension picked it up — delivering to a tab matching "${ep.urlMatch}"`);
    return { id: c.id, text: composeText(ep, c.text), urlMatch: ep.urlMatch, newChat: ep.newChat, endpoint: ep.name };
  });
}

/** POST /api/bridge/browser-result — the extension reports the tab's reply (or error). */
export function browserResult({ id, ok, text, error, tab }) {
  return mutate((s) => {
    const c = s.commands.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown command: ${id}`);
    if (isFinal(c.status)) return c;
    if (tab) addLog(c, `tab: ${String(tab).slice(0, 120)}`);
    if (ok) completeWithReply(s, c, text || '');
    else failCmd(c, error || 'browser delivery failed');
    return c;
  });
}

// ---------- desktop lane (pushed to the ghost driver) ----------

let desktopBusy = false;

async function driverJob(kind, c, ep, point, extra = {}) {
  const r = await driverRequest(kind === 'read' ? '/read' : '/type', {
    method: 'POST',
    timeoutMs: 3000,
    body: {
      jobId: `${c.id}:${extra.stage}`,
      x: point.x,
      y: point.y,
      windowTitle: ep.windowTitle,
      text: extra.text || '',
      submit: ep.submit !== false,
      fast: Boolean(ep.fast),
      hud: { badge: kind === 'read' ? 'blue' : 'green', role: ep.name, label: extra.label },
    },
  });
  if (r?.ok === false) throw new Error(r.error || 'driver rejected the job');
}

/** POST /api/bridge/driver-result — ghost driver finished a job (jobId = cmdId:stage). */
export function driverResult({ jobId, ok, error, text }) {
  const [cmdId, stage] = String(jobId || '').split(':');
  desktopBusy = false; // the driver answered → the GUI lane is free again, whatever happens below
  const s = loadBridge();
  const c = s.commands.find((x) => x.id === cmdId);
  if (!c || isFinal(c.status) || c.stage !== stage) return { ignored: true };
  const ep = getEndpoint(s, c.to);
  if (!ep) { failCmd(c, 'endpoint removed'); saveBridge(s); return { ok: true }; }
  if (!ok) {
    failCmd(c, error || `desktop ${stage} failed`);
    saveBridge(s);
    desktopBusy = false;
    return { ok: true };
  }
  if (stage === 'baseline') {
    c.baseline = text || '';
    c.stage = 'type-pending';
    addLog(c, `baseline read (${(text || '').length} chars)`);
  } else if (stage === 'type') {
    addLog(c, `✔ typed into "${ep?.windowTitle}"${ep?.submit !== false ? ' + Enter' : ''}`);
    if (ep?.reply === 'read' && ep.output) {
      c.status = 'waiting-reply';
      c.stage = 'wait';
      c.readAt = Date.now() + (ep.replyWaitSec || 20) * 1000;
      c.lastRead = null;
      addLog(c, `waiting ${ep.replyWaitSec}s for the app to answer…`);
    } else {
      completeWithReply(s, c, '');
    }
  } else if (stage === 'read') {
    const cur = text || '';
    if (c.readOnly) {
      completeWithReply(s, c, cur.trim());
    } else if (c.lastRead !== null && c.lastRead === cur) {
      completeWithReply(s, c, diffNewText(c.baseline, cur, composeText(ep, c.text)));
    } else if (Date.now() - new Date(c.sentAt || c.createdAt).getTime() > (ep.replyWaitSec + 600) * 1000) {
      completeWithReply(s, c, diffNewText(c.baseline, cur, composeText(ep, c.text)));
      addLog(c, 'reply still changing after 10 min — captured what was there');
    } else {
      c.lastRead = cur;
      c.status = 'waiting-reply';
      c.stage = 'wait';
      c.readAt = Date.now() + (ep.stableSec || 6) * 1000;
      addLog(c, `output still changing (${cur.length} chars) — re-checking in ${ep.stableSec}s`);
    }
  }
  saveBridge(s);
  desktopBusy = false;
  return { ok: true };
}

/** Human kill-switch during a bridge job. */
export function driverInterrupted(jobId, reason) {
  const [cmdId] = String(jobId || '').split(':');
  const s = loadBridge();
  const c = s.commands.find((x) => x.id === cmdId);
  if (!c || isFinal(c.status)) return false;
  failCmd(c, `stopped by you (${reason})`);
  saveBridge(s);
  desktopBusy = false;
  return true;
}

let desktopJobStartedAt = 0;

async function tickDesktop() {
  if (desktopBusy) {
    if (Date.now() - desktopJobStartedAt > DESKTOP_JOB_TIMEOUT_MS) {
      const s = loadBridge();
      const c = s.commands.find((x) => x.kind === 'desktop' && ['sending', 'waiting-reply'].includes(x.status) && ['baseline', 'type', 'read'].includes(x.stage));
      if (c) { failCmd(c, 'ghost driver did not answer within 3 min'); saveBridge(s); }
      desktopBusy = false;
    }
    return;
  }
  const s = loadBridge();
  // 1) a command waiting for its reply read
  let c = s.commands.find((x) => x.kind === 'desktop' && x.status === 'waiting-reply' && x.stage === 'wait' && Date.now() >= (x.readAt || 0));
  let action = c ? 'read' : null;
  // 2) a command whose baseline was read → type now
  if (!c) { c = s.commands.find((x) => x.kind === 'desktop' && x.status === 'sending' && x.stage === 'type-pending'); action = c ? 'type' : null; }
  // 3) next queued desktop command (only when no other desktop command is mid-flight)
  if (!c) {
    const inFlight = s.commands.some((x) => x.kind === 'desktop' && ['sending', 'waiting-reply'].includes(x.status));
    if (inFlight) return;
    c = s.commands.find((x) => x.kind === 'desktop' && x.status === 'queued');
    action = c ? 'start' : null;
  }
  if (!c) return;
  const ep = getEndpoint(s, c.to);
  if (!ep) { failCmd(c, 'endpoint missing'); saveBridge(s); return; }

  const health = await ghostDriverHealth(800);
  if (!health.up) {
    if (c.status === 'queued') {
      if (!c.waitingDriver) { addLog(c, '⏳ ghost driver is not running — start it: python gui-agent/ghost_driver.py'); c.waitingDriver = true; saveBridge(s); }
      return;
    }
    failCmd(c, 'ghost driver went offline');
    saveBridge(s);
    return;
  }
  if (health.busy) return; // a legacy ghost dispatch owns the GUI lane right now
  if (!health.inputOk) {
    // RDP minimized / screen locked: injected input would be silently dropped — wait, don't fail
    if (!c.waitingInput) { addLog(c, '⏳ desktop is not accepting input (Remote Desktop minimized or screen locked) — waiting'); c.waitingInput = true; saveBridge(s); }
    return;
  }
  if (c.waitingInput) c.waitingInput = false;

  try {
    if (action === 'start') {
      c.waitingDriver = false;
      c.sentAt = nowIso();
      if (c.readOnly) {
        if (!ep.output) throw new Error(`"${ep.name}" has no output point — calibrate "Output" first`);
        c.status = 'waiting-reply';
        c.stage = 'read';
        addLog(c, 'reading the output area…');
        saveBridge(s);
        desktopBusy = true; desktopJobStartedAt = Date.now();
        await driverJob('read', c, ep, ep.output, { stage: 'read', label: `Reading ${ep.name}...` });
        return;
      }
      if (!ep.input) throw new Error(`"${ep.name}" has no input point — calibrate "Input" first`);
      c.status = 'sending';
      if (ep.reply === 'read' && ep.output) {
        c.stage = 'baseline';
        addLog(c, 'reading current output (baseline)…');
        saveBridge(s);
        desktopBusy = true; desktopJobStartedAt = Date.now();
        await driverJob('read', c, ep, ep.output, { stage: 'baseline', label: `Reading ${ep.name}...` });
        return;
      }
      action = 'type';
    }
    if (action === 'type') {
      c.status = 'sending';
      c.stage = 'type';
      addLog(c, `typing into "${ep.windowTitle}"…`);
      saveBridge(s);
      desktopBusy = true; desktopJobStartedAt = Date.now();
      await driverJob('type', c, ep, ep.input, { stage: 'type', text: composeText(ep, c.text), label: `Typing into ${ep.name}...` });
      return;
    }
    if (action === 'read') {
      c.stage = 'read';
      addLog(c, 'checking the reply…');
      saveBridge(s);
      desktopBusy = true; desktopJobStartedAt = Date.now();
      await driverJob('read', c, ep, ep.output, { stage: 'read', label: `Reading ${ep.name}...` });
    }
  } catch (e) {
    desktopBusy = false;
    const s2 = loadBridge();
    const c2 = s2.commands.find((x) => x.id === c.id);
    if (c2 && !isFinal(c2.status)) { failCmd(c2, e.message); saveBridge(s2); }
  }
}

function tickBrowserTimeouts() {
  const s = loadBridge();
  let changed = false;
  for (const c of s.commands) {
    if (c.kind === 'browser' && c.status === 'sending' && Date.now() - new Date(c.sentAt || c.updatedAt).getTime() > BROWSER_TIMEOUT_MS) {
      failCmd(c, 'browser tab did not answer within 7 min (is the extension running and the tab open?)');
      changed = true;
    }
  }
  if (changed) saveBridge(s);
}

let timer = null;
let ticking = false;
export function startBridge() {
  if (timer) return;
  // a restart cannot resume a half-finished GUI job — re-queue those cleanly
  const s = loadBridge();
  let changed = false;
  for (const c of s.commands) {
    if (c.kind === 'desktop' && ['sending', 'waiting-reply'].includes(c.status)) {
      if (c.stage === 'wait') continue;
      if (c.status === 'waiting-reply' && !c.readOnly) {
        c.stage = 'wait'; c.readAt = Date.now() + 2000; addLog(c, 'server restarted — re-checking the reply'); changed = true; continue;
      }
      c.status = 'queued'; c.stage = null; addLog(c, 're-queued after server restart'); changed = true;
    }
  }
  if (changed) saveBridge(s);
  timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try { await tickDesktop(); tickBrowserTimeouts(); } catch (e) { log(`Bridge tick error: ${e.message}`); } finally { ticking = false; }
  }, 1000);
}

export function bridgeSnapshot() {
  const s = loadBridge();
  return {
    endpoints: s.endpoints,
    routes: s.routes,
    commands: s.commands.slice(-120).reverse(),
    extension: extensionStatus(),
    desktopBusy,
  };
}
