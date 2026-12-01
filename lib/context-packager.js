// TaskPilot — Smart Context & Feedback Packager (Stage 1)
// Runs after a coder step finishes: captures git status/diff (intelligently truncated),
// operator FEEDBACK.md, coder report + error logs → clean Markdown payload
// ready for the architect AI's next review/planning cycle.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadApps } from './config.js';
import { loadTasks, loadState, getTaskDetail } from './store.js';

const LOCKFILE_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|composer\.lock|poetry\.lock|Cargo\.lock|Gemfile\.lock)$/i,
  /(^|\/)dist\//i,
  /(^|\/)node_modules\//i,
  /\.min\.(js|css)$/i,
  /-lock\./i,
];

function runGit(args, cwd, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''));
    });
  });
}

function isLockfile(file) {
  return LOCKFILE_PATTERNS.some((re) => re.test(String(file).replace(/\\/g, '/')));
}

function splitDiffChunks(diffText) {
  const lines = String(diffText || '').split('\n');
  const chunks = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) chunks.push(current);
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { file: m ? m[2] : '(unknown)', lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) chunks.push(current);
  return chunks.map((c) => {
    const text = c.lines.join('\n');
    return { file: c.file, text, chars: text.length };
  });
}

/**
 * Capture git status + diff for an app folder.
 * Source-file diffs are prioritized; lockfile diffs are reduced to a one-line summary
 * when the character budget runs out.
 */
export async function captureGitState(appPath, maxChars) {
  const cfg = loadConfig();
  const budget = Number(maxChars) || cfg.contextMaxChars || 24000;

  const statusOut = await runGit(['status', '--short'], appPath);
  if (statusOut === null) {
    return { available: false, status: '', diff: '', truncated: false, note: 'Not a git repository (or git unavailable) — context captured without git data.', gitSummary: 'git: unavailable' };
  }

  const statusLines = statusOut.trim() ? statusOut.trim().split('\n') : [];
  const statusText = statusLines.length
    ? statusLines.slice(0, 120).join('\n') + (statusLines.length > 120 ? `\n… (+${statusLines.length - 120} more)` : '')
    : '(working tree clean)';

  const rawDiff = (await runGit(['diff'], appPath)) || '';
  const stagedDiff = (await runGit(['diff', '--cached'], appPath)) || '';
  const combined = [rawDiff, stagedDiff].filter((s) => s.trim()).join('\n');

  let diffText = '';
  let truncated = false;
  if (!combined.trim()) {
    diffText = '(no unstaged/staged changes — changes may already be committed)';
  } else {
    const chunks = splitDiffChunks(combined);
    const sources = chunks.filter((c) => !isLockfile(c.file));
    const locks = chunks.filter((c) => isLockfile(c.file));

    // Lockfiles get a small RESERVED budget (one-line summaries) so a huge source
    // diff can never crowd them out; the rest of the budget goes to source files.
    const lockSummary = locks.map((c) => `[lockfile ${c.file} changed — full diff omitted (${c.chars} chars)]`).join('\n');
    if (locks.length) truncated = true;
    const sourceBudget = Math.max(500, budget - (lockSummary ? lockSummary.length + 2 : 0));

    const parts = [];
    let used = 0;
    for (const c of sources) {
      if (used + c.chars <= sourceBudget) {
        parts.push(c.text);
        used += c.chars;
      } else {
        const remaining = sourceBudget - used;
        if (remaining > 300) {
          parts.push(c.text.slice(0, remaining) + `\n… [${c.file} diff truncated — ${c.chars - remaining} chars omitted]`);
          used += remaining;
        } else {
          parts.push(`[diff omitted — ${c.file} (${c.chars} chars, budget exhausted)]`);
        }
        truncated = true;
        break;
      }
    }
    diffText = parts.join('\n\n') + (lockSummary ? `\n\n${lockSummary}` : '');
  }

  const gitSummary = statusLines.length
    ? `${statusLines.length} changed file(s): ${statusLines.slice(0, 6).map((l) => l.slice(4).trim()).join(', ')}${statusLines.length > 6 ? ' …' : ''}`
    : 'working tree clean';

  return { available: true, status: statusText, diff: diffText, truncated, note: '', gitSummary };
}

/** Operator feedback: <app>/.taskpilot/FEEDBACK.md (spec) or <app>/taskpilot/FEEDBACK.md (compat). */
export function readOperatorFeedback(appPath) {
  for (const rel of ['.taskpilot', 'FEEDBACK.md', 'taskpilot']) {
    // first candidate is a folder containing FEEDBACK.md; others are direct-file fallbacks
    const p = rel === 'FEEDBACK.md' ? path.join(appPath, 'FEEDBACK.md') : path.join(appPath, rel, 'FEEDBACK.md');
    try {
      const text = fs.readFileSync(p, 'utf8').trim();
      if (text) return { text, file: p };
    } catch { /* try next */ }
  }
  return null;
}

/** Latest terminal/test error logs dropped into the app's outbox (*.log), newest-first, capped. */
export function readOutboxLogs(appPath, taskId) {
  const outbox = path.join(appPath, 'taskpilot', 'outbox');
  let files = [];
  try {
    files = fs.readdirSync(outbox).filter((f) => f.endsWith('.log')).map((f) => {
      const st = fs.statSync(path.join(outbox, f));
      return { name: f, mtime: st.mtimeMs, path: path.join(outbox, f) };
    }).sort((a, b) => b.mtime - a.mtime).slice(0, 3);
  } catch { /* no outbox yet */ }
  const logs = [];
  for (const f of files) {
    try {
      const text = fs.readFileSync(f.path, 'utf8');
      logs.push({ name: f.name, text: text.length > 1500 ? text.slice(-1500) : text });
    } catch { /* ignore unreadable */ }
  }
  return logs;
}

/**
 * Build the structured Markdown feedback payload after a coder step.
 * task: summary or detail object with { id, app, title, reportFile }.
 * opts.appPath: explicit app folder override (tests / direct calls).
 */
export async function packageCoderFeedback(task, { reportText, appPath: explicitAppPath } = {}) {
  const cfg = loadConfig();
  const app = loadApps().find((a) => a.name.toLowerCase() === String(task.app).toLowerCase());
  const appPath = explicitAppPath || app?.path || '';
  const budget = Number(cfg.contextMaxChars) || 24000;

  let report = reportText;
  if (report == null && task.reportFile) {
    try { report = fs.readFileSync(task.reportFile, 'utf8'); } catch { report = '(report file unreadable)'; }
  }
  report = String(report || '(no coder report found)').trim();
  if (report.length > 8000) report = report.slice(0, 8000) + `\n… [coder report truncated — ${report.length - 8000} chars omitted]`;

  const feedback = appPath ? readOperatorFeedback(appPath) : null;
  const feedbackSection = feedback
    ? `## Operator feedback (${path.basename(path.dirname(feedback.file))}/FEEDBACK.md)\n\n${feedback.text.slice(0, 4000)}\n`
    : '';
  const logs = appPath ? readOutboxLogs(appPath, task.id) : [];
  const logsSection = logs.length
    ? `## Terminal / error logs (latest)\n\n${logs.map((l) => `### ${l.name}\n\n\`\`\`\n${l.text}\n\`\`\``).join('\n\n')}\n`
    : '';
  const instructions = `## What is needed from you (Architect)\n\n1. Review the coder report + diff against the original specification.\n2. Reply with \`VERDICT: APPROVED\` if the work is acceptable, or \`VERDICT: CHANGES_REQUESTED\` with a concrete follow-up spec for the coder.\n3. If you have a NEW task after approval, add \`TARGET-APP: <name>\` and the task body.\n4. If a human decision is needed, reply with \`OPERATOR-QUESTION: <question>\`.\n`;

  // The coder report + operator feedback are the review-critical sections — they get
  // their space FIRST; the git diff gets whatever budget remains.
  const fixedLen = report.length + feedbackSection.length + logsSection.length + instructions.length + 1200;
  const diffBudget = Math.max(1000, budget - fixedLen);
  const git = appPath ? await captureGitState(appPath, diffBudget) : { available: false, status: '', diff: '', note: 'app folder unknown', gitSummary: 'unknown' };

  const sections = [];
  sections.push(`# FEEDBACK PACKAGE — ${task.id} (${task.app})\n\n**Task:** ${task.title}\n**Coder outcome:** see "Coder report" below (STATUS line).\n`);
  sections.push(`## Git status\n\n\`\`\`\n${git.status}\n\`\`\`\n`);
  sections.push(`## Git diff${git.truncated ? ' (truncated — source files prioritized, lockfiles summarized)' : ''}\n\n\`\`\`diff\n${git.diff}\n\`\`\`\n`);
  sections.push(`## Coder report (${task.reportFile || 'n/a'})\n\n${report}\n`);
  if (feedbackSection) sections.push(feedbackSection);
  if (logsSection) sections.push(logsSection);
  sections.push(instructions);

  let payloadMarkdown = sections.join('\n');
  // dispatcher adds its own route header — stale headers inside embedded content are removed
  payloadMarkdown = '[ROUTE: DESKTOP -> BROWSER]\n\n' + payloadMarkdown.replace(/^\s*\[ROUTE:[^\]]*\]\s*$/gim, '');
  if (payloadMarkdown.length > budget) {
    payloadMarkdown = payloadMarkdown.slice(0, budget) + `\n\n… [payload truncated to fit ${budget} chars — increase "contextMaxChars" in Settings]`;
  }

  return { payloadMarkdown, gitSummary: git.gitSummary, truncated: git.truncated };
}

/** Compressed project-state summary — first prompt of a fresh chat session (context window guard). */
export function compressProjectState() {
  const tasks = loadTasks();
  const state = loadState();
  const open = tasks.filter((t) => !['COMPLETED', 'CANCELLED'].includes(t.status));
  const lines = open.slice(0, 12).map((t) => {
    let d = null;
    try { d = getTaskDetail(t.id); } catch { /* ignore */ }
    const err = d?.lastErrorSignature ? ` · lastErr=${d.lastErrorSignature}` : '';
    return `- ${t.id} [${t.status}] ${t.app}: ${t.title}${err}`;
  });
  const q = state.pendingQuestion ? `\n**OPEN OPERATOR QUESTION:** ${state.pendingQuestion.question}` : '';
  return [
    '# SESSION CONTEXT RESTORE (compressed project state)',
    '',
    'The previous chat hit the turn limit. Continue with this compressed state:',
    '',
    open.length ? lines.join('\n') : '(no open tasks — all completed/cancelled)',
    q,
    '',
    'Resume the relay: review pending work, issue the next instruction in the standard format (TARGET-APP / VERDICT / OPERATOR-QUESTION markers).',
  ].join('\n');
}
