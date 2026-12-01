#!/usr/bin/env node
// TaskPilot — লোকাল ড্যাশবোর্ড সার্ভার (http://127.0.0.1:7860)
// শুধু 127.0.0.1 এ বাঁধা — ইন্টারনেটে খোলা থাকে না।
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  TOOL_ROOT, ensureDirs, loadConfig, saveConfig, loadApps, addApp, removeApp,
  getApiKey, defaultKeyEnvName, updateEnvKey,
} from './lib/config.js';
import { loadTasks, loadState, saveState, createTask, updateTask, deleteTask, listTaskEvents, getTaskDetail, updateTaskDetail, addAlert } from './lib/store.js';
import { loadConversation } from './lib/chat.js';
import { setClipboard } from './lib/clipboard.js';
import { listTabs, readTab, tabToTaskBody } from './lib/tabs.js';
import { getProvider, assertProviderReady, providerLabel, testProvider, isLocalEndpoint } from './lib/providers.js';
import { runCycle, deliverArchitectReply, sendOperatorAnswer, sendMessageToArchitect, dispatchPackagedReport } from './lib/cycle.js';
import { getNextPrompt, ingestBrowserResponse, applyTaskAction } from './lib/relay-engine.js';
import { mapLegacyStatus, STATES, assertTransition } from './lib/state-machine.js';
import { bus } from './lib/events.js';
import { startWatcher, isWatcherRunning } from './lib/watcher.js';
import { writeAgentRules, initWorkspace } from './lib/workspace.js';
import { ghostStatus, ghostDriverHealth, ghostCalibration, ghostStartCalibration, ghostStop, saveGhostCalibration, GHOST_DRIVER_DEFAULT_PORT, driverRequest } from './lib/ghost.js';
import {
  startBridge, bridgeSnapshot, saveEndpoint, removeEndpoint, saveEndpointCalibration, saveRoute, removeRoute,
  sendCommand, cancelCommand, retryCommand, clearFinished, nextBrowserCommand, browserResult, driverResult,
  driverInterrupted, extensionStatus, loadBridge,
} from './lib/bridge.js';
import { appVersion, checkForUpdate, diagnostics, REPO_URL, telemetryStatus, setTelemetry, sendInstallPing } from './lib/support.js';
import { log } from './lib/log.js';

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// ---- Stage 4: bridge heartbeat + auto-cycle ----
let lastBridgeSeenAt = 0; // in-memory: updated on every bridge poll of next-prompt
let autoTimer = null;
let autoInFlight = false;

function applyAutoCycle() {
  const cfg = loadConfig();
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  const sec = Number(cfg.autoCycleIntervalSec) || 0;
  const mode = cfg.cycleMode || 'manual';
  if (sec > 0 && mode !== 'manual') {
    autoTimer = setInterval(async () => {
      if (autoInFlight || loadState().paused) return;
      autoInFlight = true;
      try {
        const r = await runCycle();
        const what = r.action || r.kind;
        if (what !== 'idle') log(`Auto-cycle (${mode}): ${what}`); // idle ticks used to flood the log every 10s
      } catch (e) {
        log(`Auto-cycle error: ${e.message}`);
      } finally {
        autoInFlight = false;
      }
    }, sec * 1000);
    log(`Auto-cycle enabled — every ${sec}s (${mode} mode)`);
  }
}

// Pipeline node derivation for the visualizer (Stage 4)
function pipelineFor(task, detail) {
  const s = task.status;
  const coderFetchAt = [...(detail?.turns || [])]
    .filter((t) => t.agent_role === 'coder' && t.prompt_sent)
    .map((t) => t.timestamp)
    .pop() || null;
  const reportAt = detail?.reportAt || detail?.packagedFeedback?.at || null;
  let node = 'handoff';
  let startAt = task.createdAt;
  if (s === 'COMPLETED') { node = 'done'; startAt = task.reviewedAt || task.updatedAt; }
  else if (s === 'CANCELLED') { node = 'cancelled'; startAt = task.updatedAt; }
  else if (s === 'FAILED' || s === 'PAUSED_LOOP_GUARD' || s === 'PAUSED_HUMAN_INTERRUPT') { node = 'attention'; startAt = task.updatedAt; }
  else if (s === 'ARCHITECT_PENDING' || s === 'ARCHITECT_REVIEWING') { node = 'architect'; startAt = task.sentAt || task.createdAt; }
  else if (s === 'AWAITING_APPROVAL') { node = 'review'; startAt = task.reviewedAt || reportAt || task.updatedAt; }
  else if (s === 'FEEDBACK_PACKAGING') { node = 'review'; startAt = reportAt || task.updatedAt; }
  else if (s === 'CODER_EXECUTING') { node = 'coder'; startAt = coderFetchAt || task.updatedAt; }
  else if (s === 'READY_FOR_CODER') { node = 'handoff'; startAt = task.createdAt; }
  else { node = 'none'; startAt = task.createdAt; } // QUEUED — nothing started yet, all nodes pending
  const durations = {
    handoff: coderFetchAt && task.createdAt ? Math.max(0, new Date(coderFetchAt) - new Date(task.createdAt)) : null,
    coder: reportAt && coderFetchAt ? Math.max(0, new Date(reportAt) - new Date(coderFetchAt)) : null,
    review: task.sentAt && reportAt ? Math.max(0, new Date(task.sentAt) - new Date(reportAt)) : null,
    architect: task.reviewedAt && task.sentAt ? Math.max(0, new Date(task.reviewedAt) - new Date(task.sentAt)) : null,
  };
  return { node, startAt, durations, held: Boolean(task.held || detail?.held) };
}

const INDEX_HTML = path.join(TOOL_ROOT, 'dashboard', 'index.html');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large (max 2MB)'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function stateSnapshot() {
  const cfg = loadConfig();
  const state = loadState();
  const tasks = loadTasks().slice().reverse(); // নতুনটা উপরে
  const conv = loadConversation();
  const reports = {};
  const followUps = {};
  const pipelines = {};
  for (const t of tasks) {
    if (t.reportFile) {
      try {
        reports[t.id] = fs.readFileSync(t.reportFile, 'utf8');
      } catch {
        reports[t.id] = '(report file unreadable)';
      }
    }
    try {
      const d = getTaskDetail(t.id);
      if (d.followUps?.length) followUps[t.id] = d.followUps;
      pipelines[t.id] = pipelineFor(t, d);
    } catch { /* ignore */ }
  }
  return {
    config: { ...cfg },
    providerLabel: providerLabel(cfg),
    keySet: cfg.provider === 'manual' ? null : (Boolean(getApiKey(cfg)) || isLocalEndpoint(cfg)),
    keyEnvName: cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider),
    apps: loadApps(),
    tasks,
    reports,
    followUps,
    pipelines,
    bridge: {
      lastSeenAt: lastBridgeSeenAt || null,
      connected: Date.now() - (lastBridgeSeenAt || 0) < 10000,
    },
    dispatchGate: state.dispatchGate || null,
    state: {
      paused: state.paused,
      pendingQuestion: state.pendingQuestion,
      readyReport: state.readyReport,
      lastCycleAt: state.lastCycleAt,
      lastReplyAt: state.lastReplyAt,
      relaySession: state.relaySession || { id: 1, turns: 0 },
      watcherActive: isWatcherRunning(),
    },
    conversation: conv.history.slice(-80),
    now: new Date().toISOString(),
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${loadConfig().port}`);
  const p = url.pathname;
  try {
    // ---- static ----
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(INDEX_HTML));
      return;
    }

    // ---- API ----
    if (p === '/api/state' && req.method === 'GET') {
      sendJson(res, 200, stateSnapshot());
      return;
    }

    if (p === '/api/task' && req.method === 'POST') {
      const body = await readBody(req);
      const prompt = String(body.prompt || '').trim();
      if (!prompt) throw new Error('Prompt is empty');
      const task = createTask({
        app: body.app || loadConfig().defaultApp,
        source: body.source === 'architect' ? 'architect' : 'user',
        body: prompt,
        title: body.title,
      });
      log(`Dashboard task: ${task.id} → ${task.app}`);
      // Stage 6: full-auto — kick the cycle immediately so the fresh task dispatches
      // (QUEUED → READY_FOR_CODER / ARCHITECT_PENDING) without waiting for the next timer tick
      const cfgNow = loadConfig();
      if ((cfgNow.cycleMode || 'manual') === 'full-auto' && !loadState().paused) {
        runCycle()
          .then((r) => log(`Immediate cycle after ${task.id} create: ${r.action || r.kind}`))
          .catch((e) => log(`Immediate cycle error: ${e.message}`));
      }
      sendJson(res, 200, { ok: true, task });
      return;
    }

    if (p === '/api/task/delete' && req.method === 'POST') {
      const body = await readBody(req);
      deleteTask(String(body.id || ''));
      log(`Task deleted: ${body.id}`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/task/status' && req.method === 'POST') {
      const body = await readBody(req);
      // v1.x compat: legacy lowercase values are mapped to canonical states
      const allowed = ['QUEUED', 'CANCELLED'];
      const status = mapLegacyStatus(body.status);
      if (!allowed.includes(status)) throw new Error(`Status must be one of: queued | cancelled`);
      updateTask(String(body.id || ''), { status });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/settings' && req.method === 'GET') {
      const cfg = loadConfig();
      const envName = cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider);
      sendJson(res, 200, {
        ok: true,
        settings: { ...cfg },
        keySet: Boolean(getApiKey(cfg)),
        keyEnvName: envName,
      });
      return;
    }

    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const provider = String(body.provider || cfg.provider);
      getProvider({ ...cfg, provider }); // ভ্যালিডেশন: অজানা প্রোভাইডার হলে এখানেই throw
      cfg.provider = provider;
      if (typeof body.baseUrl === 'string') cfg.baseUrl = body.baseUrl.trim();
      if (typeof body.model === 'string') cfg.model = body.model.trim();
      if (typeof body.apiKeyEnv === 'string') cfg.apiKeyEnv = body.apiKeyEnv.trim();
      if (typeof body.defaultApp === 'string') cfg.defaultApp = body.defaultApp.trim();
      if (typeof body.providerPreset === 'string') cfg.providerPreset = body.providerPreset.trim().slice(0, 40);
      if (body.pollMinutes !== undefined) cfg.pollMinutes = clamp(Number(body.pollMinutes), 1, 120, 5);
      if (body.port !== undefined) cfg.port = clamp(Number(body.port), 1024, 65535, 7860);
      if (body.cdpPort !== undefined) cfg.cdpPort = clamp(Number(body.cdpPort), 1024, 65535, 9222);
      if (body.maxRetries !== undefined) cfg.maxRetries = clamp(Number(body.maxRetries), 1, 20, 3);
      if (body.maxTurnsPerChat !== undefined) cfg.maxTurnsPerChat = clamp(Number(body.maxTurnsPerChat), 2, 100, 8);
      if (body.contextMaxChars !== undefined) cfg.contextMaxChars = clamp(Number(body.contextMaxChars), 2000, 200000, 24000);
      if (body.requireApproval !== undefined) cfg.requireApproval = Boolean(body.requireApproval);
      if (body.autoCopyTriggerPrompt !== undefined) cfg.autoCopyTriggerPrompt = Boolean(body.autoCopyTriggerPrompt);
      if (body.desktopNotify !== undefined) cfg.desktopNotify = Boolean(body.desktopNotify);
      if (body.updateCheck !== undefined) cfg.updateCheck = Boolean(body.updateCheck);
      if (typeof body.cycleMode === 'string') {
        if (!['manual', 'semi-auto', 'full-auto'].includes(body.cycleMode)) throw new Error('cycleMode must be: manual | semi-auto | full-auto');
        cfg.cycleMode = body.cycleMode;
      }
      if (body.autoCycleIntervalSec !== undefined) cfg.autoCycleIntervalSec = clamp(Number(body.autoCycleIntervalSec), 0, 600, 0);
      if (body.maxTurnsPerRun !== undefined) cfg.maxTurnsPerRun = clamp(Number(body.maxTurnsPerRun), 2, 100, 8);
      saveConfig(cfg);
      applyAutoCycle();

      const envName = cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider);
      const apiKey = String(body.apiKey || '').trim();
      if (apiKey) updateEnvKey(envName, apiKey);
      log(`Settings saved (provider: ${cfg.provider}, model: ${cfg.model || '—'}, key: ${apiKey ? 'updated' : 'unchanged'})`);
      sendJson(res, 200, { ok: true, settings: cfg, keySet: Boolean(getApiKey(cfg)), keyEnvName: envName });
      return;
    }

    if (p === '/api/provider/test' && req.method === 'POST') {
      // Settings → Test: checks what is in the FORM (no save needed); uses the typed key,
      // else the key already saved in .env under the chosen env-variable name
      const body = await readBody(req);
      const provider = String(body.provider || 'manual');
      const apiKeyEnv = String(body.apiKeyEnv || '').trim() || defaultKeyEnvName(provider);
      const apiKey = String(body.apiKey || '').trim() || getApiKey({ provider, apiKeyEnv });
      try {
        const r = await testProvider({ provider, baseUrl: String(body.baseUrl || '').trim(), model: String(body.model || '').trim(), apiKey });
        sendJson(res, 200, { ok: true, ...r, keySource: body.apiKey ? 'typed' : apiKey ? 'saved' : 'none' });
      } catch (e) {
        sendJson(res, 200, { ok: false, error: e.message, keySource: body.apiKey ? 'typed' : apiKey ? 'saved' : 'none' });
      }
      return;
    }

    if (p === '/api/provider/key-status' && req.method === 'POST') {
      const body = await readBody(req);
      const provider = String(body.provider || 'manual');
      const apiKeyEnv = String(body.apiKeyEnv || '').trim() || defaultKeyEnvName(provider);
      sendJson(res, 200, { ok: true, keyEnvName: apiKeyEnv, keySet: Boolean(getApiKey({ provider, apiKeyEnv })), local: isLocalEndpoint({ baseUrl: body.baseUrl }) });
      return;
    }

    if (p === '/api/architect-message' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) throw new Error('Message is empty');
      const result = await sendMessageToArchitect(text);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (p === '/api/capture' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '');
      if (!text.trim()) throw new Error('Capture text is empty');
      if (body.source === 'architect') {
        const result = await deliverArchitectReply(text.trim());
        sendJson(res, 200, { ok: true, result });
      } else {
        const task = createTask({
          app: body.app || loadConfig().defaultApp,
          source: 'user',
          body: text.trim(),
          title: body.title,
        });
        log(`Task from capture: ${task.id} → ${task.app}`);
        sendJson(res, 200, { ok: true, task });
      }
      return;
    }

    if (p === '/api/app' && req.method === 'POST') {
      const body = await readBody(req);
      const app = addApp(String(body.name || '').trim(), String(body.path || '').trim());
      try { initWorkspace(app.path); } catch { /* best-effort */ }
      sendJson(res, 200, { ok: true, app });
      return;
    }

    if (p === '/api/agent-rules' && req.method === 'POST') {
      const body = await readBody(req);
      const results = writeAgentRules(String(body.name || '').trim());
      log(`Agent rules written for ${body.name}: ${results.map((r) => path.basename(r.file) + ' (' + r.updated + ')').join(', ')}`);
      sendJson(res, 200, { ok: true, results });
      return;
    }

    if (p === '/api/app/remove' && req.method === 'POST') {
      const body = await readBody(req);
      const removed = removeApp(String(body.name || '').trim());
      log(`App removed: ${removed.name}`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/answer' && req.method === 'POST') {
      const body = await readBody(req);
      const result = await sendOperatorAnswer(String(body.text || '').trim());
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (p === '/api/architect-reply' && req.method === 'POST') {
      const body = await readBody(req);
      const result = await deliverArchitectReply(String(body.text || '').trim());
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (p === '/api/cycle' && (req.method === 'POST' || req.method === 'GET')) {
      const result = await runCycle();
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (p === '/api/pause' && req.method === 'POST') {
      const body = await readBody(req);
      const state = loadState();
      state.paused = Boolean(body.paused);
      saveState(state);
      sendJson(res, 200, { ok: true, paused: state.paused });
      return;
    }

    if (p === '/api/tabs' && req.method === 'GET') {
      const cfg = loadConfig();
      sendJson(res, 200, { ok: true, tabs: await listTabs(cfg.cdpPort) });
      return;
    }

    if (p === '/api/tab-read' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const tab = await readTab(cfg.cdpPort, body.index);
      sendJson(res, 200, { ok: true, tab: { title: tab.title, url: tab.url, text: tab.text, selection: tab.selection } });
      return;
    }

    if (p === '/api/tab-task' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = loadConfig();
      const tab = await readTab(cfg.cdpPort, body.index);
      const task = createTask({
        app: body.app || cfg.defaultApp,
        source: 'user',
        body: tabToTaskBody(tab, String(body.prompt || '')),
        title: `From tab: ${String(tab.title).slice(0, 60)}`,
      });
      log(`Task from tab: ${task.id} → ${task.app} (${tab.url})`);
      sendJson(res, 200, { ok: true, task });
      return;
    }

    if (p === '/api/copy-report' && req.method === 'POST') {
      const body = await readBody(req);
      const tasks = loadTasks();
      const t = tasks.find((x) => x.id === body.id);
      if (!t || !t.reportFile) throw new Error(`Report not found (${body.id})`);
      setClipboard(fs.readFileSync(t.reportFile, 'utf8'));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/config' && req.method === 'GET') {
      const cfg = loadConfig();
      try {
        assertProviderReady(cfg);
        const models = await getProvider(cfg).listModels({ baseUrl: cfg.baseUrl, apiKey: getApiKey(cfg) });
        sendJson(res, 200, { ok: true, models, provider: providerLabel(cfg) });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: err.message, provider: providerLabel(cfg) });
      }
      return;
    }

    // ---- Stage 1 relay engine routes ----
    if (p === '/api/relay/next-prompt' && req.method === 'GET') {
      lastBridgeSeenAt = Date.now(); // bridge heartbeat (Stage 4 badge)
      sendJson(res, 200, await getNextPrompt());
      return;
    }

    if (p === '/api/relay/dispatch' && req.method === 'POST') {
      const body = await readBody(req);
      const state = loadState();
      const gateOk = state.dispatchGate?.taskId === body.taskId;
      const result = await dispatchPackagedReport(String(body.taskId || ''), { source: gateOk ? 'dispatch-gate' : 'dashboard' });
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (p === '/api/relay/browser-response' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '');
      if (!text.trim()) throw new Error('Response text is empty');
      const result = await ingestBrowserResponse(text, { durationMs: body.duration_ms ?? null, via: body.via || 'bridge' });
      sendJson(res, 200, { ok: true, result });
      return;
    }

    // ---- Support: version, update check, diagnostics for bug reports ----
    if (p === '/api/about' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, version: appVersion(), repo: REPO_URL, node: process.version, platform: process.platform, updateCheck: loadConfig().updateCheck !== false, telemetry: telemetryStatus() });
      return;
    }

    if (p === '/api/telemetry' && req.method === 'POST') {
      // opt-in / opt-out of the anonymous install count (off by default)
      const body = await readBody(req);
      const status = setTelemetry(Boolean(body.on));
      const ping = status.enabled ? await sendInstallPing() : null;
      log(`Anonymous install count ${status.enabled ? 'enabled' : 'disabled (install id deleted)'}${ping ? ` — ping: ${ping.sent ? 'sent' : ping.reason}` : ''}`);
      sendJson(res, 200, { ok: true, ...status, ping });
      return;
    }

    if (p === '/api/update-check' && req.method === 'GET') {
      const force = url.searchParams.get('force') === '1';
      if (!force && loadConfig().updateCheck === false) {
        sendJson(res, 200, { ok: true, disabled: true, current: appVersion(), updateAvailable: false });
        return;
      }
      sendJson(res, 200, await checkForUpdate({ force }));
      return;
    }

    if (p === '/api/diagnostics' && req.method === 'GET') {
      const [driver] = await Promise.all([ghostDriverHealth(700)]);
      sendJson(res, 200, { ok: true, version: appVersion(), repo: REPO_URL, ...diagnostics({ cfg: loadConfig(), driver, extension: extensionStatus() }) });
      return;
    }

    // ---- Command Bridge: any browser tab ↔ any desktop app ----
    if (p === '/api/status' && req.method === 'GET') {
      // one cheap call the dashboard polls for every live indicator
      const [driver] = await Promise.all([ghostDriverHealth(700)]);
      const state = loadState();
      const b = loadBridge();
      const running = b.commands.filter((c) => ['sending', 'waiting-reply'].includes(c.status));
      sendJson(res, 200, {
        ok: true,
        now: new Date().toISOString(),
        driver,
        extension: extensionStatus(),
        legacyBridge: { connected: Date.now() - (lastBridgeSeenAt || 0) < 10000 },
        watcher: isWatcherRunning(),
        paused: Boolean(state.paused),
        ghostMode: Boolean(loadConfig().ghostMode),
        bridge: {
          queued: b.commands.filter((c) => c.status === 'queued').length,
          running: running.map((c) => ({ id: c.id, to: c.to, status: c.status, stage: c.stage })),
        },
      });
      return;
    }

    if (p === '/api/bridge/state' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...bridgeSnapshot() });
      return;
    }

    if (p === '/api/bridge/endpoint' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, endpoint: saveEndpoint(body) });
      return;
    }

    if (p === '/api/bridge/endpoint/remove' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, removeEndpoint(String(body.id || '')));
      return;
    }

    if (p === '/api/bridge/calibrate' && req.method === 'POST') {
      const body = await readBody(req);
      const ep = loadBridge().endpoints.find((e) => e.id === body.endpointId);
      if (!ep) throw new Error(`Unknown endpoint: ${body.endpointId}`);
      if (ep.kind !== 'desktop') throw new Error('Only desktop endpoints need calibration');
      const slot = body.slot === 'output' ? 'output' : 'input';
      const label = slot === 'input' ? `${ep.name} INPUT box` : `${ep.name} OUTPUT / reply area`;
      try {
        const r = await driverRequest('/calibrate/start', { method: 'POST', timeoutMs: 2500, body: { target: { endpointId: ep.id, slot, label } } });
        if (r?.ok === false) throw new Error(r.error || 'driver rejected calibration');
      } catch (e) {
        throw new Error(`Ghost driver is not running — start it first: python gui-agent/ghost_driver.py (${e.message})`);
      }
      sendJson(res, 200, { ok: true, message: `Calibration armed: hover the ${label}, then press F8 (Esc cancels).` });
      return;
    }

    if (p === '/api/bridge/windows' && req.method === 'GET') {
      try {
        const r = await driverRequest('/windows', { timeoutMs: 2000 });
        sendJson(res, 200, { ok: true, windows: r.windows || [] });
      } catch {
        sendJson(res, 200, { ok: false, error: 'Ghost driver is not running — start it to list desktop windows.', windows: [] });
      }
      return;
    }

    if (p === '/api/bridge/route' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, route: saveRoute(body) });
      return;
    }

    if (p === '/api/bridge/route/remove' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, removeRoute(String(body.id || '')));
      return;
    }

    if (p === '/api/bridge/send' && req.method === 'POST') {
      const body = await readBody(req);
      const command = sendCommand({
        to: String(body.to || ''),
        text: String(body.text ?? ''),
        from: body.from ? String(body.from) : 'operator',
        forwardTo: body.forwardTo ? String(body.forwardTo) : null,
        readOnly: Boolean(body.readOnly),
      });
      sendJson(res, 200, { ok: true, command });
      return;
    }

    if (p === '/api/bridge/command/cancel' && req.method === 'POST') {
      const body = await readBody(req);
      const command = cancelCommand(String(body.id || ''));
      const h = await ghostDriverHealth(600);
      if (h.busy && String(h.bridgeJobId || '').startsWith(command.id + ':')) await ghostStop();
      sendJson(res, 200, { ok: true, command });
      return;
    }

    if (p === '/api/bridge/command/retry' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, command: retryCommand(String(body.id || '')) });
      return;
    }

    if (p === '/api/bridge/clear' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, ...clearFinished() });
      return;
    }

    if (p === '/api/bridge/browser-next' && (req.method === 'POST' || req.method === 'GET')) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      sendJson(res, 200, { ok: true, command: nextBrowserCommand({ tabs: body.tabs || null }) });
      return;
    }

    if (p === '/api/bridge/browser-result' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, command: browserResult(body) });
      return;
    }

    if (p === '/api/bridge/driver-result' && req.method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, ...driverResult(body) });
      return;
    }

    // ---- Stage 6: Ghost Mode (OS ghost cursor + human typing via the Python driver) ----
    if (p === '/api/ghost/status' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...(await ghostStatus()) });
      return;
    }

    if (p === '/api/ghost/mode' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = loadConfig();
      cfg.ghostMode = Boolean(body.on);
      if (!cfg.ghost || typeof cfg.ghost !== 'object') cfg.ghost = { driverPort: GHOST_DRIVER_DEFAULT_PORT, calibration: null };
      saveConfig(cfg);
      if (!cfg.ghostMode) await ghostStop(); // clear the driver queue / HUD when switched off
      const health = await ghostDriverHealth();
      log(`Ghost Mode ${cfg.ghostMode ? 'ENABLED 👻' : 'disabled'} (driver ${health.up ? 'up' : 'down'}, calibration ${ghostCalibration() ? 'saved' : 'missing'})`);
      sendJson(res, 200, { ok: true, ghostMode: cfg.ghostMode, driver: health });
      return;
    }

    if (p === '/api/ghost/stop' && req.method === 'POST') {
      // emergency stop from the dashboard: abort the running GUI job + drop the queue
      const r = await ghostStop();
      if (r?.ok === false) throw new Error('Ghost driver is not running (nothing to stop)');
      log('Ghost driver stopped from the dashboard');
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/ghost/calibrate' && req.method === 'POST') {
      const r = await ghostStartCalibration();
      sendJson(res, 200, { ok: true, message: r.message });
      return;
    }

    if (p === '/api/ghost/save-calibration' && req.method === 'POST') {
      // called BY the ghost driver after the operator presses F8 over the target input box
      const body = await readBody(req);
      if (body.target?.endpointId) {
        // per-endpoint bridge calibration — never overwrites the legacy coder slot
        const ep = saveEndpointCalibration(String(body.target.endpointId), String(body.target.slot || 'input'), body);
        sendJson(res, 200, { ok: true, endpoint: ep });
        return;
      }
      const calibration = saveGhostCalibration(body);
      log(`Ghost Mode: 🎯 calibration saved — "${calibration.windowTitle || 'untitled window'}" @ ${calibration.x},${calibration.y}`);
      sendJson(res, 200, { ok: true, calibration });
      return;
    }

    if (p === '/api/ghost/interrupt' && req.method === 'POST') {
      // called BY the ghost driver when the human kill-switch fires (mouse moved > 15px / Esc)
      const body = await readBody(req);
      const reason = String(body.reason || 'human mouse moved');
      if (body.jobId) {
        // a bridge command was interrupted — fail that command, never pause an unrelated task
        const hit = driverInterrupted(String(body.jobId), reason);
        log(`Ghost kill-switch fired (${reason}) on bridge job ${body.jobId}`);
        sendJson(res, 200, { ok: true, interrupted: hit, bridge: true });
        return;
      }
      const tasks = loadTasks();
      let task = body.taskId ? tasks.find((t) => t.id === body.taskId) : null;
      if (!task) task = tasks.find((t) => [STATES.QUEUED, STATES.READY_FOR_CODER, STATES.CODER_EXECUTING].includes(t.status));
      if (!task) {
        log(`Ghost kill-switch fired (${reason}) — no active coder task to pause`);
        sendJson(res, 200, { ok: true, interrupted: false, message: 'No active coder task to pause.' });
        return;
      }
      const detail = updateTaskDetail(task.id, (d) => {
        if (d.status !== STATES.PAUSED_HUMAN_INTERRUPT) {
          assertTransition(d, STATES.PAUSED_HUMAN_INTERRUPT, { source: 'ghost-driver', note: `human kill-switch: ${reason}` });
        }
        return d;
      });
      addAlert(task.id, { type: 'human-interrupt', level: 'warn', message: `Ghost Mode aborted by human input (${reason}) — task paused. Press ▶ Resume Ghost Mode to re-dispatch.` });
      log(`HUMAN INTERRUPT: ${task.id} → PAUSED_HUMAN_INTERRUPT (${reason})`);
      sendJson(res, 200, { ok: true, interrupted: true, taskId: task.id, status: detail.status });
      return;
    }

    if (p === '/api/ghost/resume' && req.method === 'POST') {
      const body = await readBody(req);
      const result = applyTaskAction(String(body.taskId || ''), 'retry');
      log(`Ghost Mode: ${body.taskId} resumed → ${result.status} (ghost re-dispatch armed)`);
      sendJson(res, 200, { ok: true, result });
      return;
    }

    const taskDetailMatch = p.match(/^\/api\/tasks\/([\w.-]+)\/detail$/);
    if (taskDetailMatch && req.method === 'GET') {
      sendJson(res, 200, { ok: true, detail: getTaskDetail(taskDetailMatch[1]) });
      return;
    }

    const taskLogsMatch = p.match(/^\/api\/tasks\/([\w.-]+)\/logs$/);
    if (taskLogsMatch && req.method === 'GET') {
      const id = taskLogsMatch[1];
      const events = listTaskEvents(id); // throws 400-ish if the task is unknown
      if (url.searchParams.get('format') === 'json') {
        sendJson(res, 200, { ok: true, taskId: id, events });
        return;
      }
      // SSE stream: snapshot first, then live events
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify({ type: 'snapshot', taskId: id, events })}\n\n`);
      const listener = (ev) => {
        if (ev.taskId === id) {
          try { res.write(`data: ${JSON.stringify(ev)}\n\n`); } catch { /* client gone */ }
        }
      };
      bus.on('task-event', listener);
      const heartbeat = setInterval(() => {
        try { res.write(': heartbeat\n\n'); } catch { /* ignore */ }
      }, 25000);
      req.on('close', () => {
        clearInterval(heartbeat);
        bus.off('task-event', listener);
      });
      return;
    }

    const taskActionMatch = p.match(/^\/api\/tasks\/([\w.-]+)\/action$/);
    if (taskActionMatch && req.method === 'POST') {
      const body = await readBody(req);
      const result = applyTaskAction(taskActionMatch[1], String(body.action || ''), { prompt: body.prompt });
      sendJson(res, 200, { ok: true, result });
      return;
    }

    sendJson(res, 404, { ok: false, error: `Unknown route: ${p}` });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
});

ensureDirs();
const cfg = loadConfig();
server.listen(cfg.port, '127.0.0.1', () => {
  startWatcher(); // Stage 3: .taskpilot/STATUS.json handshake watcher across registered apps
  applyAutoCycle(); // Stage 4: auto-cycle timer (semi-auto / full-auto modes)
  startBridge();    // Command Bridge executor (browser ↔ desktop)
  sendInstallPing().catch(() => {}); // no-op unless the user opted in to the anonymous install count
  log(`Dashboard running: http://127.0.0.1:${cfg.port}`);
  console.log(`\n✅ Dashboard running:  http://127.0.0.1:${cfg.port}\n   (stop: Ctrl+C)\n`);
});
