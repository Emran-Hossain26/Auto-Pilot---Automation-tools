// TaskPilot — Relay Engine (Stage 5): bidirectional BROWSER ↔ DESKTOP routing with
// anti-echo protection, hard DONE termination and a max-turn circuit breaker.
//
//  GET  /api/relay/next-prompt      → getNextPrompt()        (bridge pulls work)
//  POST /api/relay/browser-response → ingestBrowserResponse() (bridge submits AI output)
//  POST /api/tasks/:id/action       → applyTaskAction()       (operator control)
//
// Routing invariants (Stage 5 §1):
//   • every turn records its route { from, to } — nodes are BROWSER or DESKTOP
//   • a reply is routed by the lane of the LAST dispatched prompt (coder vs architect)
//   • a reply is NEVER sent back to the node that produced it
//   • sessions can start from either side (paste box = Start from Browser, task add = Start from Desktop)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, loadApps, usesBrowserCoder } from './config.js';
import { log } from './log.js';
import {
  loadTasks, loadState, saveState, createTask, getTaskDetail, updateTaskDetail,
  updateTask, deleteTask, recordTurn, addAlert, appPilotDir,
} from './store.js';
import { STATES, assertTransition, canTransition, isTerminal } from './state-machine.js';
import { recordFailure, recordSuccess, resetGuard, errorSignature } from './loop-guard.js';
import { parseReply } from './chat.js';
import { packageCoderFeedback, compressProjectState } from './context-packager.js';
import { dispatchHandshake } from './workspace.js';
import { ghostHud } from './ghost.js';
import { checkAntiEcho, isDoneSignal, sanitizeReply, stripRouteHeaders } from './anti-echo.js';

function nowIso() {
  return new Date().toISOString();
}

function hash16(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

// ---------- prompt builders ----------

export function buildKickoffPrompt(task, detail) {
  return [
    '[ROUTE: DESKTOP -> BROWSER]',
    `# TASK REVIEW REQUEST — ${task.id} (${task.app})`,
    '',
    `**Title:** ${task.title}`,
    '',
    '## Specification',
    '',
    stripRouteHeaders(detail.body || '(body not stored — see inbox file)'),
    '',
    '---',
    '',
    'Produce a complete, self-contained coder specification for this task (Goal / Context / What to build / Verification / Constraints), or reply with `OPERATOR-QUESTION: …` if a human decision is needed first. When the ENTIRE goal is finished, end your reply with a single line: DONE.',
  ].join('\n');
}

/**
 * Coder payload. Desktop target → full inbox/outbox instructions (local agent writes
 * the report itself). Browser target → lightweight 3-line relay message (Stage 5 §4):
 * the browser AI NEVER writes local files — the desktop worker handles all disk I/O.
 */
function buildCoderPayload(task, detail, { target = 'desktop' } = {}) {
  const spec = stripRouteHeaders(detail.body || '(body not stored — see the inbox file)');
  const followUps = detail.followUps?.length
    ? '\n\nARCHITECT FEEDBACK (apply on top of the specification):\n' + detail.followUps.map((f) => '- ' + stripRouteHeaders(f.body || '')).join('\n')
    : '';

  if (target === 'browser') {
    return [
      '[ROUTE: DESKTOP -> BROWSER]',
      `TASK: ${spec}${followUps}`,
      'RULE: Return a concise, actionable result (plan and/or code). Do NOT attempt to write local files or reports — the local TaskPilot worker applies changes, runs checks and writes the report. Output DONE as the last line only when the ENTIRE goal is finished.',
    ].join('\n');
  }

  const parts = [];
  parts.push(`# CODER TASK — ${task.id} (${task.app})`);
  parts.push('');
  parts.push('## Specification');
  parts.push('');
  parts.push(spec);
  if (detail.followUps?.length) {
    parts.push('');
    parts.push('## Architect follow-ups (apply these on top of the specification)');
    detail.followUps.forEach((f, i) => {
      parts.push('');
      parts.push(`### Follow-up #${i + 1} (${f.at})`);
      parts.push(f.body || '(empty)');
    });
  }
  parts.push('');
  parts.push('---');
  parts.push('');
  parts.push('**Reporting:** when done, write the Honest Completion Report to `taskpilot/outbox/report-' + task.id + '.md` (format & rules: `taskpilot/GLM-PROTOCOL.md`). If the architect left feedback in `.taskpilot/FEEDBACK.md`, factor it in.');
  return parts.join('\n');
}

// ---------- reply routing ----------

/**
 * Heuristic: does this reply body look like a coder task spec (vs plain conversation)?
 * A task has an explicit TARGET-APP marker, code blocks, a Task heading, or substantial text.
 */
function looksLikeTaskSpec(parsed) {
  if (parsed.targetApp) return true;
  if (parsed.codeBlocks?.length) return true;
  if (!parsed.body) return false;
  if (/^#{1,3}\s*(task|টাস্ক)\b/im.test(parsed.body)) return true;
  return parsed.body.trim().length >= 60;
}

/** Route a plain (non-verdict) architect reply body into a new task — v1-compatible behavior. */
export function createTaskFromReply(replyText) {
  const cfg = loadConfig();
  const state = loadState();
  const parsed = parseReply(replyText);

  if (parsed.question) {
    state.pendingQuestion = { question: parsed.question, ts: nowIso() };
    saveState(state);
    log(`Architect asked a question — waiting for operator: "${parsed.question}"`);
    return { type: 'question', question: parsed.question };
  }

  if (parsed.body && looksLikeTaskSpec(parsed)) {
    let app = parsed.targetApp;
    if (app) {
      const known = loadApps().some((a) => a.name.toLowerCase() === app.toLowerCase());
      if (!known) {
        log(`Warning: architect referenced unknown app "${app}" — falling back to the default app`);
        app = null;
      }
    }
    if (!app) app = cfg.defaultApp;
    if (!app) app = loadApps()[0]?.name;
    if (!app) {
      log('Architect reply contained a task, but no app is registered — task not created. Run `app add` first.');
      return { type: 'no-app', body: parsed.body };
    }
    const task = createTask({ app, source: 'architect', body: parsed.body });
    log(`New task created: ${task.id} → app "${task.app}" (${task.file})`);
    return { type: 'task', task };
  }

  log('Architect reply contained no task/question markers (plain conversation)');
  return { type: 'chat' };
}

function routeTaskBody(parsed, cfg, state) {
  let app = parsed.targetApp;
  if (app) {
    const known = loadApps().some((a) => a.name.toLowerCase() === app.toLowerCase());
    if (!known) {
      log(`Warning: architect referenced unknown app "${app}" — falling back to the default app`);
      app = null;
    }
  }
  if (!app) app = cfg.defaultApp;
  if (!app) app = loadApps()[0]?.name;
  if (!app) {
    log('Reply contained a task body, but no app is registered — task not created.');
    return null;
  }
  return createTask({ app, source: 'architect', body: parsed.body });
}

/** Rewrite the inbox task file with spec + follow-ups and refresh the .taskpilot handshake
 *  (HANDOFF.md gets the new turn; STATUS.json state → READY_FOR_CODER, turn increments).
 *  Also used by runCycle to hand fresh QUEUED desktop work to the local coding agent. */
export function writeInboxFile(detail) {
  const appDir = path.dirname(path.dirname(detail.file));
  const content = [
    `# ${detail.id} — ${detail.title}`,
    '',
    `- **App:** ${detail.app}`,
    `- **Source:** ${detail.source}`,
    `- **Updated:** ${nowIso()}`,
    '',
    '---',
    '',
    detail.body || '(body not stored)',
    ...(detail.followUps || []).map((f, i) => `\n---\n\n## Architect follow-up #${i + 1} (${f.at})\n\n${f.body || '(empty)'}`),
    '',
    '---',
    '',
    `> Rules & report format: see \`GLM-PROTOCOL.md\` in this folder.`,
    `> When done, write the report to \`outbox/report-${detail.id}.md\`.`,
    '',
  ].join('\n');
  fs.writeFileSync(detail.file, content, 'utf8');
  try {
    dispatchHandshake({
      app: detail.app,
      id: detail.id,
      title: detail.title,
      body: detail.body || '',
      followUps: detail.followUps || [],
      state: STATES.READY_FOR_CODER,
    });
  } catch { /* handshake is best-effort */ }
}

// ---------- bridge API ----------

/**
 * GET /api/relay/next-prompt
 * Returns the next pending prompt payload + the target browser role, or a gate reason.
 * Every dispatched prompt records its route { from: 'DESKTOP', to: ... } and sets
 * state.lastDispatched so the reply is routed back to the OPPOSITE node.
 */
export async function getNextPrompt() {
  const cfg = loadConfig();
  const state = loadState();

  if (state.paused) {
    return { ok: true, payload: null, target_role: null, reason: 'paused' };
  }
  if (state.pendingQuestion) {
    return { ok: true, payload: null, target_role: null, reason: 'operator-question', question: state.pendingQuestion.question };
  }

  const tasks = loadTasks();
  const awaiting = tasks.find((t) => t.status === STATES.AWAITING_APPROVAL);
  if (awaiting) {
    return { ok: true, payload: null, target_role: 'operator', task_id: awaiting.id, reason: 'approval-required', flags: { approval_required: true } };
  }

  // context window guard → rotate session + prepend compressed summary
  const maxTurns = Number(cfg.maxTurnsPerChat) || 8;
  const session = state.relaySession || { id: 1, turns: 0 };
  let summary = null;
  if (session.turns >= maxTurns) {
    summary = compressProjectState();
    state.relaySession = { id: session.id + 1, turns: 0 };
    saveState(state);
    log(`Context window guard: ${session.turns} turns reached — rotated to chat session #${state.relaySession.id} with compressed summary`);
  }
  const maxRunTurns = Number(cfg.maxTurnsPerRun) || 8;

  // 1) architect work first (held tasks are skipped)
  const archTask = tasks.find((t) => !t.held && t.status === STATES.ARCHITECT_PENDING) || tasks.find((t) => !t.held && t.status === STATES.ARCHITECT_REVIEWING);
  if (archTask) {
    const detail = getTaskDetail(archTask.id);
    // MAX_TURNS circuit breaker (Stage 5 §3)
    if ((detail.turns?.length || 0) >= maxRunTurns) {
      updateTaskDetail(archTask.id, (d) => {
        if (d.status !== STATES.PAUSED_LOOP_GUARD) {
          assertTransition(d, STATES.PAUSED_LOOP_GUARD, { source: 'circuit-breaker', note: `MAX_TURNS (${maxRunTurns}) reached` });
        }
        return d;
      });
      addAlert(archTask.id, { type: 'max-turns', level: 'error', message: `MAX_TURNS (${maxRunTurns}) reached — circuit breaker paused this task. Review turns, then Retry.` });
      log(`CIRCUIT BREAKER: ${archTask.id} paused at MAX_TURNS (${maxRunTurns})`);
      return { ok: true, payload: null, target_role: null, reason: 'max-turns', task_id: archTask.id };
    }
    const payload = detail.packagedFeedback?.payloadMarkdown || buildKickoffPrompt(archTask, detail);
    if (archTask.status === STATES.ARCHITECT_PENDING) {
      updateTaskDetail(archTask.id, (d) => {
        d.lastPrompt = payload;
        d.lastRoute = { to: 'BROWSER', kind: 'architect', at: nowIso() };
        assertTransition(d, STATES.ARCHITECT_REVIEWING, { source: 'bridge', note: 'prompt fetched by browser bridge' });
        return d;
      });
      recordTurn(archTask.id, { agent_role: 'architect', prompt_sent: payload, git_diff_summary: detail.packagedFeedback?.gitSummary || null, route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { via: 'bridge-fetch' } });
      state.relaySession = { ...(state.relaySession || { id: 1 }), turns: (state.relaySession?.turns || 0) + 1 };
      state.lastDispatched = { taskId: archTask.id, kind: 'architect', to: 'BROWSER', at: nowIso() };
      saveState(state);
      // Stage 6: parallel browser agent — show it in the ghost HUD pill (no OS mouse takeover)
      ghostHud('Thinking in background...', { badge: 'purple', role: `${loadConfig().model || 'Architect'} ${archTask.id}` });
    }
    return {
      ok: true,
      payload,
      target_role: 'architect',
      task_id: archTask.id,
      session_id: state.relaySession.id,
      flags: { new_chat_required: Boolean(summary) },
      ...(summary ? { summary } : {}),
    };
  }

  // 2) coder work (held tasks are skipped) — ONLY apps that explicitly opt in to a
  //    browser-based coder are served through the bridge ("browserCoder": true in apps.json).
  //    Desktop apps receive the task via .taskpilot/HANDOFF.md and the file watcher
  //    (lib/watcher.js) owns completion detection, so a browser fetch must NEVER pull
  //    their coder work — a bridge fetch used to mark desktop tasks CODER_EXECUTING with a
  //    BROWSER route and stall them (task-001).
  const coderTask = tasks.find((t) => !t.held
    && (t.status === STATES.QUEUED || t.status === STATES.READY_FOR_CODER)
    && usesBrowserCoder(t.app));
  if (coderTask) {
    const detail = getTaskDetail(coderTask.id);
    if ((detail.turns?.length || 0) >= maxRunTurns) {
      updateTaskDetail(coderTask.id, (d) => {
        if (d.status !== STATES.PAUSED_LOOP_GUARD) {
          assertTransition(d, STATES.PAUSED_LOOP_GUARD, { source: 'circuit-breaker', note: `MAX_TURNS (${maxRunTurns}) reached` });
        }
        return d;
      });
      addAlert(coderTask.id, { type: 'max-turns', level: 'error', message: `MAX_TURNS (${maxRunTurns}) reached — circuit breaker paused this task. Review turns, then Retry.` });
      log(`CIRCUIT BREAKER: ${coderTask.id} paused at MAX_TURNS (${maxRunTurns})`);
      return { ok: true, payload: null, target_role: null, reason: 'max-turns', task_id: coderTask.id };
    }
    const payload = buildCoderPayload(coderTask, detail, { target: 'browser' });
    updateTaskDetail(coderTask.id, (d) => {
      d.lastPrompt = payload;
      d.lastRoute = { to: 'BROWSER', kind: 'coder', at: nowIso() };
      if (d.status === STATES.QUEUED) {
        assertTransition(d, STATES.READY_FOR_CODER, { source: 'bridge', note: 'dispatched to coder' });
      }
      assertTransition(d, STATES.CODER_EXECUTING, { source: 'bridge', note: 'coder fetched task' });
      return d;
    });
    recordTurn(coderTask.id, { agent_role: 'coder', prompt_sent: payload, route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { via: 'bridge-fetch' } });
    state.lastDispatched = { taskId: coderTask.id, kind: 'coder', to: 'BROWSER', at: nowIso() };
    saveState(state);
    return {
      ok: true,
      payload,
      target_role: 'coder',
      task_id: coderTask.id,
      session_id: state.relaySession?.id || 1,
      flags: { new_chat_required: Boolean(summary) },
      ...(summary ? { summary } : {}),
    };
  }

  return { ok: true, payload: null, target_role: null, reason: 'idle', flags: { new_chat_required: Boolean(summary) }, ...(summary ? { summary } : {}) };
}

/**
 * POST /api/relay/browser-response — Stage 5 bidirectional routing.
 * A reply is matched to the lane of the LAST dispatched prompt:
 *   coder lane     → the reply IS the execution result → the DESKTOP worker writes the
 *                    local report file and the pipeline advances to the architect.
 *   architect lane → verdict / follow-up / DONE parsing (existing behavior).
 * A reply is never routed back to the node that produced it. Anti-echo guard +
 * max-turn breaker + hard DONE termination run before any dispatch.
 */
export async function ingestBrowserResponse(text, { durationMs = null, via = 'bridge' } = {}) {
  const cfg = loadConfig();
  const state = loadState();
  const clean = sanitizeReply(text);
  const parsed = parseReply(clean);
  const tasks = loadTasks();

  // ---- lane detection via the last dispatched prompt ----
  const dispatch = state.lastDispatched || null;
  let lane = null;
  let task = null;
  if (dispatch?.taskId) {
    const t = tasks.find((x) => x.id === dispatch.taskId);
    if (t && dispatch.kind === 'coder' && t.status === STATES.CODER_EXECUTING) { task = t; lane = 'coder'; }
    if (t && dispatch.kind === 'architect' && (t.status === STATES.ARCHITECT_REVIEWING || t.status === STATES.ARCHITECT_PENDING)) { task = t; lane = 'architect'; }
  }
  if (!task) {
    // legacy/clipboard-sent packages and older tasks
    task = tasks.find((t) => t.status === STATES.ARCHITECT_REVIEWING) || tasks.find((t) => t.status === STATES.ARCHITECT_PENDING) || null;
    if (task) lane = 'architect';
  }
  if (!task) {
    task = tasks.find((t) => t.status === STATES.CODER_EXECUTING && t.lastRoute?.to === 'BROWSER') || null;
    if (task) lane = 'coder';
  }

  state.lastReplyAt = nowIso();

  // ---- record the incoming turn with its route (BROWSER → DESKTOP: it enters the local pipeline) ----
  if (task) {
    recordTurn(task.id, { agent_role: lane === 'coder' ? 'coder' : 'architect', raw_response: clean, duration_ms: durationMs, route: { from: 'BROWSER', to: 'DESKTOP' }, meta: { via } });
  }

  // ---- Stage 5 §1: operator questions always go to the human ----
  if (parsed.question) {
    state.pendingQuestion = { question: parsed.question, ts: nowIso() };
    saveState(state);
    log(`Architect asked a question — waiting for operator: "${parsed.question}"`);
    if (task) addAlert(task.id, { type: 'operator-question', level: 'warn', message: parsed.question });
    return { type: 'question', question: parsed.question, task_id: task?.id || null };
  }

  // ---- Stage 5 §2: strict anti-echo guard (vs previous prompt AND previous response) ----
  if (task) {
    const detail = getTaskDetail(task.id);
    const prevResponse = [...(detail.turns || [])].reverse().find((t) => t.raw_response && t.raw_response !== clean)?.raw_response || '';
    const echo = checkAntiEcho({ newResponse: clean, previousPrompt: detail.lastPrompt || '', previousResponse: prevResponse, threshold: 0.8 });
    if (echo.blocked) {
      updateTaskDetail(task.id, (d) => {
        recordFailure(d, errorSignature(clean), { maxRetries: cfg.maxRetries });
        if (d.status !== STATES.PAUSED_LOOP_GUARD) {
          assertTransition(d, STATES.PAUSED_LOOP_GUARD, { source: via, note: `anti-echo LOOP_DETECTED (${echo.reason})` });
        }
        return d;
      });
      addAlert(task.id, { type: 'loop-detected', level: 'error', message: `LOOP_DETECTED — ${echo.reason}. Relay halted; review turns, edit the prompt, then Retry.` });
      log(`ANTI-ECHO: ${task.id} halted — ${echo.reason}`);
      return { type: 'loop-detected', task_id: task.id, similarity: echo.similarity, message: echo.reason };
    }
  }

  // ---- Stage 5 §3: hard DONE termination ----
  if (isDoneSignal(clean)) {
    if (task && lane === 'architect') {
      // the planner declares the ENTIRE goal finished → hard stop, no next task
      updateTaskDetail(task.id, (d) => {
        recordSuccess(d);
        d.reviewedAt = nowIso();
        if (d.status !== STATES.COMPLETED) {
          assertTransition(d, STATES.COMPLETED, { source: via, note: 'planner output DONE — workflow complete' });
        }
        return d;
      });
      if (state.dispatchGate?.taskId === task.id) state.dispatchGate = null;
      state.readyReport = null;
      saveState(state);
      addAlert(task.id, { type: 'done', level: 'success', message: 'Workflow COMPLETED — the planner output DONE (hard stop)' });
      log(`DONE: ${task.id} → COMPLETED (planner termination signal)`);
      return { type: 'done', task_id: task.id, state: STATES.COMPLETED };
    }
    if (task && lane === 'coder') {
      // coder signals its own part is finished → treat as a successful report, keep routing
      log(`DONE signal from coder on ${task.id} — processing as a completed report`);
    }
    if (!task) {
      log('DONE received with no active relay lane — nothing to terminate');
      return { type: 'noop', done: true };
    }
  }

  // ---- coder lane: the reply IS the execution result → LOCAL report write (Stage 5 §4) ----
  if (task && lane === 'coder') {
    const now = nowIso();
    const failedLike = /\bSTATUS\s*:\s*(failed|error)\b/i.test(clean);
    const reportBody = /\*\*STATUS:/i.test(clean) ? clean : `**STATUS: ${failedLike ? 'failed' : 'done'}**\n\n${clean}`;
    const outbox = path.join(path.dirname(path.dirname(task.file)), 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    const reportFile = path.join(outbox, `report-${task.id}.md`);
    fs.writeFileSync(reportFile, `# Report — ${task.id} (via browser bridge)\n\n${reportBody.trim()}\n`, 'utf8');
    const updated = updateTask(task.id, { reportFile, reportAt: now });
    sweepCoderCycle(task.id, { source: 'bridge' });
    const packaged = await packageCoderFeedback(updated, { reportText: reportBody });
    updateTaskDetail(task.id, (d) => {
      d.packagedFeedback = { payloadMarkdown: packaged.payloadMarkdown, gitSummary: packaged.gitSummary, contentHash: hash16(clean), at: now };
      return d;
    });
    recordTurn(task.id, { agent_role: 'relay', route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { via: 'bridge-report' } });

    // advance to the architect per the cycle mode (manual → clipboard, semi-auto → gate, full-auto → send)
    const { runCycle } = await import('./cycle.js');
    let cycle = null;
    try { cycle = await runCycle(); } catch (e) { log(`Post-report cycle error: ${e.message}`); }
    log(`Coder reply (BROWSER → DESKTOP) on ${task.id} — report written locally, packaged, routed to the architect`);
    return { type: 'coder-report', task_id: task.id, state: getTaskDetail(task.id).status, cycle: cycle?.action || cycle?.kind || null };
  }

  // ---- architect lane: verdicts / follow-ups (existing Stage 1 behavior) ----
  if (task && lane === 'architect' && parsed.verdict) {
    if (parsed.verdict === 'APPROVED') {
      const detail = updateTaskDetail(task.id, (d) => {
        recordSuccess(d);
        d.reviewedAt = nowIso();
        assertTransition(d, cfg.requireApproval ? STATES.AWAITING_APPROVAL : STATES.COMPLETED, { source: via, note: 'architect verdict: APPROVED' });
        return d;
      });
      state.readyReport = null;
      saveState(state);
      log(`Verdict APPROVED for ${task.id} → ${detail.status}`);
      addAlert(task.id, { type: 'verdict', level: 'success', message: 'Architect approved the work' });
      let next = null;
      const looksLikeNewTask = Boolean(parsed.targetApp) || (parsed.body && parsed.body.length >= 120);
      if (looksLikeNewTask) next = routeTaskBody(parsed, cfg, state);
      return { type: 'verdict-approved', task_id: task.id, state: detail.status, next_task: next || null };
    }

    // CHANGES_REQUESTED → follow-up for the coder (+ loop guard)
    const sig = errorSignature(parsed.body || clean);
    let paused = false;
    const detail = updateTaskDetail(task.id, (d) => {
      d.followUps.push({ at: nowIso(), body: parsed.body || '', verdict: 'CHANGES_REQUESTED' });
      const guard = recordFailure(d, sig, { maxRetries: cfg.maxRetries });
      if (guard.shouldPause) {
        assertTransition(d, STATES.PAUSED_LOOP_GUARD, { source: via, note: `loop guard: ${guard.retries} attempts (${guard.consecutive} identical)` });
        paused = true;
      } else {
        assertTransition(d, STATES.READY_FOR_CODER, { source: via, note: 'architect requested changes' });
      }
      return d;
    });
    try { writeInboxFile(detail); } catch (e) { log(`Warning: could not rewrite inbox file: ${e.message}`); }
    state.readyReport = null;
    saveState(state);
    if (paused) {
      addAlert(task.id, { type: 'loop-guard', level: 'error', message: `Task paused by loop guard after ${detail.retries} attempts (${detail.consecutiveIdenticalErrors} identical failures). Use the retry action after human review.` });
      log(`LOOP GUARD: ${task.id} paused after ${detail.retries} attempts with identical failures`);
    } else {
      log(`Changes requested for ${task.id} → back to coder (attempt ${detail.retries})`);
    }
    return { type: 'verdict-changes-requested', task_id: task.id, paused };
  }

  // no verdict, but the reply targets an app → follow-up
  if (task && lane === 'architect' && parsed.targetApp && parsed.body) {
    const sig = errorSignature(parsed.body);
    let paused = false;
    const detail = updateTaskDetail(task.id, (d) => {
      d.followUps.push({ at: nowIso(), body: parsed.body, verdict: 'FOLLOW_UP' });
      const guard = recordFailure(d, sig, { maxRetries: cfg.maxRetries });
      if (guard.shouldPause) {
        assertTransition(d, STATES.PAUSED_LOOP_GUARD, { source: via, note: `loop guard: ${guard.retries} attempts` });
        paused = true;
      } else {
        assertTransition(d, STATES.READY_FOR_CODER, { source: via, note: 'architect follow-up (no explicit verdict)' });
      }
      return d;
    });
    try { writeInboxFile(detail); } catch (e) { log(`Warning: could not rewrite inbox file: ${e.message}`); }
    state.readyReport = null;
    saveState(state);
    return { type: 'verdict-changes-requested', task_id: task.id, paused };
  }

  // ---- fallback: ONLY operator-initiated pastes may create tasks (Stage 5 §2 echo fix) ----
  // Bridge/extension/provider replies with no matching lane are NEVER turned into tasks —
  // that fallback was the infinite echo loop (browser AI replying to its own output).
  if (via === 'manual') {
    return createTaskFromReply(clean);
  }
  log(`Unrouted ${via} reply (no pending ${'prompt lane'}) — NOT converted into a task (anti-echo). Route it manually via the paste box if needed.`);
  return { type: 'unrouted', message: 'Reply did not match any pending prompt lane — not converted into a task (anti-echo guard).' };
}

// ---------- coder-side helpers (shared with cycle.js) ----------

/** QUEUED/READY_FOR_CODER/CODER_EXECUTING → FEEDBACK_PACKAGING sweep after a report lands. */
export function sweepCoderCycle(taskId, { source = 'cycle' } = {}) {
  return updateTaskDetail(taskId, (d) => {
    for (const st of [STATES.READY_FOR_CODER, STATES.CODER_EXECUTING, STATES.FEEDBACK_PACKAGING]) {
      if (canTransition(d.status, st)) {
        assertTransition(d, st, { source, note: 'coder report discovered' });
      }
    }
    return d;
  });
}

/** FEEDBACK_PACKAGING → ARCHITECT_PENDING after the packaged payload is dispatched. */
export function markSentToArchitect(taskId, payload, { source = 'cycle' } = {}) {
  updateTaskDetail(taskId, (d) => {
    d.lastPrompt = payload;
    d.lastRoute = { to: 'BROWSER', kind: 'architect', at: nowIso() };
    d.sentAt = nowIso();
    assertTransition(d, STATES.ARCHITECT_PENDING, { source, note: 'feedback package dispatched to architect' });
    return d;
  });
  updateTask(taskId, { sentAt: nowIso() });
  recordTurn(taskId, { agent_role: 'relay', prompt_sent: payload, route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { via: source } });
  const state = loadState();
  state.lastDispatched = { taskId, kind: 'architect', to: 'BROWSER', at: nowIso() };
  saveState(state);
}

// ---------- operator actions ----------

export function applyTaskAction(id, action, { prompt } = {}) {
  const cfg = loadConfig();
  const detail = getTaskDetail(id);

  switch (action) {
    case 'approve': {
      if (![STATES.AWAITING_APPROVAL, STATES.ARCHITECT_PENDING, STATES.ARCHITECT_REVIEWING, STATES.FEEDBACK_PACKAGING].includes(detail.status)) {
        throw new Error(`Approve is not valid from state ${detail.status}`);
      }
      updateTaskDetail(id, (d) => {
        recordSuccess(d);
        d.reviewedAt = nowIso();
        assertTransition(d, STATES.COMPLETED, { source: 'operator', note: 'manual approval' });
        return d;
      });
      const state = loadState();
      if (state.readyReport?.taskId === id) {
        state.readyReport = null;
        saveState(state);
      }
      addAlert(id, { type: 'approved', level: 'success', message: 'Task manually approved by operator' });
      log(`Task ${id} manually approved → COMPLETED`);
      return { action, status: STATES.COMPLETED };
    }

    case 'retry': {
      if (![STATES.FAILED, STATES.PAUSED_LOOP_GUARD, STATES.PAUSED_HUMAN_INTERRUPT].includes(detail.status)) {
        throw new Error(`Retry is not valid from state ${detail.status} (use reset/cancel for other cases)`);
      }
      updateTaskDetail(id, (d) => {
        resetGuard(d);
        const target = d.reportFile ? STATES.READY_FOR_CODER : STATES.ARCHITECT_PENDING;
        assertTransition(d, target, { source: 'operator', note: 'retry after failure/loop-guard' });
        return d;
      });
      try { writeInboxFile(getTaskDetail(id)); } catch (e) { log(`Warning: could not rewrite inbox file: ${e.message}`); }
      addAlert(id, { type: 'retry', level: 'info', message: 'Retry issued by operator — guard counters reset' });
      log(`Task ${id} retried by operator`);
      return { action, status: getTaskDetail(id).status };
    }

    case 'cancel': {
      updateTaskDetail(id, (d) => {
        assertTransition(d, STATES.CANCELLED, { source: 'operator', note: 'cancelled by operator' });
        return d;
      });
      addAlert(id, { type: 'cancel', level: 'warn', message: 'Task cancelled by operator' });
      log(`Task ${id} cancelled`);
      return { action, status: STATES.CANCELLED };
    }

    case 'hold': {
      if ([STATES.COMPLETED, STATES.CANCELLED].includes(detail.status)) {
        throw new Error(`Cannot hold a ${detail.status} task`);
      }
      updateTaskDetail(id, (d) => { d.held = true; return d; });
      addAlert(id, { type: 'hold', level: 'warn', message: 'Task put on hold — the relay will skip it until released' });
      log(`Task ${id} put on hold`);
      return { action, held: true };
    }

    case 'release': {
      updateTaskDetail(id, (d) => { d.held = false; return d; });
      addAlert(id, { type: 'release', level: 'info', message: 'Task released back into the relay' });
      log(`Task ${id} released`);
      return { action, held: false };
    }

    case 'delete': {
      const removed = deleteTask(id);
      log(`Task ${id} deleted`);
      return { action, deleted: removed.id };
    }

    case 'edit_prompt': {
      const newPrompt = String(prompt || '').trim();
      if (!newPrompt) throw new Error('edit_prompt requires a non-empty "prompt"');
      if (isTerminal(detail.status) && detail.status !== STATES.FAILED && detail.status !== STATES.PAUSED_LOOP_GUARD) {
        throw new Error(`Cannot edit a ${detail.status} task`);
      }
      updateTaskDetail(id, (d) => {
        d.body = newPrompt;
        return d;
      });
      try { writeInboxFile(getTaskDetail(id)); } catch (e) { log(`Warning: could not rewrite inbox file: ${e.message}`); }
      recordTurn(id, { agent_role: 'operator', prompt_sent: newPrompt, route: { from: 'OPERATOR', to: 'DESKTOP' }, meta: { via: 'edit_prompt' } });
      log(`Task ${id} prompt edited`);
      return { action, status: getTaskDetail(id).status };
    }

    default:
      throw new Error(`Unknown action: "${action}" (supported: retry, cancel, delete, approve, edit_prompt, hold, release)`);
  }
}
