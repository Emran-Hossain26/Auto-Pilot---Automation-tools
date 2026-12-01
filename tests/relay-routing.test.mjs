// Stage 5 MANDATORY verification tests — bidirectional relay routing,
// anti-echo guard, hard DONE termination, local report writes (UTF-8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-relay-'));
process.env.TASKPILOT_DATA_DIR = tmp;
const appDir = path.join(tmp, 'relay-app');
fs.mkdirSync(appDir, { recursive: true });

const { addApp, loadConfig, saveConfig, loadApps, saveApps } = await import('../lib/config.js');
addApp('relay-app', appDir);
// Stage 6: coder prompts are desktop-first (HANDOFF.md + file watcher). This suite
// exercises the BROWSER coder lane, so the app explicitly opts in to it.
saveApps(loadApps().map((a) => (a.name === 'relay-app' ? { ...a, browserCoder: true } : a)));
const cfg = loadConfig();
cfg.provider = 'manual';
cfg.cycleMode = 'full-auto'; // dispatch immediately so turns flow without operator clicks
cfg.autoCopyTriggerPrompt = false;
saveConfig(cfg);

const { createTask, loadTasks, getTaskDetail, updateTaskDetail, deleteTask } = await import('../lib/store.js');
const { ingestBrowserResponse, getNextPrompt } = await import('../lib/relay-engine.js');
const { deliverArchitectReply } = await import('../lib/cycle.js');
const { checkAntiEcho, isDoneSignal, similarity, sanitizeReply } = await import('../lib/anti-echo.js');

function writeOutboxReport(task, text) {
  const outbox = path.join(appDir, 'taskpilot', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, `report-${task.id}.md`);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

// ============================================================
// Test 1 — Anti-Echo: a duplicated/echoed reply is BLOCKED and
//          raises LOOP_DETECTED instead of spawning tasks.
// ============================================================
test('Test 1 — Anti-Echo: echoed response triggers LOOP_DETECTED and halts (no new tasks)', async () => {
  const tasksBefore = loadTasks().length;

  // desktop dispatches a coder prompt to the browser (bridge fetch)
  const t = createTask({ app: 'relay-app', source: 'user', body: 'Echo probe: implement feature Z in src/z.js.', title: 'Echo probe' });
  const np = await getNextPrompt(); // coder fetch → CODER_EXECUTING + lastPrompt stored
  assert.equal(np.task_id, t.id, 'the coder prompt must be dispatched first');
  const detail = getTaskDetail(t.id);
  assert.equal(detail.lastRoute?.to, 'BROWSER', 'coder prompt was routed to the BROWSER node');

  // the browser AI "echoes" its own received prompt back (the failure mode that
  // caused task-001…task-006 in production)
  const echoReply = detail.lastPrompt; // exact echo of the prompt payload
  const r = await ingestBrowserResponse(echoReply, { via: 'extension' });

  assert.equal(r.type, 'loop-detected', 'the echoed reply must be flagged as LOOP_DETECTED');
  assert.ok(r.similarity >= 0.8, `similarity must be ≥ 0.8 (got ${r.similarity})`);
  assert.equal(getTaskDetail(t.id).status, 'PAUSED_LOOP_GUARD', 'the relay must halt on LOOP_DETECTED');

  const d = getTaskDetail(t.id);
  assert.ok(d.alerts.some((a) => a.type === 'loop-detected'), 'a LOOP_DETECTED alert must be raised');

  // the loop must NOT have spawned tasks (this is the exact production bug)
  assert.equal(loadTasks().length, tasksBefore + 1, 'echoed replies must never create new tasks');

  deleteTask(t.id);
});

test('Test 1b — anti-echo primitives (similarity + sanitizer + DONE detection)', () => {
  const base = 'the quick brown fox jumps over the lazy dog near the river bank this morning';
  assert.equal(similarity(base, base), 1);
  assert.ok(similarity(base, base + ' again') > 0.8, 'near-identical text must exceed the 0.8 threshold');
  assert.ok(similarity(base, 'completely different text about quantum chemistry') < 0.3);

  // sanitizer strips UI chrome + stale route headers, keeps content (incl. Bengali)
  const dirty = '[ROUTE: DESKTOP -> BROWSER]\nFix src/auth.js — বাংলা নির্দেশ ✓\nCopy code\nRegenerate\n';
  const clean = sanitizeReply(dirty);
  assert.ok(clean.includes('Fix src/auth.js'), 'content must survive');
  assert.ok(clean.includes('বাংলা নির্দেশ'), 'Bengali must survive UTF-8 round-trip');
  assert.ok(!/\[ROUTE:/i.test(clean), 'stale route headers must be stripped');
  assert.ok(!/Copy code|Regenerate/i.test(clean), 'UI chrome must be stripped');

  assert.equal(isDoneSignal('blah\n\nDONE'), true);
  assert.equal(isDoneSignal('blah\nSTATUS: DONE'), true);
  assert.equal(isDoneSignal('blah\nDONE.'), true);
  assert.equal(isDoneSignal('blah\nstill working…'), false);
  assert.ok(checkAntiEcho({ newResponse: 'alpha beta gamma delta', previousPrompt: 'alpha beta gamma delta' }).blocked, 'identical reply must block');
});

// ============================================================
// Test 2 — Bidirectional routing + hard DONE stop:
//   BROWSER (planner spec) → DESKTOP (coder executes) →
//   BROWSER (planner reviews + DONE) → workflow COMPLETED.
// ============================================================
test('Test 2 — Bidirectional 3-turn exchange with DONE termination', async () => {
  // TURN 1 — BROWSER → DESKTOP: the planner's reply becomes the first task
  // ("Start from Browser" kickoff via the manual paste path)
  const r1 = await deliverArchitectReply(
    'TARGET-APP: relay-app\n\n## Task: build the greeting endpoint\nGoal: add GET /hello returning {"msg": "hello"}.\nVerification: curl the endpoint and assert the payload.'
  );
  assert.equal(r1.type, 'task', 'planner spec must create a task (Start from Browser)');
  const t = r1.task;
  let d = getTaskDetail(t.id);
  assert.equal(d.status, 'QUEUED');

  // the coder prompt is fetched through the bridge → delivered to the bound node
  // (browser tab if bound, desktop inbox copy for the local worker)
  const np = await getNextPrompt();
  assert.equal(np.target_role, 'coder', 'after a browser kickoff the work goes to the coder');
  d = getTaskDetail(t.id);
  const coderRoute = d.turns.at(-1)?.route;
  assert.deepEqual(coderRoute, { from: 'DESKTOP', to: 'BROWSER' }, 'next-prompt deliveries route DESKTOP → BROWSER');
  assert.match(np.payload, /^\[ROUTE: DESKTOP -> BROWSER\]/, 'bridge payloads carry the route header');
  assert.match(np.payload, /TASK: /, 'bridge coder payload uses the lightweight TASK format');

  // TURN 2 — DESKTOP → BROWSER: the desktop worker finishes; the report is written
  // LOCALLY by TaskPilot (never by the browser AI) and packaged for the architect
  const reportFile = writeOutboxReport(t, '# Report\n\n**STATUS: done**\n\nGET /hello implemented; curl verified {"msg":"hello"}.\n');
  const { runCycle } = await import('../lib/cycle.js');
  const r2 = await runCycle(); // discovery → package → dispatch (full-auto)
  assert.equal(getTaskDetail(t.id).status, 'ARCHITECT_PENDING', 'the packaged report must route to the BROWSER architect');
  assert.ok(fs.existsSync(reportFile), 'the LOCAL report file must exist on disk (desktop-side file handling)');
  d = getTaskDetail(t.id);
  const sentTurn = d.turns.at(-1);
  assert.deepEqual(sentTurn.route, { from: 'DESKTOP', to: 'BROWSER' }, 'the package turn must route DESKTOP → BROWSER');

  // the next-prompt payload for the browser architect carries the route header
  const np2 = await getNextPrompt();
  assert.equal(np2.target_role, 'architect');
  assert.match(np2.payload, /^\[ROUTE: DESKTOP -> BROWSER\]/, 'browser-bound payloads carry the route header');
  assert.match(np2.payload, /GET \/hello implemented/, 'the package includes the coder result');

  // TURN 3 — BROWSER → DESKTOP: the planner reviews and signals DONE → hard stop
  const r3 = await ingestBrowserResponse('VERDICT: APPROVED\n\nEverything verified. The entire goal is finished.\n\nDONE', { via: 'extension' });
  assert.equal(r3.type, 'done', 'planner DONE must terminate the workflow');
  assert.equal(r3.state, 'COMPLETED', 'workflow marked COMPLETED');
  d = getTaskDetail(t.id);
  assert.equal(d.status, 'COMPLETED', 'hard DONE termination');
  const lastTurn = d.turns.at(-1);
  assert.deepEqual(lastTurn.route, { from: 'BROWSER', to: 'DESKTOP' }, 'the browser reply routes BROWSER → DESKTOP');
  assert.ok(d.alerts.some((a) => a.type === 'done'), 'the operator is notified of the DONE termination');
  assert.equal(loadTasks().filter((x) => x.source === 'architect' && x.title.includes('Everything verified')).length, 0,
    'a DONE reply must never spawn a follow-up task');

  deleteTask(t.id);
});

// ============================================================
// Test 3 — Local report write (UTF-8 Bengali) + no prompt pollution:
//   the report lives on local disk, the NEXT task's prompt stays clean.
// ============================================================
test('Test 3 — local UTF-8 report write + next prompt is not polluted', async () => {
  // clean slate — earlier tests leave tasks in intermediate states
  for (const x of loadTasks()) { try { deleteTask(x.id); } catch { /* ignore */ } }

  // task A: desktop worker completes with a Bengali report
  const a = createTask({ app: 'relay-app', source: 'user', body: 'Probe A: বাংলা রিপোর্ট লেখার টেস্ট।' });
  updateTaskDetail(a.id, (d) => { d.status = 'CODER_EXECUTING'; return d; });
  const reportText = '# Report\n\n**STATUS: done**\n\nবাংলা রিপোর্ট — সফলভাবে সম্পন্ন ✓ em-dash — emoji ✓\n';
  const reportFile = writeOutboxReport(a, reportText);
  const { runCycle } = await import('../lib/cycle.js');
  await runCycle(); // discovery → package → dispatch to the architect

  // the local file is on disk with UTF-8 intact
  assert.ok(fs.existsSync(reportFile), 'local report file written by the DESKTOP worker');
  const onDisk = fs.readFileSync(reportFile, 'utf8');
  assert.match(onDisk, /বাংলা রিপোর্ট — সফলভাবে সম্পন্ন ✓/, 'Bengali + em-dash survive the disk round-trip');

  // the packaged payload for the architect includes it (by design — the reviewer needs it)
  const d = getTaskDetail(a.id);
  assert.match(d.packagedFeedback.payloadMarkdown, /বাংলা রিপোর্ট/);

  // close task A via planner DONE (hard stop), then verify task B's prompt is CLEAN
  const r = await ingestBrowserResponse('VERDICT: APPROVED\n\nThe entire goal is finished.\n\nDONE', { via: 'extension' });
  assert.equal(r.type, 'done', 'task A terminates via DONE');
  assert.equal(getTaskDetail(a.id).status, 'COMPLETED');

  const b = createTask({ app: 'relay-app', source: 'user', body: 'Probe B: an unrelated clean task.' });
  const np = await getNextPrompt();
  assert.equal(np.task_id, b.id, 'task B is the next coder payload');
  assert.ok(!np.payload.includes('বাংলা রিপোর্ট'), 'the next task prompt must not be polluted by the previous report');
  assert.ok(!np.payload.includes('Probe A'), 'no cross-task leakage');

  deleteTask(a.id);
  deleteTask(b.id);
});

test('cleanup: remove test app + temp dir', async () => {
  const { removeApp } = await import('../lib/config.js');
  for (const x of loadTasks()) { try { deleteTask(x.id); } catch { /* ignore */ } }
  try { removeApp('relay-app'); } catch { /* ignore */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});
