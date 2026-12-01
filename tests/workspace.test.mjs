// Unit tests — Stage 3: .taskpilot/ workspace handshake, agent rules, watcher processing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-ws-'));
process.env.TASKPILOT_DATA_DIR = tmp; // must be set BEFORE importing modules
const appDir = path.join(tmp, 'ws-app');
fs.mkdirSync(appDir, { recursive: true });

const { addApp } = await import('../lib/config.js');
addApp('ws-app', appDir);
const { initWorkspace, dispatchHandshake, writeAgentRules, readStatusFile, RULES_BEGIN, RULES_END } = await import('../lib/workspace.js');
const { createTask, getTaskDetail, updateTaskDetail } = await import('../lib/store.js');
const { processAgentStatus } = await import('../lib/watcher.js');

test('initWorkspace creates .taskpilot with a FEEDBACK template', () => {
  const dir = initWorkspace(appDir);
  assert.ok(fs.existsSync(path.join(dir, 'FEEDBACK.md')));
  assert.match(fs.readFileSync(path.join(dir, 'FEEDBACK.md'), 'utf8'), /FEEDBACK/);
});

test('createTask dispatches HANDOFF.md + STATUS.json (turn 1) + extracts file paths', () => {
  const t = createTask({ app: 'ws-app', source: 'user', body: 'Fix the login bug in src/auth.js. See docs/guide.md for context.', title: 'WS probe' });
  globalThis.__probe = t.id;
  const dir = path.join(appDir, '.taskpilot');
  const handoff = fs.readFileSync(path.join(dir, 'HANDOFF.md'), 'utf8');
  assert.match(handoff, /HANDOFF — /);
  assert.match(handoff, /\*\*Task ID:\*\* /);
  assert.match(handoff, /src\/auth\.js/);
  assert.match(handoff, /docs\/guide\.md/);
  assert.match(handoff, /Strict Completion Rules/);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'STATUS.json'), 'utf8'));
  assert.equal(status.task_id, t.id);
  assert.equal(status.turn, 1);
  assert.equal(status.state, 'QUEUED');
  assert.ok(fs.existsSync(path.join(dir, 'FEEDBACK.md')));
});

test('agent DONE + FEEDBACK.md → processAgentStatus synthesizes an outbox report', async () => {
  const id = globalThis.__probe;
  updateTaskDetail(id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  const dir = path.join(appDir, '.taskpilot');
  fs.writeFileSync(path.join(dir, 'FEEDBACK.md'), 'Fixed src/auth.js; all tests pass.\n');
  fs.writeFileSync(path.join(dir, 'STATUS.json'), JSON.stringify({ task_id: id, turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));
  const r = await processAgentStatus('ws-app', { runRelayCycle: false });
  assert.equal(r.processed, true);
  assert.equal(r.taskId, id);
  const report = fs.readFileSync(path.join(appDir, 'taskpilot', 'outbox', `report-${id}.md`), 'utf8');
  assert.match(report, /\*\*STATUS: done\*\*/);
  assert.match(report, /all tests pass/);
});

test('STATUS.json mirrors canonical state; agent DONE survives non-advancing writes', () => {
  const id = globalThis.__probe;
  updateTaskDetail(id, (d) => { d.status = 'FEEDBACK_PACKAGING'; return d; });
  assert.equal(readStatusFile(appDir).state, 'FEEDBACK_PACKAGING');

  // agent writes DONE; a non-advancing server write (e.g. CODER_EXECUTING) must not clobber it
  fs.writeFileSync(path.join(appDir, '.taskpilot', 'STATUS.json'), JSON.stringify({ task_id: id, turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));
  updateTaskDetail(id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  assert.equal(readStatusFile(appDir).state, 'DONE');
});

test('follow-up dispatch increments turn in HANDOFF.md + STATUS.json', () => {
  const id = globalThis.__probe;
  const d = getTaskDetail(id);
  d.followUps.push({ at: new Date().toISOString(), body: 'Also add regression tests.', verdict: 'CHANGES_REQUESTED' });
  dispatchHandshake({ app: 'ws-app', id, title: d.title, body: d.body, followUps: d.followUps, state: 'READY_FOR_CODER' });
  const st = readStatusFile(appDir);
  assert.equal(st.turn, 2);
  assert.equal(st.state, 'READY_FOR_CODER');
  const handoff = fs.readFileSync(path.join(appDir, '.taskpilot', 'HANDOFF.md'), 'utf8');
  assert.match(handoff, /turn 2/);
  assert.match(handoff, /Also add regression tests/);
});

test('writeAgentRules refreshes .cursorrules/.roorules idempotently (no duplicate blocks)', () => {
  writeAgentRules('ws-app');
  writeAgentRules('ws-app');
  writeAgentRules('ws-app');
  for (const name of ['.cursorrules', '.roorules']) {
    const c = fs.readFileSync(path.join(appDir, name), 'utf8');
    assert.equal(c.split(RULES_BEGIN).length - 1, 1, `${name} has exactly one TASKPILOT block`);
    assert.equal(c.split(RULES_END).length - 1, 1, `${name} block is closed`);
    assert.match(c, /state": "DONE"/);
  }
});

test('agent ERROR → failed report synthesized', async () => {
  const id = globalThis.__probe;
  updateTaskDetail(id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  fs.writeFileSync(path.join(appDir, '.taskpilot', 'STATUS.json'), JSON.stringify({ task_id: id, turn: 2, state: 'ERROR', updated_at: new Date().toISOString() }));
  const r = await processAgentStatus('ws-app', { runRelayCycle: false });
  assert.equal(r.processed, true);
  const report = fs.readFileSync(path.join(appDir, 'taskpilot', 'outbox', `report-${id}.md`), 'utf8');
  assert.match(report, /\*\*STATUS: failed\*\*/);
});

test('unrelated/pending handshake states are ignored (no double processing)', async () => {
  fs.writeFileSync(path.join(appDir, '.taskpilot', 'STATUS.json'), JSON.stringify({ task_id: 'task-999', turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));
  const r1 = await processAgentStatus('ws-app', { runRelayCycle: false });
  assert.equal(r1.processed, false, 'unknown task id must be ignored');
  fs.writeFileSync(path.join(appDir, '.taskpilot', 'STATUS.json'), JSON.stringify({ task_id: globalThis.__probe, turn: 1, state: 'CODER_EXECUTING', updated_at: new Date().toISOString() }));
  const r2 = await processAgentStatus('ws-app', { runRelayCycle: false });
  assert.equal(r2.processed, false, 'non-DONE/ERROR states must be ignored');
});

test('cleanup: unregister test app + remove temp dir', async () => {
  const { removeApp } = await import('../lib/config.js');
  try { removeApp('ws-app'); } catch { /* already gone */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
