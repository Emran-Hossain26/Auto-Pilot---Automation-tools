// TaskPilot — deterministic task state machine
// QUEUED → ARCHITECT_PENDING → ARCHITECT_REVIEWING → READY_FOR_CODER → CODER_EXECUTING
//   → FEEDBACK_PACKAGING → AWAITING_APPROVAL (optional gate) → COMPLETED | FAILED | PAUSED_LOOP_GUARD
// CANCELLED is an operator terminal state. Every transition is validated + logged for audit.

export const STATES = {
  QUEUED: 'QUEUED',
  ARCHITECT_PENDING: 'ARCHITECT_PENDING',
  ARCHITECT_REVIEWING: 'ARCHITECT_REVIEWING',
  READY_FOR_CODER: 'READY_FOR_CODER',
  CODER_EXECUTING: 'CODER_EXECUTING',
  FEEDBACK_PACKAGING: 'FEEDBACK_PACKAGING',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  PAUSED_LOOP_GUARD: 'PAUSED_LOOP_GUARD',
  PAUSED_HUMAN_INTERRUPT: 'PAUSED_HUMAN_INTERRUPT',
  CANCELLED: 'CANCELLED',
};

const TRANSITIONS = {
  QUEUED: ['ARCHITECT_PENDING', 'READY_FOR_CODER', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD', 'PAUSED_HUMAN_INTERRUPT'],
  ARCHITECT_PENDING: ['ARCHITECT_REVIEWING', 'READY_FOR_CODER', 'AWAITING_APPROVAL', 'COMPLETED', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD'],
  ARCHITECT_REVIEWING: ['READY_FOR_CODER', 'ARCHITECT_PENDING', 'AWAITING_APPROVAL', 'COMPLETED', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD'],
  READY_FOR_CODER: ['CODER_EXECUTING', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD', 'PAUSED_HUMAN_INTERRUPT'],
  CODER_EXECUTING: ['FEEDBACK_PACKAGING', 'READY_FOR_CODER', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD', 'PAUSED_HUMAN_INTERRUPT'],
  FEEDBACK_PACKAGING: ['ARCHITECT_PENDING', 'AWAITING_APPROVAL', 'COMPLETED', 'READY_FOR_CODER', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD'],
  AWAITING_APPROVAL: ['COMPLETED', 'READY_FOR_CODER', 'ARCHITECT_PENDING', 'CANCELLED', 'FAILED', 'PAUSED_LOOP_GUARD'],
  PAUSED_LOOP_GUARD: ['QUEUED', 'READY_FOR_CODER', 'ARCHITECT_PENDING', 'CODER_EXECUTING', 'CANCELLED', 'FAILED'],
  PAUSED_HUMAN_INTERRUPT: ['QUEUED', 'READY_FOR_CODER', 'CANCELLED', 'FAILED'],
  FAILED: ['QUEUED', 'READY_FOR_CODER', 'ARCHITECT_PENDING', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

export const ACTIVE_STATES = [
  STATES.QUEUED, STATES.ARCHITECT_PENDING, STATES.ARCHITECT_REVIEWING, STATES.READY_FOR_CODER,
  STATES.CODER_EXECUTING, STATES.FEEDBACK_PACKAGING, STATES.AWAITING_APPROVAL,
];

// PAUSED_* are "recoverable terminals" — the relay never auto-advances them, but the
// operator's retry/resume action can leave them (see TRANSITIONS).
export const TERMINAL_STATES = [STATES.COMPLETED, STATES.FAILED, STATES.PAUSED_LOOP_GUARD, STATES.PAUSED_HUMAN_INTERRUPT, STATES.CANCELLED];

// Legacy v1.x lowercase statuses → canonical states (one-time migration on load)
const LEGACY_MAP = {
  queued: STATES.QUEUED,
  working: STATES.CODER_EXECUTING,
  reported: STATES.FEEDBACK_PACKAGING,
  sent: STATES.ARCHITECT_PENDING,
  reviewed: STATES.COMPLETED,
  cancelled: STATES.CANCELLED,
  failed: STATES.FAILED,
};

export function mapLegacyStatus(status) {
  if (!status) return STATES.QUEUED;
  const s = String(status);
  if (LEGACY_MAP[s]) return LEGACY_MAP[s];
  const upper = s.toUpperCase();
  return Object.values(STATES).includes(upper) ? upper : STATES.QUEUED;
}

export function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

export function isTerminal(status) {
  return TERMINAL_STATES.includes(status);
}

/**
 * Validate + apply a transition on a task/detail object (mutates).
 * Appends an audit entry to task.transitionLog. Throws on invalid transition.
 */
export function assertTransition(task, to, meta = {}) {
  const from = task.status;
  if (!canTransition(from, to)) {
    throw new Error(`Invalid state transition ${from} → ${to} (task ${task.id || '?'})`);
  }
  task.status = to;
  if (!Array.isArray(task.transitionLog)) task.transitionLog = [];
  task.transitionLog.push({
    from,
    to,
    at: new Date().toISOString(),
    source: meta.source || 'api',
    note: meta.note || '',
  });
  return task;
}
