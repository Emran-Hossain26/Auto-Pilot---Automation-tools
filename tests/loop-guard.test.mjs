// Unit tests — loop guard (infinite-loop breaker)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordFailure, recordSuccess, resetGuard, errorSignature } from '../lib/loop-guard.js';

test('identical error signatures are stable across timestamps/whitespace', () => {
  const a = errorSignature('TypeError: boom at foo.ts\n    at bar (2026-11-28T10:00:00.000Z)  done');
  const b = errorSignature('TypeError: boom at foo.ts\n    at bar (2026-11-29T23:59:59.999Z)\n   done  ');
  assert.equal(a, b, 'same failure with different timestamps must hash identically');
  assert.notEqual(a, errorSignature('totally different error'));
  assert.match(a, /^[0-9a-f]{16}$/);
});

test('pauses after maxRetries consecutive identical failures', () => {
  const task = { id: 'task-010' };
  const sig = errorSignature('build failed: missing module X');
  assert.equal(recordFailure(task, sig, { maxRetries: 3 }).shouldPause, false);
  assert.equal(recordFailure(task, sig, { maxRetries: 3 }).shouldPause, false);
  const third = recordFailure(task, sig, { maxRetries: 3 });
  assert.equal(third.shouldPause, true, '3rd identical failure must trigger the loop guard');
  assert.equal(third.retries, 3);
  assert.equal(third.consecutive, 3);
});

test('a DIFFERENT failure resets the consecutive counter (but keeps total retries)', () => {
  const task = { id: 'task-011' };
  const sigA = errorSignature('error A');
  const sigB = errorSignature('error B');
  recordFailure(task, sigA, { maxRetries: 3 });
  recordFailure(task, sigA, { maxRetries: 3 });
  const third = recordFailure(task, sigB, { maxRetries: 3 });
  assert.equal(third.consecutive, 1, 'consecutive count resets on a new signature');
  assert.equal(third.retries, 3);
  assert.equal(third.shouldPause, true, 'total retries can still trip the guard');
});

test('success resets the guard; operator retry resets counters', () => {
  const task = { id: 'task-012' };
  const sig = errorSignature('error');
  recordFailure(task, sig, { maxRetries: 3 });
  recordFailure(task, sig, { maxRetries: 3 });
  recordSuccess(task);
  assert.equal(task.retries, 0);
  assert.equal(task.lastErrorSignature, null);
  const next = recordFailure(task, sig, { maxRetries: 3 });
  assert.equal(next.shouldPause, false, 'guard must not inherit old failures');

  const task2 = { id: 'task-013' };
  recordFailure(task2, sig, { maxRetries: 3 });
  resetGuard(task2);
  assert.equal(task2.retries, 0);
  assert.equal(task2.consecutiveIdenticalErrors, 0);
});
