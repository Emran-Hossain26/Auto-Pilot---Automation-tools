// Stage 6 regression tests — the task-001 stall fix:
//  1. desktop apps NEVER get coder prompts served through the browser bridge
//     (GET /api/relay/next-prompt) — they receive .taskpilot/HANDOFF.md and the
//     file watcher owns completion detection;
//  2. the watcher matches .taskpilot/STATUS.json by the app's ACTIVE task even when
//     task_id is missing or stale and the turn drifted;
//  3. DONE triggers the ContextPackager immediately and the report dispatches to the
//     Browser Architect for review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-desktop-'));
process.env.TASKPILOT_DATA_DIR = tmp; // must be set BEFORE importing modules
const appDir = path.join(tmp, 'desktop-app');
fs.mkdirSync(appDir, { recursive: true });

const { addApp, loadConfig, saveConfig } = await import('../lib/config.js');
addApp('desktop-app', appDir); // NO browserCoder flag → desktop coder lane (the default)
const cfg = loadConfig();
cfg.provider = 'manual';
cfg.cycleMode = 'full-auto';
cfg.autoCopyTriggerPrompt = false;
saveConfig(cfg);

const { createTask, getTaskDetail, updateTaskDetail, loadTasks, deleteTask } = await import('../lib/store.js');
const { getNextPrompt } = await import('../lib/relay-engine.js');
const { processAgentStatus } = await import('../lib/watcher.js');
const { runCycle } = await import('../lib/cycle.js');
const { readStatusFile } = await import('../lib/workspace.js');

test('desktop coder work is never routed to the browser bridge', async () => {
  const t = createTask({ app: 'desktop-app', source: 'user', body: 'Build health-check.js printing a JSON status object.', title: 'Desktop probe' });
  globalThis.__dtask = t.id;

  const np = await getNextPrompt();
  assert.equal(np.payload, null, 'the browser bridge must NOT receive a desktop coder prompt');
  assert.equal(np.target_role, null, 'no browser role may be assigned for desktop coder work');
  assert.equal(np.reason, 'idle');

  const d = getTaskDetail(t.id);
  assert.equal(d.status, 'QUEUED', 'the desktop task stays in the coder lane owned by the file watcher');
  assert.ok(!d.lastRoute?.to, 'no BROWSER route may be recorded for desktop coder work');
  assert.equal(d.turns.filter((x) => x.agent_role === 'coder').length, 0, 'no coder fetch turn may be recorded via the bridge');
  assert.ok(fs.existsSync(path.join(appDir, '.taskpilot', 'HANDOFF.md')), 'the task is delivered via .taskpilot/HANDOFF.md');
});

test('watcher matches STATUS.json with NO task_id (drift) and packages DONE immediately', async () => {
  const id = globalThis.__dtask;
  const dir = path.join(appDir, '.taskpilot');
  fs.writeFileSync(path.join(dir, 'FEEDBACK.md'), 'Implemented health-check.js; verified JSON output and exit code 0.\n');
  // the exact task-001 stall shape: the agent rewrote STATUS.json without task_id
  fs.writeFileSync(path.join(dir, 'STATUS.json'), JSON.stringify({ turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));

  const r = await processAgentStatus('desktop-app', { runRelayCycle: false });
  assert.equal(r.processed, true, 'the DONE handshake must be processed despite the missing task_id');
  assert.equal(r.taskId, id, 'the handshake must match the app active task');

  const d = getTaskDetail(id);
  assert.equal(d.status, 'FEEDBACK_PACKAGING', 'DONE must immediately run the ContextPackager sweep');
  assert.ok(d.packagedFeedback?.payloadMarkdown, 'the feedback package must be built right away');
  assert.match(d.packagedFeedback.payloadMarkdown, /Implemented health-check\.js/, 'the package carries the agent feedback');
  assert.ok(fs.existsSync(path.join(appDir, 'taskpilot', 'outbox', `report-${id}.md`)), 'report synthesized into the outbox');
  const lastTurn = d.turns.at(-1);
  assert.equal(lastTurn.meta?.via, 'watcher-handshake', 'the handshake turn is recorded');
});

test('stale task_id + drifted turn still match the active task', async () => {
  const id = globalThis.__dtask;
  // simulate a changes-requested round: the task is back in the coder lane (turn 2)
  updateTaskDetail(id, (d) => { d.status = 'READY_FOR_CODER'; return d; });
  const dir = path.join(appDir, '.taskpilot');
  fs.writeFileSync(path.join(dir, 'FEEDBACK.md'), 'Applied follow-up; tests pass.\n');
  // stale id (task-999 does not exist) AND wrong turn (7) — must still match by drift repair
  fs.writeFileSync(path.join(dir, 'STATUS.json'), JSON.stringify({ task_id: 'task-999', turn: 7, state: 'DONE', updated_at: new Date().toISOString() }));

  const r = await processAgentStatus('desktop-app', { runRelayCycle: false });
  assert.equal(r.processed, true, 'a stale task_id must not orphan a DONE handshake');
  assert.equal(r.taskId, id);
  assert.equal(getTaskDetail(id).status, 'FEEDBACK_PACKAGING');
  assert.match(getTaskDetail(id).packagedFeedback.payloadMarkdown, /Applied follow-up/);
});

test('packaged report dispatches to the Browser Architect for review', async () => {
  const id = globalThis.__dtask;
  const r = await runCycle(); // full-auto + manual provider → clipboard dispatch
  assert.equal(r.action, 'manual-report-copied', 'the packaged report is dispatched');
  const d = getTaskDetail(id);
  assert.equal(d.status, 'ARCHITECT_PENDING', 'the task routes to the architect');
  assert.equal(d.lastRoute?.to, 'BROWSER', 'the architect package is routed to the BROWSER node');
  assert.equal(d.lastRoute?.kind, 'architect');

  const np = await getNextPrompt();
  assert.equal(np.target_role, 'architect', 'the browser architect fetch receives the review package');
  assert.equal(np.task_id, id);
  assert.match(np.payload, /Applied follow-up/, 'the architect payload includes the latest coder result');
});

test('exact task_id still wins over fallback matching; already-advanced handshakes are ignored', async () => {
  const t = createTask({ app: 'desktop-app', source: 'user', body: 'Second probe for exact-match behavior.', title: 'Exact probe' });
  const dir = path.join(appDir, '.taskpilot');
  fs.writeFileSync(path.join(dir, 'FEEDBACK.md'), 'work done\n');
  fs.writeFileSync(path.join(dir, 'STATUS.json'), JSON.stringify({ task_id: t.id, turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));
  const r1 = await processAgentStatus('desktop-app', { runRelayCycle: false });
  assert.equal(r1.processed, true);
  assert.equal(r1.taskId, t.id, 'exact id match is used');

  // replaying the same DONE must NOT reprocess or grab another task
  fs.writeFileSync(path.join(dir, 'STATUS.json'), JSON.stringify({ task_id: t.id, turn: 1, state: 'DONE', updated_at: new Date().toISOString() }));
  const r2 = await processAgentStatus('desktop-app', { runRelayCycle: false });
  assert.equal(r2.processed, false, 'already-advanced tasks are not reprocessed');
  assert.match(r2.reason, /^already-advanced:/);
  deleteTask(t.id);
});

test('runCycle dispatches QUEUED user-source desktop tasks to the coder lane', async () => {
  // hermetic slate — one STATUS.json per app, so leftover tasks would clobber assertions
  for (const x of loadTasks()) { try { deleteTask(x.id); } catch { /* ignore */ } }
  const u = createTask({ app: 'desktop-app', source: 'user', body: 'Auto-dispatch probe: build the widget in src/widget.js.', title: 'Auto probe' });
  assert.equal(getTaskDetail(u.id).status, 'QUEUED', 'fresh desktop task starts QUEUED');

  const r = await runCycle();
  assert.equal(r.action, 'dispatched', 'the cycle reports the dispatch');

  const d = getTaskDetail(u.id);
  assert.equal(d.status, 'READY_FOR_CODER', 'user-source desktop task hands off to the local coding agent');
  assert.ok(d.transitionLog.some((e) => e.from === 'QUEUED' && e.to === 'READY_FOR_CODER' && e.source === 'cycle'),
    'the dispatch transition is audited with source "cycle"');

  const st = readStatusFile(appDir);
  assert.equal(st.task_id, u.id, 'the handshake is refreshed for the dispatched task');
  assert.equal(st.state, 'READY_FOR_CODER', 'STATUS.json mirrors the dispatched state');
  const handoff = fs.readFileSync(path.join(appDir, '.taskpilot', 'HANDOFF.md'), 'utf8');
  assert.match(handoff, /Auto-dispatch probe/, 'HANDOFF.md carries the task spec');
  deleteTask(u.id);
});

test('runCycle routes QUEUED architect-source desktop tasks to the browser architect', async () => {
  const a = createTask({ app: 'desktop-app', source: 'architect', body: 'Architect probe: refine the widget spec before coding.', title: 'Arch probe' });
  await runCycle();
  const d = getTaskDetail(a.id);
  assert.equal(d.status, 'ARCHITECT_PENDING', 'architect-source tasks go to the browser architect kickoff');
  assert.ok(d.transitionLog.some((e) => e.from === 'QUEUED' && e.to === 'ARCHITECT_PENDING' && e.source === 'cycle'));
  const np = await getNextPrompt();
  assert.equal(np.target_role, 'architect', 'the browser extension fetch receives the kickoff');
  assert.equal(np.task_id, a.id);
  deleteTask(a.id);
});

test('runCycle never touches QUEUED tasks on browser-coder apps (bridge owns them)', async () => {
  const { loadApps, saveApps } = await import('../lib/config.js');
  saveApps(loadApps().map((x) => (x.name === 'desktop-app' ? { ...x, browserCoder: true } : x)));
  const b = createTask({ app: 'desktop-app', source: 'user', body: 'Browser-coder probe: stays QUEUED for the bridge fetch.', title: 'Bridge probe' });
  const r = await runCycle();
  assert.equal(getTaskDetail(b.id).status, 'QUEUED', 'the cycle must not dispatch browser-coder apps');
  assert.notEqual(r.action, 'dispatched');
  const np = await getNextPrompt();
  assert.equal(np.task_id, b.id, 'the bridge coder fetch owns the QUEUED task');
  // restore the desktop default + clean up
  saveApps(loadApps().map((x) => (x.name === 'desktop-app' ? { ...x, browserCoder: false } : x)));
  deleteTask(b.id);
});

test('cleanup: remove test app + temp dir', async () => {
  for (const x of loadTasks()) { try { deleteTask(x.id); } catch { /* ignore */ } }
  const { removeApp } = await import('../lib/config.js');
  try { removeApp('desktop-app'); } catch { /* already gone */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
