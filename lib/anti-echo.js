// TaskPilot — Anti-Echo & Payload Sanitizer (Stage 5)
// Guards the bidirectional relay against self-reply loops, detects hard DONE
// termination signals, and strips UI chrome / protocol boilerplate from payloads.

/** Normalize text for comparison: NFC, lowercase, strip route headers/punctuation, collapse whitespace. */
function normalize(text) {
  return String(text || '')
    .normalize('NFC')
    .replace(/\uFEFF/g, '')
    .replace(/\[ROUTE:[^\]]*\]/gi, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Token-set Jaccard similarity in [0..1]. Unicode-aware — Bengali passes through. */
export function similarity(a, b) {
  const tokenize = (s) => new Set(String(s || '').match(/[\p{L}\p{N}]{2,}/gu) || []);
  const A = tokenize(a);
  const B = tokenize(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Strict anti-echo check (Stage 5 §2).
 * Blocks when the new response is ≥ threshold similar to the previous prompt OR the
 * previous response — that means a node is talking to itself.
 */
export function checkAntiEcho({ newResponse, previousPrompt = '', previousResponse = '', threshold = 0.8 } = {}) {
  const simPrompt = similarity(newResponse, previousPrompt);
  const simResponse = similarity(newResponse, previousResponse);
  const worst = Math.max(simPrompt, simResponse);
  return {
    blocked: worst >= threshold,
    similarity: worst,
    simPrompt,
    simResponse,
    reason: worst >= threshold
      ? `reply is ${Math.round(worst * 100)}% similar to the previous ${simPrompt >= simResponse ? 'prompt' : 'response'} (threshold ${Math.round(threshold * 100)}%)`
      : null,
  };
}

/**
 * Hard DONE termination signal (Stage 5 §3).
 * True when the FINAL non-empty line is exactly `DONE` / `DONE.` / `done` or ends
 * with `STATUS: DONE`.
 */
export function isDoneSignal(text) {
  const lines = String(text || '')
    .replace(/\uFEFF/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  const last = lines[lines.length - 1];
  if (/^DONE[\s.!]*$/i.test(last)) return true;
  if (/STATUS\s*:\s*DONE\b[\s.!]*$/i.test(last)) return true;
  return false;
}

/** UI chrome / boilerplate lines that must never travel inside a relay payload. */
const CHROME_LINE_RE = /^\s*(copy code|copy|regenerate( response)?|try again|good response|bad response|share|export|save|edit|copy link|feedback|thumbs up|thumbs down|like|dislike|read aloud|more|branch|scroll to top|show more)\s*:?\s*$/i;

/**
 * Clean a captured reply before routing (Stage 5 §2 — payload sanitizer):
 * strip BOM, normalize EOLs to \n, drop UI chrome lines and stale [ROUTE:] headers,
 * collapse blank runs. Bengali / mixed-language content passes through untouched.
 */
export function sanitizeReply(text) {
  return String(text || '')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*\[ROUTE:[^\]]*\]\s*$/i.test(line))
    .filter((line) => !CHROME_LINE_RE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Strip any stale [ROUTE:] headers from embedded content (the dispatcher adds its own). */
export function stripRouteHeaders(text) {
  return String(text || '')
    .replace(/^\s*\[ROUTE:[^\]]*\]\s*$/gim, '')
    .replace(/\uFEFF/g, '')
    .trim();
}
