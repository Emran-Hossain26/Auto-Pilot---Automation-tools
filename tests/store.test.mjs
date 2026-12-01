// Unit tests — per-task structured store: turn history, alerts, migration, event log
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-store-'));
process.env.TASKPILOT_DATA_DIR = tmp; // must be set BEFORE importing store/config

const { loadTasks, getTaskDetail, updateTaskDetail, recordTurn, addAlert, listTaskEvents, createTask, deleteTask } = await import('../lib/store.js');

test('legacy statuses in tasks.json migrate to canonical states on load', () => {
  fs.writeFileSync(path.join(tmp, 'tasks.json'), JSON.stringify({
    tasks: [
      { id: 'task-001', app: 'x', title: 'legacy queued', file: 'C:/nowhere/task-001.md', status: 'queued', createdAt: '2026-01-01', updatedAt: '2026-01-01', reportFile: null, sentAt: null, reviewedAt: null },
      { id: 'task-002', app: 'x', title: 'legacy sent', file: 'C:/nowhere/task-002.md', status: 'sent', createdAt: '2026-01-01', updatedAt: '2026-01-01', reportFile: null, sentAt: null, reviewedAt: null },
    ],
  }));
  const tasks = loadTasks();
  assert.equal(tasks[0].status, 'QUEUED');
  assert.equal(tasks[1].status, 'ARCHITECT_PENDING');
  // detail files were synthesized so tasks survive restarts
  assert.ok(fs.existsSync(path.join(tmp, 'tasks', 'task-001.json')));
  const d = getTaskDetail('task-002');
  assert.equal(d.status, 'ARCHITECT_PENDING');
  assert.equal(Array.isArray(d.turns), true);
});

test('recordTurn builds full turn-by-turn history with numbered turns', () => {
  recordTurn('task-001', { agent_role: 'coder', raw_response: 'report v1', git_diff_summary: '2 files', duration_ms: 1200 });
  recordTurn('task-001', { agent_role: 'architect', prompt_sent: 'review this', raw_response: 'VERDICT: APPROVED', duration_ms: 800 });
  const d = getTaskDetail('task-001');
  assert.equal(d.turns.length, 2);
  assert.equal(d.turns[0].turn_number, 1);
  assert.equal(d.turns[1].turn_number, 2);
  assert.equal(d.turns[1].agent_role, 'architect');
  assert.equal(d.turns[1].duration_ms, 800);
  assert.ok(d.turns[0].timestamp);
});

test('alerts are appended and capped; listTaskEvents merges turns+alerts+transitions chronologically', () => {
  addAlert('task-001', { type: 'loop-guard', level: 'error', message: 'paused after 3 attempts' });
  addAlert('task-001', { type: 'verdict', level: 'success', message: 'approved' });
  const d = getTaskDetail('task-001');
  assert.equal(d.alerts.length, 2);

  const events = listTaskEvents('task-001');
  assert.ok(events.length >= d.turns.length + d.alerts.length);
  const sorted = [...events].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  assert.deepEqual(events, sorted, 'events must be chronological');
  assert.ok(events.some((e) => e.type === 'turn'));
  assert.ok(events.some((e) => e.type === 'alert'));
  assert.ok(events.some((e) => e.type === 'transition') || d.transitionLog.length === 0);
});

test('updateTaskDetail mutates and persists detail (index stays in sync)', () => {
  updateTaskDetail('task-002', (d) => {
    d.body = 'new spec body';
    d.status = 'READY_FOR_CODER';
    return d;
  });
  assert.equal(getTaskDetail('task-002').body, 'new spec body');
  const idx = loadTasks().find((t) => t.id === 'task-002');
  assert.equal(idx.status, 'READY_FOR_CODER');
});

test('deleteTask removes index entry + detail file', async () => {
  const { addApp, removeApp } = await import('../lib/config.js');
  const appDir = path.join(tmp, 'app-under-test');
  fs.mkdirSync(appDir, { recursive: true });
  try { removeApp('store-test-app'); } catch { /* not registered yet */ }
  addApp('store-test-app', appDir);
  const t = createTask({ app: 'store-test-app', source: 'user', body: 'hello spec' });
  assert.equal(t.status, 'QUEUED');
  assert.ok(fs.existsSync(t.file));
  assert.ok(fs.existsSync(path.join(tmp, 'tasks', `${t.id}.json`)));
  deleteTask(t.id);
  assert.equal(loadTasks().find((x) => x.id === t.id), undefined);
  assert.equal(fs.existsSync(t.file), false);
  assert.equal(fs.existsSync(path.join(tmp, 'tasks', `${t.id}.json`)), false);
});

test('cleanup: unregister test app + remove temp data dir', async () => {
  const { removeApp } = await import('../lib/config.js');
  try { removeApp('store-test-app'); } catch { /* already gone */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
