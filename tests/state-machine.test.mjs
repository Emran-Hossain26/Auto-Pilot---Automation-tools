// Unit tests — deterministic task state machine
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATES, canTransition, assertTransition, mapLegacyStatus, isTerminal, ACTIVE_STATES, TERMINAL_STATES,
} from '../lib/state-machine.js';

const S = STATES;

test('happy path: full lifecycle transitions are all valid', () => {
  const task = { id: 'task-000', status: S.QUEUED };
  assertTransition(task, S.READY_FOR_CODER, { source: 'test' });
  assertTransition(task, S.CODER_EXECUTING);
  assertTransition(task, S.FEEDBACK_PACKAGING);
  assertTransition(task, S.ARCHITECT_PENDING);
  assertTransition(task, S.ARCHITECT_REVIEWING);
  assertTransition(task, S.COMPLETED);
  assert.equal(task.status, S.COMPLETED);
  assert.equal(task.transitionLog.length, 6);
  assert.equal(task.transitionLog[0].from, S.QUEUED);
  assert.equal(task.transitionLog[0].source, 'test');
});

test('invalid transitions throw and leave state untouched', () => {
  const task = { id: 'task-001', status: S.QUEUED };
  assert.throws(() => assertTransition(task, S.COMPLETED), /Invalid state transition/);
  assert.throws(() => assertTransition(task, S.ARCHITECT_REVIEWING), /Invalid state transition/);
  assert.equal(task.status, S.QUEUED);
  assert.equal(task.transitionLog, undefined);
});

test('terminal states have no outgoing transitions', () => {
  for (const st of [S.COMPLETED, S.CANCELLED]) {
    assert.equal((canTransition(st, S.QUEUED)), false, `${st} must be terminal`);
    assert.equal(isTerminal(st), true);
  }
  // FAILED / PAUSED_LOOP_GUARD are "recoverable terminals" — retry can leave them
  assert.equal(canTransition(S.PAUSED_LOOP_GUARD, S.READY_FOR_CODER), true);
  assert.equal(canTransition(S.FAILED, S.READY_FOR_CODER), true);
});

test('operator gates: approval → completed or back to coder', () => {
  assert.equal(canTransition(S.AWAITING_APPROVAL, S.COMPLETED), true);
  assert.equal(canTransition(S.AWAITING_APPROVAL, S.READY_FOR_CODER), true);
});

test('legacy v1.x status mapping', () => {
  assert.equal(mapLegacyStatus('queued'), S.QUEUED);
  assert.equal(mapLegacyStatus('reported'), S.FEEDBACK_PACKAGING);
  assert.equal(mapLegacyStatus('sent'), S.ARCHITECT_PENDING);
  assert.equal(mapLegacyStatus('reviewed'), S.COMPLETED);
  assert.equal(mapLegacyStatus('cancelled'), S.CANCELLED);
  assert.equal(mapLegacyStatus('working'), S.CODER_EXECUTING);
  assert.equal(mapLegacyStatus('failed'), S.FAILED);
  // already-canonical values pass through, unknown values fall back to QUEUED
  assert.equal(mapLegacyStatus('READY_FOR_CODER'), S.READY_FOR_CODER);
  assert.equal(mapLegacyStatus('garbage'), S.QUEUED);
  assert.equal(mapLegacyStatus(undefined), S.QUEUED);
});

test('every active state can reach the loop guard, and the guard is recoverable', () => {
  for (const st of ACTIVE_STATES) {
    assert.equal(canTransition(st, S.PAUSED_LOOP_GUARD), true, `${st} → PAUSED_LOOP_GUARD`);
  }
  assert.equal(TERMINAL_STATES.includes(S.PAUSED_LOOP_GUARD), true);
  assert.equal(canTransition(S.PAUSED_LOOP_GUARD, S.READY_FOR_CODER), true);
});

test('Stage 6: PAUSED_HUMAN_INTERRUPT — coder lane can pause, resume goes back to the coder', () => {
  // the ghost kill-switch fires from any active coder-lane state
  for (const st of [S.QUEUED, S.READY_FOR_CODER, S.CODER_EXECUTING]) {
    assert.equal(canTransition(st, S.PAUSED_HUMAN_INTERRUPT), true, `${st} → PAUSED_HUMAN_INTERRUPT`);
  }
  // non-coder states must not be interruptible by the ghost driver
  assert.equal(canTransition(S.ARCHITECT_REVIEWING, S.PAUSED_HUMAN_INTERRUPT), false);
  assert.equal(canTransition(S.COMPLETED, S.PAUSED_HUMAN_INTERRUPT), false);
  // recoverable terminal: relay never auto-advances it; resume (retry) re-dispatches
  assert.equal(TERMINAL_STATES.includes(S.PAUSED_HUMAN_INTERRUPT), true);
  assert.equal(canTransition(S.PAUSED_HUMAN_INTERRUPT, S.READY_FOR_CODER), true);
  assert.equal(canTransition(S.PAUSED_HUMAN_INTERRUPT, S.QUEUED), true);
  assert.equal(canTransition(S.PAUSED_HUMAN_INTERRUPT, S.CANCELLED), true);
  assert.equal((canTransition(S.PAUSED_HUMAN_INTERRUPT, S.CODER_EXECUTING)), false, 'no direct skip to executing');
  const task = { id: 'task-00x', status: S.CODER_EXECUTING };
  assertTransition(task, S.PAUSED_HUMAN_INTERRUPT, { source: 'ghost-driver' });
  assertTransition(task, S.READY_FOR_CODER, { source: 'operator-resume' });
  assert.equal(task.status, S.READY_FOR_CODER);
});
