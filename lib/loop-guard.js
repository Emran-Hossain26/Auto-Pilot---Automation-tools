// TaskPilot — Loop Guard: infinite-loop breaker (pure module, unit-testable)
// Tracks consecutive identical error signatures + total retry count per task.
// The CALLER applies the pause (state machine transition + alert) via onGuard.

import crypto from 'node:crypto';

/**
 * Stable signature of an error/report body: timestamps & whitespace are normalized
 * so "the same failure across retries" hashes identically.
 */
export function errorSignature(text) {
  const normalized = String(text || '')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ts>')
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g, '<ts>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Record a failure for a task (mutates counters on the detail object).
 * Returns { shouldPause, retries, consecutive } — pause when either the same
 * failure repeats maxRetries times in a row, or total attempts hit maxRetries.
 */
export function recordFailure(task, signature, { maxRetries = 3 } = {}) {
  task.retries = (Number(task.retries) || 0) + 1;
  task.consecutiveIdenticalErrors = task.lastErrorSignature === signature
    ? (Number(task.consecutiveIdenticalErrors) || 0) + 1
    : 1;
  task.lastErrorSignature = signature;
  const shouldPause = task.consecutiveIdenticalErrors >= maxRetries || task.retries >= maxRetries;
  return { shouldPause, retries: task.retries, consecutive: task.consecutiveIdenticalErrors };
}

/** A success resets the guard counters. */
export function recordSuccess(task) {
  task.retries = 0;
  task.consecutiveIdenticalErrors = 0;
  task.lastErrorSignature = null;
  return task;
}

/** Operator-driven reset (retry action) — counters cleared, ready to run again. */
export function resetGuard(task) {
  return recordSuccess(task);
}
