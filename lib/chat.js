// TaskPilot — আর্কিটেক্টের সাথে কথোপকথন (হিস্ট্রি data/conversation.json) + রিপ্লাই পার্সার
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonAtomic } from './config.js';

const CONV_FILE = path.join(DATA_DIR, 'conversation.json');

export function loadConversation() {
  return readJson(CONV_FILE, { system: '', history: [] });
}

export function saveConversation(conv) {
  writeJsonAtomic(CONV_FILE, conv);
}

export function appendMessage(role, text) {
  const conv = loadConversation();
  conv.history.push({ role, text, ts: new Date().toISOString() });
  saveConversation(conv);
  return conv;
}

// API কল ব্যর্থ হলে শেষ user মেসেজটা রোলব্যাক করতে ব্যবহৃত
export function popLastUserMessage() {
  const conv = loadConversation();
  if (conv.history.length && conv.history[conv.history.length - 1].role === 'user') {
    conv.history.pop();
    saveConversation(conv);
  }
}

/**
 * Parse an architect reply. Protocol markers:
 *   OPERATOR-QUESTION: <question>   → needs a human decision; no task dispatch
 *   TARGET-APP: <app-name>          → which app the task belongs to
 *   VERDICT: APPROVED|CHANGES_REQUESTED → review outcome for a coder report
 * Everything else = the task specification / conversation body.
 * Also extracts fenced code blocks (```lang … ```) with an optional filename hint
 * on the first line (e.g. ```js // src/auth.js  or  ```python path=app/main.py).
 */
export function parseReply(text) {
  const lines = String(text).split(/\r?\n/);
  let question = null;
  let targetApp = null;
  let verdict = null;
  const bodyLines = [];
  const codeBlocks = [];

  let inBlock = false;
  let blockLang = '';
  let blockLines = [];

  const pushBlock = () => {
    if (!inBlock) return;
    const content = blockLines.join('\n');
    let filename = null;
    const first = (blockLines[0] || '').trim();
    const hint = first.match(/^(?:\/\/|#|--|;)\s*(?:file|path)?[:=]?\s*([\w./\\-]+\.[A-Za-z0-9]{1,8})\s*$/)
      || first.match(/^(?:file|path)[:=]\s*([\w./\\-]+\.[A-Za-z0-9]{1,8})\s*$/i);
    if (hint) filename = hint[1];
    codeBlocks.push({ lang: blockLang || null, filename, content });
    inBlock = false;
    blockLang = '';
    blockLines = [];
  };

  for (const line of lines) {
    const fence = line.match(/^\s*```\s*([A-Za-z0-9+#.-]*)\s*$/);
    if (fence) {
      if (inBlock) pushBlock();
      else { inBlock = true; blockLang = fence[1] || ''; }
      continue;
    }
    if (inBlock) { blockLines.push(line); continue; }

    const q = line.match(/^\s*OPERATOR-QUESTION:\s*(.+)$/i);
    const a = line.match(/^\s*TARGET-APP:\s*(\S+)\s*$/i);
    const v = line.match(/^\s*VERDICT:\s*(APPROVED|CHANGES_REQUESTED|CHANGES-REQUESTED|REJECT(?:ED)?|APPROVE)\s*$/i);
    if (q) {
      question = q[1].trim();
    } else if (a) {
      targetApp = a[1].trim();
    } else if (v) {
      const raw = v[1].toUpperCase();
      verdict = raw.startsWith('APPROV') ? 'APPROVED' : 'CHANGES_REQUESTED';
    } else {
      bodyLines.push(line);
    }
  }
  pushBlock();

  return { question, targetApp, verdict, codeBlocks, body: bodyLines.join('\n').trim() };
}
