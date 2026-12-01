// TaskPilot — Workspace File Watcher (Stage 3)
// Watches `.taskpilot/STATUS.json` across all registered apps. When a coding agent
// writes state → "DONE" / "ERROR", the report is synthesized into the existing
// outbox pipeline and ContextPackager + the architect relay run immediately —
// no manual intervention.
//
// Implementation note: uses Node's built-in fs.watch (zero-dependency) instead of
// chokidar, plus a 15s reconciliation scan as a safety net for missed FS events.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { findApp, loadApps } from './config.js';
import { loadTasks, updateTask, updateTaskDetail, getTaskDetail, recordTurn } from './store.js';
import { readStatusFile } from './workspace.js';
import { runCycle } from './cycle.js';
import { sweepCoderCycle } from './relay-engine.js';
import { packageCoderFeedback } from './context-packager.js';
import { recordSuccess } from './loop-guard.js';
import { emitTaskEvent } from './events.js';
import { log } from './log.js';

const SCAN_INTERVAL_MS = 15000;
const DEBOUNCE_MS = 400;
const CODER_ACTIVE_STATES = ['QUEUED', 'READY_FOR_CODER', 'CODER_EXECUTING'];

const watchers = new Map(); // appName → { watcher, path }
let running = false;
let scanTimer = null;
let reconciling = false;

function hash16(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

/**
 * Resolve which task a DONE/ERROR handshake belongs to, tolerating drift: coding agents
 * may rewrite STATUS.json without task_id (or with a stale one) and with an unexpected
 * turn. An exact task_id match always wins; otherwise the app's ACTIVE coder task is
 * used (turn only narrows the pool when several are active; most recently updated wins).
 */
function resolveHandshakeTask(app, status, tasks) {
  const exact = status.task_id
    ? tasks.find((x) => x.id === status.task_id && x.app === app.name) || null
    : null;
  if (exact) return { task: exact, drift: null };

  const candidates = tasks.filter((x) => x.app === app.name && CODER_ACTIVE_STATES.includes(x.status));
  if (!candidates.length) return { task: null, drift: null };
  let pool = candidates;
  const turn = Number(status.turn);
  if (candidates.length > 1 && Number.isFinite(turn)) {
    const byTurn = candidates.filter((x) => 1 + (getTaskDetail(x.id).followUps?.length || 0) === turn);
    if (byTurn.length) pool = byTurn;
  }
  const task = [...pool].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
  const drift = status.task_id
    ? `STATUS.json task_id "${status.task_id}" did not resolve for app "${app.name}" — matched active task ${task.id} by drift repair`
    : `STATUS.json has no task_id — matched active task ${task.id} for app "${app.name}"`;
  return { task, drift };
}

/**
 * Process one app's .taskpilot/STATUS.json handshake.
 * Returns { processed, taskId?, reason? }.
 */
export async function processAgentStatus(appName, { runRelayCycle = false } = {}) {
  const app = findApp(appName);
  if (!app) return { processed: false, reason: 'app-not-found' };
  const status = readStatusFile(app.path);
  const state = String(status?.state || '').toUpperCase();
  if (!status || !['DONE', 'ERROR'].includes(state)) {
    return { processed: false, reason: 'state:' + (status?.state || 'none') };
  }

  const { task, drift } = resolveHandshakeTask(app, status, loadTasks());
  if (drift) log(`Watcher: ${drift}`);
  if (!task) return { processed: false, reason: status.task_id ? 'task-not-found' : 'no-active-task' };
  if (!CODER_ACTIVE_STATES.includes(task.status)) {
    return { processed: false, reason: 'already-advanced:' + task.status };
  }

  // synthesize the Honest Completion Report into the existing outbox pipeline
  const outbox = path.join(path.dirname(path.dirname(task.file)), 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  let feedback = '';
  try {
    feedback = fs.readFileSync(path.join(app.path, '.taskpilot', 'FEEDBACK.md'), 'utf8');
  } catch { /* no feedback written — minimal report */ }
  if (!/\*\*STATUS:/i.test(feedback)) {
    feedback = `**STATUS: ${state === 'ERROR' ? 'failed' : 'done'}**\n\n` + feedback;
  }
  const reportFile = path.join(outbox, `report-${task.id}.md`);
  const reportText = `# Report — ${task.id} (via .taskpilot handshake, turn ${status.turn})\n\n${feedback.trim()}\n`;
  fs.writeFileSync(reportFile, reportText, 'utf8');
  const updated = updateTask(task.id, { reportFile });
  emitTaskEvent(task.id, 'watcher', { message: `IDE agent handshake: ${state} (turn ${status.turn}) — feedback packaged from .taskpilot/` });
  log(`Agent handshake: ${task.id} reported ${state} (turn ${status.turn}) — report synthesized → ${reportFile}`);

  // immediately run the ContextPackager on DONE/ERROR — the feedback package must be
  // ready for the architect right away, not on the next cycle/scan (task-001 stall fix)
  try {
    const failedLike = state === 'ERROR' || /\bSTATUS\s*:\s*(failed|error)\b/i.test(reportText);
    sweepCoderCycle(task.id, { source: 'watcher' });
    const packaged = await packageCoderFeedback(updated, { reportText });
    updateTaskDetail(task.id, (d) => {
      d.packagedFeedback = { payloadMarkdown: packaged.payloadMarkdown, gitSummary: packaged.gitSummary, contentHash: hash16(reportText), at: new Date().toISOString() };
      return d;
    });
    recordTurn(task.id, {
      agent_role: 'coder',
      raw_response: reportText,
      git_diff_summary: packaged.gitSummary,
      route: { from: 'DESKTOP', to: 'DESKTOP' },
      meta: { via: 'watcher-handshake', agentState: state },
    });
    if (!failedLike) {
      updateTaskDetail(task.id, (d) => { recordSuccess(d); return d; });
    }
    log(`ContextPackager: ${task.id} packaged from the handshake (${failedLike ? 'failed' : 'done'} report) — ready for the architect`);
  } catch (e) {
    log(`Watcher packaging error for ${task.id}: ${e.message} — the next cycle will retry`);
  }

  if (runRelayCycle) {
    try { await runCycle(); } catch (e) { log(`Watcher relay cycle error: ${e.message}`); }
  }
  return { processed: true, taskId: task.id, state };
}

function watchApp(appName, appPath) {
  const existing = watchers.get(appName);
  if (existing && existing.path === appPath) return;
  if (existing) { try { existing.watcher.close(); } catch { /* ignore */ } watchers.delete(appName); }

  const dir = path.join(appPath, '.taskpilot');
  try {
    fs.mkdirSync(dir, { recursive: true });
    let timer = null;
    const fire = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { processAgentStatus(appName, { runRelayCycle: true }).catch(() => {}); }, DEBOUNCE_MS);
    };
    const w = fs.watch(dir, { persistent: false }, (event, filename) => {
      if (!filename || /STATUS\.json$/i.test(filename)) fire();
    });
    w.on('error', () => {
      watchers.delete(appName);
      setTimeout(() => { try { watchApp(appName, findApp(appName)?.path || appPath); } catch { /* app gone */ } }, 5000);
    });
    watchers.set(appName, { watcher: w, path: appPath });
  } catch {
    // app dir may have vanished — the 15s scan will retry registration
  }
}

async function scanAndReconcile() {
  if (reconciling) return;
  reconciling = true;
  try {
    let processedAny = false;
    for (const a of loadApps()) {
      if (!fs.existsSync(a.path)) continue;
      watchApp(a.name, a.path); // (re)register watches, incl. newly added apps
      const r = await processAgentStatus(a.name, { runRelayCycle: false });
      if (r.processed) processedAny = true;
    }
    if (processedAny) await runCycle(); // one batched relay cycle for all completions
  } catch (e) {
    log(`Watcher scan error: ${e.message}`);
  } finally {
    reconciling = false;
  }
}

export function startWatcher() {
  if (running) return true;
  running = true;
  scanAndReconcile();
  scanTimer = setInterval(scanAndReconcile, SCAN_INTERVAL_MS);
  log('Workspace watcher started — monitoring .taskpilot/STATUS.json across registered apps');
  return true;
}

export function stopWatcher() {
  running = false;
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
  for (const [, entry] of watchers) { try { entry.watcher.close(); } catch { /* ignore */ } }
  watchers.clear();
  log('Workspace watcher stopped');
  return true;
}

export function isWatcherRunning() {
  return running;
}

/** One-shot reconcile (used by CLI `watch` warm-up and tests). */
export async function reconcileOnce() {
  await scanAndReconcile();
}
