// TaskPilot — task store
// - tasks.json                : fast summary index (id, app, title, status, …)
// - data/tasks/<id>.json      : full per-task structured store (turn-by-turn history,
//                               transition audit log, alerts, guard counters) — survives restarts
// - state.json                : global tool state (paused, pendingQuestion, relay session…)
// Legacy v1.x statuses are migrated to the canonical state machine on load.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonAtomic, findApp } from './config.js';
import { TOOL_ROOT } from './config.js';
import { mapLegacyStatus, STATES } from './state-machine.js';
import { emitTaskEvent } from './events.js';
import { dispatchHandshake, syncStatusFromDetail } from './workspace.js';

const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const TASKS_DIR = path.join(DATA_DIR, 'tasks');

function taskDetailFile(id) {
  return path.join(TASKS_DIR, `${id}.json`);
}

export function loadTasks() {
  const index = readJson(TASKS_FILE, { tasks: [] }).tasks;
  let changed = false;
  for (const t of index) {
    const canonical = mapLegacyStatus(t.status);
    if (t.status !== canonical) {
      t.status = canonical;
      changed = true;
    }
    if (!fs.existsSync(taskDetailFile(t.id))) {
      writeDetail(synthesizeDetail(t));
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(TASKS_FILE, { tasks: index });
  return index;
}

export function saveTasks(list) {
  writeJsonAtomic(TASKS_FILE, { tasks: list });
}

export function loadState() {
  return readJson(STATE_FILE, {
    paused: false,
    pendingQuestion: null, // { question, ts }
    readyReport: null,     // { taskId, app } — manual mode: report copied, awaiting paste-back
    lastCycleAt: null,
    lastReplyAt: null,
    relaySession: { id: 1, turns: 0 }, // browser bridge session (context window guard)
    dispatchGate: null,    // { taskId, app, at } — semi-auto hold before dispatch
  });
}

export function saveState(state) {
  writeJsonAtomic(STATE_FILE, state);
}

function nextTaskId(tasks) {
  const max = tasks.reduce((acc, t) => {
    const n = Number(String(t.id).replace('task-', ''));
    return Number.isFinite(n) ? Math.max(acc, n) : acc;
  }, 0);
  return `task-${String(max + 1).padStart(3, '0')}`;
}

export function appPilotDir(appName) {
  const app = findApp(appName);
  if (!app) throw new Error(`App "${appName}" is not registered — register it first: \`taskpilot app add\` or Dashboard → Apps`);
  return path.join(app.path, 'taskpilot');
}

function copyProtocol(appDir) {
  const src = path.join(TOOL_ROOT, 'protocols', 'GLM-PROTOCOL.md');
  const dest = path.join(appDir, 'GLM-PROTOCOL.md');
  try {
    fs.copyFileSync(src, dest);
  } catch {
    // missing protocol file must not block task creation
  }
}

function synthesizeDetail(summary) {
  return {
    id: summary.id,
    app: summary.app,
    source: summary.source,
    title: summary.title,
    body: null, // unknown for legacy tasks — inbox file is the source of truth
    file: summary.file,
    status: summary.status,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    reportFile: summary.reportFile || null,
    sentAt: summary.sentAt || null,
    reviewedAt: summary.reviewedAt || null,
    transitionLog: [],
    turns: [],
    alerts: [],
    retries: 0,
    consecutiveIdenticalErrors: 0,
    lastErrorSignature: null,
    packagedFeedback: null, // { payloadMarkdown, gitSummary, at }
    lastPrompt: null,       // last prompt payload sent for this task
    followUps: [],          // architect follow-up instructions (changes-requested loop)
  };
}

function writeDetail(detail) {
  if (!detail || !detail.id) {
    throw new Error('writeDetail called without a task id — refusing to persist orphan data');
  }
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  writeJsonAtomic(taskDetailFile(detail.id), detail);
}

export function getTaskDetail(id) {
  const detail = readJson(taskDetailFile(id), null);
  if (detail) return detail;
  const summary = loadTasks().find((t) => t.id === id);
  if (!summary) throw new Error(`Task ${id} not found`);
  const synthesized = synthesizeDetail(summary);
  writeDetail(synthesized);
  return synthesized;
}

/** Mutate a task detail through a function and persist (index stays in sync).
 *  Contract: the mutator mutates the detail in place and MUST return that same
 *  detail object (not a wrapper) — fail-fast otherwise, so mutations never get lost. */
export function updateTaskDetail(id, mutator) {
  const detail = getTaskDetail(id);
  const result = mutator(detail);
  if (result == null) {
    saveDetail(detail);
    return detail;
  }
  if (result.id !== id) {
    throw new Error(`updateTaskDetail mutator must return the mutated detail object, got a wrapper with keys: ${Object.keys(result).join(', ')}`);
  }
  saveDetail(result);
  return result;
}

function saveDetail(detail) {
  detail.updatedAt = new Date().toISOString();
  writeDetail(detail);
  const tasks = loadTasks();
  const t = tasks.find((x) => x.id === detail.id);
  if (t) {
    Object.assign(t, {
      title: detail.title,
      status: detail.status,
      updatedAt: detail.updatedAt,
      reportFile: detail.reportFile,
      sentAt: detail.sentAt,
      reviewedAt: detail.reviewedAt,
      held: detail.held || false,
      reportAt: detail.reportAt || null,
    });
    saveTasks(tasks);
  }
  // mirror the canonical state into the agent-facing .taskpilot/STATUS.json
  syncStatusFromDetail(detail);
}

export function createTask({ app, source, body, title }) {
  const appInfo = findApp(app);
  const appDir = appPilotDir(app);
  const inbox = path.join(appDir, 'inbox');
  const outbox = path.join(appDir, 'outbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.mkdirSync(outbox, { recursive: true });
  copyProtocol(appDir);

  const tasks = loadTasks();
  const id = nextTaskId(tasks);
  const now = new Date().toISOString();
  const file = path.join(inbox, `${id}.md`);
  const heading = (title || body.split('\n')[0].slice(0, 90) || 'Task').trim();

  const content = [
    `# ${id} — ${heading}`,
    '',
    `- **App:** ${app}`,
    `- **Source:** ${source}`,
    `- **Created:** ${now}`,
    '',
    '---',
    '',
    body.trim(),
    '',
    '---',
    '',
    `> Rules & report format: see \`GLM-PROTOCOL.md\` in this folder.`,
    `> When done, write the report to \`outbox/report-${id}.md\`.`,
    '',
  ].join('\n');
  fs.writeFileSync(file, content, 'utf8');

  const summary = {
    id,
    app,
    source,
    title: heading,
    file,
    status: STATES.QUEUED,
    createdAt: now,
    updatedAt: now,
    reportFile: null,
    sentAt: null,
    reviewedAt: null,
  };
  tasks.push(summary);
  saveTasks(tasks);

  const detail = synthesizeDetail(summary);
  detail.body = body.trim();
  detail.transitionLog = [{ from: null, to: STATES.QUEUED, at: now, source: 'create', note: 'task created' }];
  saveDetail(detail);
  emitTaskEvent(id, 'created', { app, title: heading });
  // .taskpilot/ agent handshake (HANDOFF.md / STATUS.json / FEEDBACK.md template)
  try {
    dispatchHandshake({ app: appInfo, id, title: heading, body: body.trim(), followUps: [], state: STATES.QUEUED });
  } catch { /* handshake is best-effort; the inbox flow still works */ }
  return summary;
}

export function updateTask(id, patch) {
  const tasks = loadTasks();
  const t = tasks.find((x) => x.id === id);
  if (!t) throw new Error(`Task ${id} not found`);
  Object.assign(t, patch, { updatedAt: new Date().toISOString() });
  saveTasks(tasks);
  try {
    const detail = getTaskDetail(id);
    Object.assign(detail, patch, { updatedAt: t.updatedAt });
    saveDetail(detail);
  } catch {
    // index-only patch (e.g. unknown legacy row) is acceptable
  }
  emitTaskEvent(id, 'updated', { patch: Object.keys(patch) });
  return t;
}

export function deleteTask(id) {
  const tasks = loadTasks();
  const idx = tasks.findIndex((x) => x.id === id);
  if (idx === -1) throw new Error(`Task ${id} not found`);
  const [removed] = tasks.splice(idx, 1);
  saveTasks(tasks);
  try { fs.unlinkSync(removed.file); } catch { /* already gone */ }
  if (removed.reportFile) {
    try { fs.unlinkSync(removed.reportFile); } catch { /* ignore */ }
  }
  try { fs.unlinkSync(taskDetailFile(id)); } catch { /* ignore */ }
  // clear global references to the deleted task
  const state = loadState();
  if (state.dispatchGate?.taskId === id) state.dispatchGate = null;
  if (state.readyReport?.taskId === id) state.readyReport = null;
  saveState(state);
  emitTaskEvent(id, 'deleted', {});
  return removed;
}

export function findReportPath(task) {
  // task.file = <app>\taskpilot\inbox\<id>.md → outbox = <app>\taskpilot\outbox
  const appDir = path.dirname(path.dirname(task.file));
  const candidate = path.join(appDir, 'outbox', `report-${task.id}.md`);
  return fs.existsSync(candidate) ? candidate : null;
}

// ---- turn-by-turn history + alerts (per-task structured store) ----

/**
 * Record one relay turn.
 * turn: { agent_role, prompt_sent, raw_response, git_diff_summary, duration_ms, route: {from,to}, meta? }
 * route tracks the bidirectional node flow: BROWSER | DESKTOP | OPERATOR | SYSTEM.
 */
export function recordTurn(id, turn) {
  const detail = getTaskDetail(id);
  detail.turns.push({
    turn_number: detail.turns.length + 1,
    agent_role: turn.agent_role || 'system',
    prompt_sent: turn.prompt_sent ?? null,
    raw_response: turn.raw_response ?? null,
    git_diff_summary: turn.git_diff_summary ?? null,
    timestamp: new Date().toISOString(),
    duration_ms: turn.duration_ms ?? null,
    route: turn.route || null,
    meta: turn.meta || {},
  });
  saveDetail(detail);
  const ev = emitTaskEvent(id, 'turn', { turn_number: detail.turns.length, agent_role: detail.turns.at(-1).agent_role, route: detail.turns.at(-1).route });
  return ev;
}

export function addAlert(id, alert) {
  const detail = getTaskDetail(id);
  detail.alerts.push({
    level: alert.level || 'info',
    type: alert.type || 'general',
    message: alert.message || '',
    ts: new Date().toISOString(),
  });
  if (detail.alerts.length > 100) detail.alerts = detail.alerts.slice(-100);
  saveDetail(detail);
  emitTaskEvent(id, 'alert', { level: detail.alerts.at(-1).level, type: detail.alerts.at(-1).type, message: alert.message });
}

/** Chronological event list for SSE replay / polling. */
export function listTaskEvents(id) {
  const detail = getTaskDetail(id);
  const events = [];
  for (const t of detail.turns) {
    events.push({ type: 'turn', ts: t.timestamp, data: { turn_number: t.turn_number, agent_role: t.agent_role, git_diff_summary: t.git_diff_summary, duration_ms: t.duration_ms, route: t.route } });
  }
  for (const a of detail.alerts) {
    events.push({ type: 'alert', ts: a.ts, data: { level: a.level, type: a.type, message: a.message } });
  }
  for (const tr of detail.transitionLog) {
    events.push({ type: 'transition', ts: tr.at, data: { from: tr.from, to: tr.to, source: tr.source, note: tr.note } });
  }
  events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return events;
}
