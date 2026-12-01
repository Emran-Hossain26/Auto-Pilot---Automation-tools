// Relay — per-task persistent store: data/relay/tasks/<id>/{task.json, turns.json}
// Structured JSON store (zero-dependency choice per spec); survives server restarts.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { emitEvent } from './events.js';

const RELAY_ROOT = path.join(DATA_DIR, 'relay', 'tasks');

export function taskDir(taskId) {
  return path.join(RELAY_ROOT, taskId);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function loadRelayTask(taskId) {
  return readJson(path.join(taskDir(taskId), 'task.json'), null);
}

export function saveRelayTask(relayTask) {
  writeJsonAtomic(path.join(taskDir(relayTask.id), 'task.json'), relayTask);
  emitEvent(relayTask.id, 'state_changed', { status: relayTask.status, retryCount: relayTask.retryCount });
}

export function loadTurns(taskId) {
  return readJson(path.join(taskDir(taskId), 'turns.json'), []);
}

export function appendTurn(taskId, turn) {
  const turns = loadTurns(taskId);
  const entry = {
    turn_number: turns.length + 1,
    agent_role: turn.agentRole,            // operator | architect | coder | system
    prompt_sent: turn.promptSent || null,
    raw_response: turn.rawResponse || null,
    git_diff_summary: turn.gitDiffSummary || null,
    timestamp: new Date().toISOString(),
    duration_ms: turn.durationMs ?? null,
    meta: turn.meta || {},
  };
  turns.push(entry);
  writeJsonAtomic(path.join(taskDir(taskId), 'turns.json'), turns);
  emitEvent(taskId, 'turn_logged', { turnNumber: entry.turn_number, agentRole: entry.agent_role });
  return entry;
}

export function deleteRelayTask(taskId) {
  try {
    fs.rmSync(taskDir(taskId), { recursive: true, force: true });
  } catch {
    // ignore
  }
}

// ---- legacy migration: old flat statuses -> relay store + state machine enum ----
const LEGACY_MAP = {
  queued: 'READY_FOR_CODER',
  reported: 'FEEDBACK_PACKAGING',
  sent: 'ARCHITECT_REVIEWING',
  reviewed: 'COMPLETED',
  cancelled: 'CANCELLED',
};

export function migrateLegacyTask(task) {
  const existing = loadRelayTask(task.id);
  if (existing) return existing;
  const now = new Date().toISOString();
  const relayTask = {
    id: task.id,
    app: task.app,
    status: LEGACY_MAP[task.status] || task.status || 'READY_FOR_CODER',
    retryCount: 0,
    consecutiveIdenticalErrors: 0,
    lastErrorSignature: null,
    errorSignatures: [],
    needsArchitect: task.source === 'architect' ? false : false, // legacy tasks already have their spec
    createdAt: task.createdAt || now,
    updatedAt: now,
    outcome: null,
  };
  saveRelayTask(relayTask);
  if (task.reportFile) {
    try {
      appendTurn(task.id, { agentRole: 'coder', rawResponse: task.reportFile, meta: { legacy: true, note: 'report file recorded during migration' } });
    } catch {
      // ignore
    }
  }
  appendTurn(task.id, { agentRole: 'system', meta: { note: `migrated from legacy status "${task.status}"` } });
  return relayTask;
}
