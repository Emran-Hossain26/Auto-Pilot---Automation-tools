// TaskPilot — Ghost Mode bridge (Stage 6)
// Talks to the local Python ghost driver (gui-agent/ghost_driver.py) that owns the ONE
// serialized OS-level GUI lane: window focus → Bezier cursor glide → click → human-typed
// trigger prompt → Enter, plus the floating agent-pill HUD and the human kill-switch
// (mouse-move > 15px / Esc → POST /api/ghost/interrupt → PAUSED_HUMAN_INTERRUPT).
//
// Hybrid parallelism invariant: browser agents (ChatGPT/Gemini/Claude tabs via the
// extension) NEVER touch the OS mouse — only desktop GUI work passes through the
// driver's single job queue. Everything here is fire-and-forget: Ghost Mode being OFF
// or the driver not running must never break the normal (headless/bridge) pipeline.
import { loadConfig, saveConfig, findApp } from './config.js';
import { log } from './log.js';

export const GHOST_DRIVER_DEFAULT_PORT = 7862;

function ghostConfig(cfg) {
  const g = cfg.ghost && typeof cfg.ghost === 'object' ? cfg.ghost : {};
  const calibration = g.calibration && Number.isFinite(Number(g.calibration.x)) && Number.isFinite(Number(g.calibration.y))
    ? g.calibration
    : null;
  return { driverPort: Number(g.driverPort) || GHOST_DRIVER_DEFAULT_PORT, calibration };
}

export async function driverRequest(pathname, { method = 'GET', body, timeoutMs = 1500 } = {}) {
  const { driverPort } = ghostConfig(loadConfig());
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${driverPort}${pathname}`, {
      method,
      headers: body ? { 'content-type': 'application/json; charset=utf-8' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    return await res.json().catch(() => ({}));
  } finally {
    clearTimeout(timer);
  }
}

export function ghostModeOn() {
  return Boolean(loadConfig().ghostMode);
}

export function ghostCalibration() {
  return ghostConfig(loadConfig()).calibration;
}

export async function ghostDriverHealth(timeoutMs = 900) {
  try {
    const r = await driverRequest('/health', { timeoutMs });
    return {
      up: r.ok === true,
      busy: Boolean(r.busy),
      jobId: r.jobId || null,
      bridgeJobId: r.bridgeJobId || null,
      inputOk: r.inputOk !== false,
      queue: Number(r.queue) || 0,
      calibrating: Boolean(r.calibrating),
      calTarget: r.calTarget || null,
    };
  } catch {
    return { up: false, busy: false, jobId: null, bridgeJobId: null, queue: 0, calibrating: false, calTarget: null };
  }
}

export function saveGhostCalibration({ x, y, windowTitle }) {
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('Calibration needs numeric x and y');
  const cfg = loadConfig();
  const g = { ...(cfg.ghost && typeof cfg.ghost === 'object' ? cfg.ghost : {}) };
  g.driverPort = Number(g.driverPort) || GHOST_DRIVER_DEFAULT_PORT;
  g.calibration = { x: px, y: py, windowTitle: String(windowTitle || ''), savedAt: new Date().toISOString() };
  cfg.ghost = g; // fresh object — never mutate DEFAULT_CONFIG through the shallow merge
  saveConfig(cfg);
  return g.calibration;
}

export async function ghostStartCalibration() {
  const { driverPort } = ghostConfig(loadConfig());
  try {
    const r = await driverRequest('/calibrate/start', { method: 'POST', timeoutMs: 2500 });
    if (r?.ok === false) throw new Error(r.error || 'Ghost driver rejected calibration start');
    return { ok: true, message: 'Ghost calibration armed — move your mouse over the desktop coder input box, then press F8 to capture it.' };
  } catch (e) {
    throw new Error(`Ghost driver not reachable on port ${driverPort} — start it first: python gui-agent/ghost_driver.py (${e.message})`);
  }
}

export async function ghostStop() {
  try { return await driverRequest('/stop', { method: 'POST', timeoutMs: 1200 }); } catch { return { ok: false }; }
}

export async function ghostStatus() {
  const cfg = loadConfig();
  const g = ghostConfig(cfg);
  return {
    ghostMode: Boolean(cfg.ghostMode),
    driverPort: g.driverPort,
    calibration: g.calibration,
    driver: await ghostDriverHealth(),
  };
}

/**
 * Fire-and-forget desktop coder dispatch (the Stage 6 auto-trigger): when Ghost Mode is
 * ON and a desktop task hands work to the coding agent, the driver focuses the calibrated
 * window, glides the ghost cursor to the input box, clicks, and human-types the trigger
 * prompt + Enter. Never throws; silently no-ops when Ghost Mode is OFF.
 */
export function ghostDispatch({ taskId, app, title, text }) {
  if (!ghostModeOn()) return;
  const cal = ghostCalibration();
  if (!cal) {
    log(`Ghost Mode: no 🎯 calibration saved — cannot auto-type the trigger prompt for ${taskId || 'task'} (run "🎯 Calibrate Desktop Input")`);
    return;
  }
  const appInfo = findApp(app);
  const payload = {
    taskId: taskId || null,
    app: app || '',
    windowTitle: cal.windowTitle || appInfo?.name || '',
    x: cal.x,
    y: cal.y,
    text: String(text || ''),
    hud: { badge: 'green', role: app || 'Coder', label: 'Coder: Typing...', task: title || '' },
  };
  driverRequest('/type', { method: 'POST', body: payload, timeoutMs: 2500 })
    .then((r) => {
      if (r && r.ok === false) log(`Ghost Mode: driver rejected the dispatch for ${taskId || 'task'} — ${r.error || 'unknown error'}`);
      else log(`Ghost Mode: ${taskId || 'task'} dispatched — focus → glide → click → human_type → Enter (${cal.windowTitle || appInfo?.name || 'window'} @ ${cal.x},${cal.y})`);
    })
    .catch((e) => log(`Ghost Mode driver unreachable (${e.message}) — trigger prompt NOT typed; paste it into the coder manually`));
}

/** Background-agent HUD pill update — browser agents run in parallel, no mouse takeover. */
export function ghostHud(label, { badge = 'purple', role = '' } = {}) {
  if (!ghostModeOn()) return;
  driverRequest('/hud', { method: 'POST', body: { badge, role, label, visible: true }, timeoutMs: 1200 })
    .catch(() => { /* HUD is cosmetic */ });
}
