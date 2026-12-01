// Unit tests — Stage 4: semi-auto dispatch gate, held-task skip, dispatch function
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-gate-'));
process.env.TASKPILOT_DATA_DIR = tmp;
const appDir = path.join(tmp, 'gate-app');
fs.mkdirSync(appDir, { recursive: true });

const { addApp, loadConfig, saveConfig, loadApps, saveApps } = await import('../lib/config.js');
addApp('gate-app', appDir);
// Stage 6: this suite exercises the BROWSER coder fetch lane — explicit opt-in required.
saveApps(loadApps().map((a) => (a.name === 'gate-app' ? { ...a, browserCoder: true } : a)));
const cfg = loadConfig();
cfg.provider = 'manual';
cfg.cycleMode = 'semi-auto';
saveConfig(cfg);

const { createTask, loadTasks, updateTaskDetail, getTaskDetail, loadState, saveState } = await import('../lib/store.js');
const { runCycle, dispatchPackagedReport } = await import('../lib/cycle.js');
const { getNextPrompt, sweepCoderCycle, markSentToArchitect } = await import('../lib/relay-engine.js');
const { packageCoderFeedback } = await import('../lib/context-packager.js');
const { updateTask } = await import('../lib/store.js');

function writeReport(task) {
  fs.writeFileSync(path.join(appDir, 'taskpilot', 'outbox', `report-${task.id}.md`), '# Report\n\n**STATUS: done**\n\nwork completed.\n');
}

test('semi-auto mode: cycle packages the report and HOLDS at the dispatch gate', async () => {
  const t = createTask({ app: 'gate-app', source: 'user', body: 'gate probe one' });
  updateTaskDetail(t.id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  writeReport(t);
  const r = await runCycle();
  assert.equal(r.action, 'awaiting-dispatch-approval', 'semi-auto must hold before dispatch');
  const st = loadState();
  assert.equal(st.dispatchGate?.taskId, t.id, 'dispatch gate must reference the packaged task');
  assert.equal(getTaskDetail(t.id).status, 'FEEDBACK_PACKAGING', 'task stays packaged until approved');
  globalThis.__gateTask = t.id;
});

test('dispatchPackagedReport releases the gate and advances to ARCHITECT_PENDING', async () => {
  const id = globalThis.__gateTask;
  const r = await dispatchPackagedReport(id, { source: 'test-gate' });
  assert.equal(r.mode, 'manual');
  assert.match(r.message, /copied to clipboard/);
  assert.equal(getTaskDetail(id).status, 'ARCHITECT_PENDING');
  assert.equal(loadState().dispatchGate, null, 'gate must clear after dispatch');
});

test('full-auto mode: cycle dispatches immediately (no gate)', async () => {
  const cfg2 = loadConfig();
  cfg2.cycleMode = 'full-auto';
  saveConfig(cfg2);
  const t = createTask({ app: 'gate-app', source: 'user', body: 'gate probe two (full-auto)' });
  updateTaskDetail(t.id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  writeReport(t);
  const r = await runCycle();
  assert.equal(r.action, 'manual-report-copied', 'full-auto dispatches right away (manual provider = clipboard)');
  assert.equal(getTaskDetail(t.id).status, 'ARCHITECT_PENDING');
  assert.equal(loadState().dispatchGate, null);
  cfg2.cycleMode = 'semi-auto';
  saveConfig(cfg2);
});

test('held tasks are skipped by the relay (next-prompt + send phase)', async () => {
  const cfg3 = loadConfig();
  cfg3.cycleMode = 'manual';
  saveConfig(cfg3);
  // clean slate — earlier tests leave tasks in ARCHITECT_PENDING etc.
  const { deleteTask } = await import('../lib/store.js');
  for (const x of loadTasks()) { try { deleteTask(x.id); } catch { /* ignore */ } }
  const t = createTask({ app: 'gate-app', source: 'user', body: 'held probe' });
  updateTaskDetail(t.id, (d) => { d.held = true; return d; }); // QUEUED + held
  const np = await getNextPrompt();
  assert.equal(np.payload, null, 'held task must not be dispatched to the coder');
  assert.equal(np.reason, 'idle');
  // release → coder payload appears
  updateTaskDetail(t.id, (d) => { d.held = false; return d; });
  const np2 = await getNextPrompt();
  assert.equal(np2.target_role, 'coder');
  assert.equal(np2.task_id, t.id);
  globalThis.__heldTask = t.id;
});

test('held tasks are skipped by the send phase too', async () => {
  const id = globalThis.__heldTask;
  // task is CODER_EXECUTING after the fetch above; give it a report + hold it
  updateTaskDetail(id, (d) => { d.held = true; return d; });
  writeReport({ id });
  const r = await runCycle();
  assert.equal(r.action, 'idle', 'held task must not be DISPATCHED while held');
  assert.equal(getTaskDetail(id).status, 'FEEDBACK_PACKAGING', 'packaging may proceed while held — dispatch is what waits');
  // release → the packaged report dispatches (manual mode = clipboard)
  updateTaskDetail(id, (d) => { d.held = false; return d; });
  const r2 = await runCycle();
  assert.equal(r2.action, 'manual-report-copied');
  assert.equal(getTaskDetail(id).status, 'ARCHITECT_PENDING');
});

test('cleanup: remove app + temp dir', async () => {
  const { removeApp } = await import('../lib/config.js');
  for (const t of loadTasks()) { try { await import('./lib/store.js').then((m) => m.deleteTask(t.id)); } catch { /* ignore */ } }
  try { removeApp('gate-app'); } catch { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
