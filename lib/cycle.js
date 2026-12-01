// TaskPilot — provider-based relay cycle (manual clipboard mode / auto API mode).
// Stage 1: this module now delegates state management to the relay engine
// (state machine + context packager + loop guard) while preserving the v1.x API.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, getApiKey, loadApps, usesBrowserCoder, TOOL_ROOT } from './config.js';
import { log } from './log.js';
import { loadTasks, loadState, saveState, updateTask, getTaskDetail, updateTaskDetail, recordTurn, addAlert, findReportPath } from './store.js';
import { appendMessage, popLastUserMessage, loadConversation } from './chat.js';
import { getProvider, assertProviderReady } from './providers.js';
import { setClipboard } from './clipboard.js';
import { STATES, assertTransition } from './state-machine.js';
import { recordSuccess } from './loop-guard.js';
import { packageCoderFeedback } from './context-packager.js';
import {
  createTaskFromReply, ingestBrowserResponse, sweepCoderCycle, markSentToArchitect, writeInboxFile,
} from './relay-engine.js';
import { errorSignature } from './loop-guard.js';
import crypto from 'node:crypto';

function nowIso() {
  return new Date().toISOString();
}

/**
 * Dispatch a packaged coder report to the architect (the send step of the relay).
 * Manual provider → clipboard; auto provider → API call + reply ingestion.
 * Used by runCycle (manual/full-auto modes) and the semi-auto "Approve & Dispatch" gate.
 */
export async function dispatchPackagedReport(taskId, { source = 'cycle' } = {}) {
  const cfg = loadConfig();
  const state = loadState();
  const now = nowIso();

  const toSend = loadTasks().find((t) => t.id === taskId && t.status === STATES.FEEDBACK_PACKAGING);
  if (!toSend) throw new Error(`Nothing to dispatch — task ${taskId} is not in FEEDBACK_PACKAGING.`);
  if (state.pendingQuestion) throw new Error('An operator question is pending — answer it in the Architect tab first.');

  const detail = getTaskDetail(taskId);
  const payload = detail.packagedFeedback?.payloadMarkdown || `Report ${taskId} (packaging missing — run cycle again)`;

  if (cfg.provider === 'manual') {
    setClipboard(payload);
    markSentToArchitect(taskId, payload, { source });
    state.readyReport = { taskId, app: toSend.app };
    state.lastCycleAt = now;
    if (state.dispatchGate?.taskId === taskId) state.dispatchGate = null;
    saveState(state);
    log(`Report ${taskId} copied to clipboard — paste into AI Studio. Bring the reply back with capture --source architect.`);
    return {
      mode: 'manual',
      message: `Report ${taskId} copied to clipboard → paste it into AI Studio; when the architect replies, capture it with Ctrl+Alt+A or the paste box.`,
    };
  }

  // auto provider: send the package through the configured API
  assertProviderReady(cfg);
  appendMessage(
    'user',
    `[GLM report — ${taskId} | app: ${toSend.app}]\n\n${payload.trim()}\n\n(Review the package. If it is acceptable, reply \`VERDICT: APPROVED\` and issue the next task in the standard format; if changes are needed, reply \`VERDICT: CHANGES_REQUESTED\` with a concrete follow-up spec; if a human decision is needed, reply with an OPERATOR-QUESTION: line.)`
  );
  try {
    const provider = getProvider(cfg);
    const conv = loadConversation();
    const started = Date.now();
    const reply = await provider.send({
      system: buildSystemPrompt(cfg),
      history: conv.history,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: getApiKey(cfg),
    });
    const durationMs = Date.now() - started;
    appendMessage('assistant', reply);
    markSentToArchitect(taskId, payload, { source });
    const result = await ingestBrowserResponse(reply, { via: 'provider', durationMs });
    state.lastCycleAt = now;
    if (state.dispatchGate?.taskId === taskId) state.dispatchGate = null;
    saveState(state);
    return { mode: 'auto', message: `Report ${taskId} dispatched to the architect; reply processed.`, reply, result };
  } catch (err) {
    popLastUserMessage();
    throw err;
  }
}

function contentHash16(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

// আর্কিটেক্টের system prompt = টেমপ্লেট ফাইল + রেজিস্টার্ড অ্যাপ লিস্ট
export function buildSystemPrompt(cfg) {
  const file = path.join(TOOL_ROOT, 'protocols', 'ARCHITECT-SYSTEM-PROMPT.md');
  let base = '';
  try {
    base = fs.readFileSync(file, 'utf8');
  } catch {
    base = 'You are the Chief Architect & Code Reviewer of a 3-role AI team.';
  }
  const apps = loadApps();
  const appList = apps.length
    ? apps.map((a) => `- ${a.name} → ${a.path}`).join('\n')
    : '(No apps registered yet — omit the TARGET-APP line)';
  return `${base}\n\n## Registered apps (use exactly one of these names in the TARGET-APP line, or omit it)\n${appList}\n\nDefault app (used when TARGET-APP is absent): ${cfg.defaultApp || 'none'}`;
}

// v1.x compatibility: plain reply routing now lives in the relay engine
export function handleArchitectReply(replyText) {
  return createTaskFromReply(replyText);
}

// manual paste path → engine (parses markers/verdicts, drives the state machine)
export async function deliverArchitectReply(replyText) {
  return ingestBrowserResponse(replyText, { via: 'manual' });
}

// আর্কিটেক্টকে ইচ্ছাকৃত মেসেজ/প্রজেক্ট-ব্রিফ পাঠানো (কিকঅফ ও যেকোনো সময়ে)
export async function sendMessageToArchitect(text) {
  const cfg = loadConfig();
  const provider = getProvider(cfg);
  const state = loadState();

  if (cfg.provider === 'manual') {
    setClipboard(text);
    appendMessage('user', text);
    state.lastCycleAt = nowIso();
    saveState(state);
    return {
      mode: 'manual',
      message: 'Message copied to clipboard — paste it into AI Studio and send it to the architect. When the architect replies, press Ctrl+Alt+A or paste it in the Architect tab.',
    };
  }

  assertProviderReady(cfg);
  appendMessage('user', text);
  try {
    const conv = loadConversation();
    const reply = await provider.send({
      system: buildSystemPrompt(cfg),
      history: conv.history,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: getApiKey(cfg),
    });
    appendMessage('assistant', reply);
    state.lastReplyAt = nowIso();
    saveState(state);
    const result = await ingestBrowserResponse(reply, { via: 'provider' });
    return { mode: 'auto', reply, result };
  } catch (err) {
    popLastUserMessage();
    throw err;
  }
}

// অপারেটরের উত্তর আর্কিটেক্টকে পাঠানো (pendingQuestion এর জবাব)
export async function sendOperatorAnswer(answerText) {
  const cfg = loadConfig();
  const provider = getProvider(cfg);
  const state = loadState();

  if (cfg.provider === 'manual') {
    // ম্যানুয়াল মোড: উত্তর ক্লিপবোর্ডে কপি — আপনি AI Studio-তে পেস্ট করবেন
    setClipboard(answerText);
    state.pendingQuestion = null;
    saveState(state);
    appendMessage('user', `[Operator answer (sent manually)]\n\n${answerText}`);
    return { mode: 'manual', message: 'Answer copied to clipboard — paste it into AI Studio. Bring the architect reply back with capture --source architect or the paste box.' };
  }

  assertProviderReady(cfg);
  appendMessage('user', `[Operator answer]\n\n${answerText}\n\n(Proceed accordingly. If you issue a task, use the standard task format.)`);
  try {
    const conv = loadConversation();
    const reply = await provider.send({
      system: buildSystemPrompt(cfg),
      history: conv.history,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: getApiKey(cfg),
    });
    appendMessage('assistant', reply);
    state.pendingQuestion = null;
    state.lastReplyAt = nowIso();
    saveState(state);
    const result = ingestBrowserResponse(reply, { via: 'provider' });
    return { mode: 'auto', reply, result };
  } catch (err) {
    popLastUserMessage();
    throw err;
  }
}

// এক সাইকেল: নতুন রিপোর্ট খোঁজা → ContextPackager → loop guard → আর্কিটেক্টকে পাঠানো (অটো) / ক্লিপবোর্ডে রাখা (ম্যানুয়াল)
export async function runCycle() {
  const cfg = loadConfig();
  const state = loadState();
  const now = nowIso();

  if (state.paused) {
    return { kind: 'paused', message: 'Tool is paused — resume with `taskpilot resume` or the Dashboard pause button.' };
  }

  // ০) Stage 6 fix: actively dispatch fresh QUEUED work. Desktop apps have no bridge
  // fetch to claim coder tasks (they are desktop-routed by design — the browser bridge
  // must never pull them), so the cycle owns the dispatch transition:
  //   source 'user' (Me direct)  → READY_FOR_CODER: refresh HANDOFF.md/STATUS.json and
  //                                 ghost-type the trigger prompt when Ghost Mode is ON
  //   source 'architect'         → ARCHITECT_PENDING: the browser architect picks the
  //                                 kickoff up via GET /api/relay/next-prompt
  // Browser-coder apps (browserCoder: true) are skipped — their bridge coder fetch
  // already owns QUEUED work (Stage 5 flow).
  let dispatched = 0;
  for (const t of loadTasks()) {
    if (t.held || t.status !== STATES.QUEUED) continue;
    if (usesBrowserCoder(t.app)) continue;
    const toArchitect = t.source === 'architect';
    updateTaskDetail(t.id, (d) => {
      if (d.status !== STATES.QUEUED) return d; // raced with a concurrent cycle — leave it
      assertTransition(d, toArchitect ? STATES.ARCHITECT_PENDING : STATES.READY_FOR_CODER, {
        source: 'cycle',
        note: toArchitect ? 'architect spec → browser architect kickoff' : 'desktop dispatch — handed to the local coding agent',
      });
      return d;
    });
    if (toArchitect) {
      recordTurn(t.id, { agent_role: 'relay', route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { via: 'cycle-kickoff' } });
      log(`Dispatched ${t.id} → ARCHITECT_PENDING (browser architect kickoff, app "${t.app}")`);
    } else {
      try {
        writeInboxFile(getTaskDetail(t.id)); // refreshes HANDOFF.md + STATUS.json (+ ghostDispatch when Ghost Mode is ON)
        log(`Dispatched ${t.id} → READY_FOR_CODER (desktop coder, app "${t.app}")${loadConfig().ghostMode ? ' · 👻 ghost auto-type armed' : ''}`);
      } catch (e) {
        log(`Warning: could not refresh the handshake for ${t.id}: ${e.message}`);
      }
    }
    dispatched++;
  }

  // ১) প্রতিটা অ্যাপের outbox-এ নতুন/পরিবর্তিত রিপোর্ট আছে কি না → packaging sweep
  // Re-discovery rule: a task in a coder-active state whose outbox report content
  // hash differs from the last packaged one (changes-requested rounds produce new
  // report versions; an UNCHANGED report is ignored so slow coders aren't punished).
  const tasks = loadTasks();
  let found = 0;
  for (const t of tasks) {
    if (![STATES.QUEUED, STATES.READY_FOR_CODER, STATES.CODER_EXECUTING].includes(t.status)) continue;
    const rep = findReportPath(t);
    if (!rep) continue;
    let reportText;
    try {
      reportText = fs.readFileSync(rep, 'utf8');
    } catch {
      continue;
    }
    const hash = contentHash16(reportText);
    const pre = getTaskDetail(t.id);
    if (pre.packagedFeedback?.contentHash === hash) continue; // unchanged report — nothing new to package

      const updated = updateTask(t.id, { reportFile: rep, reportAt: now });
    sweepCoderCycle(t.id, { source: 'cycle' });
    const packaged = await packageCoderFeedback(updated, { reportText });
    updateTaskDetail(t.id, (d) => {
      d.packagedFeedback = { payloadMarkdown: packaged.payloadMarkdown, gitSummary: packaged.gitSummary, contentHash: hash, at: now };
      return d;
    });
    recordTurn(t.id, { agent_role: 'coder', raw_response: reportText, git_diff_summary: packaged.gitSummary, route: { from: 'DESKTOP', to: 'BROWSER' }, meta: { report: rep } });

    // guard accounting: retries are counted ONLY on architect CHANGES_REQUESTED verdicts
    // (in relay-engine) — a failed report + its verdict is ONE retry, not two.
    const statusMatch = reportText.match(/\*\*STATUS:\s*(done|partial|failed)\s*\*\*/i);
    const failedLike = statusMatch && statusMatch[1].toLowerCase() !== 'done';
    if (!failedLike) {
      updateTaskDetail(t.id, (d) => {
        recordSuccess(d);
        return d;
      });
    }
    log(`Report found: ${t.id} (app: ${t.app}) — feedback packaged${failedLike ? ' (STATUS: partial/failed)' : ''}`);
    found++;
  }

  // ২) পাঠানোর অপেক্ষায় থাকা রিপোর্ট গন্তব্যে পৌঁছে দেওয়া
  const tasks2 = loadTasks();
  const toSend = tasks2.find((t) => t.status === STATES.FEEDBACK_PACKAGING && !t.held);
  if (toSend && !state.pendingQuestion) {
    // Semi-Auto mode: package everything, then HOLD for the operator's Approve & Dispatch
    if ((cfg.cycleMode || 'manual') === 'semi-auto') {
      state.dispatchGate = { taskId: toSend.id, app: toSend.app, at: now };
      state.lastCycleAt = now;
      saveState(state);
      log(`Semi-auto: report ${toSend.id} packaged — holding at the dispatch gate (approve in the dashboard).`);
      return {
        kind: 'ok',
        action: 'awaiting-dispatch-approval',
        message: `Report ${toSend.id} is packaged and waiting for your approval — press "Approve & Dispatch" in the dashboard (Tasks → open the task).`,
      };
    }
    const r = await dispatchPackagedReport(toSend.id, { source: cfg.provider === 'manual' ? 'cycle-manual' : 'cycle-auto' });
    return {
      kind: 'ok',
      action: r.mode === 'manual' ? 'manual-report-copied' : 'auto-sent',
      message: r.message,
      taskId: toSend.id,
      reply: r.reply,
      replyResult: r.result,
    };
  }

  state.lastCycleAt = now;
  saveState(state);

  if (state.pendingQuestion) {
    return {
      kind: 'ok',
      action: 'waiting-for-operator',
      message: `Waiting for your answer to the architect's question: "${state.pendingQuestion.question}" — use \`taskpilot answer "..."\` or the Architect tab.`,
    };
  }
  const base = found ? `${found} report(s) recorded; nothing to send yet.` : 'Nothing new — everything up to date.';
  return { kind: 'ok', action: dispatched ? 'dispatched' : 'idle', message: dispatched ? `${base} (${dispatched} queued task(s) dispatched.)` : base };
}
