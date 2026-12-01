// Unit tests — Context & Feedback Packager (git truncation, lockfile prioritization, FEEDBACK.md)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { captureGitState, packageCoderFeedback, compressProjectState } from '../lib/context-packager.js';

let gitAvailable = true;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
} catch {
  gitAvailable = false;
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-packager-'));
}

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=test@local', '-c', 'user.name=test', ...args], { cwd, stdio: 'ignore' });
}

function makeRepoWithChanges(dir) {
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v1");\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v":1}\n');
  git(dir, 'init');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  // working-tree changes: source + lockfile + big source file (staged so it appears in git diff)
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v2");\nfunction added() {}\n');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v":2}\n');
  fs.writeFileSync(path.join(dir, 'big.js'), 'x'.repeat(40000) + '\n');
  git(dir, 'add', 'big.js');
}

test('captureGitState: status + diff captured, lockfile summarized, source prioritized', { skip: !gitAvailable }, async () => {
  const dir = tmpdir();
  makeRepoWithChanges(dir);
  const st = await captureGitState(dir, 6000);

  assert.equal(st.available, true);
  assert.match(st.status, /M\s+app\.js/);
  assert.match(st.status, /M\s+package-lock\.json/);
  assert.match(st.diff, /app\.js/, 'source file diff must be included');
  assert.match(st.diff, /lockfile package-lock\.json changed/, 'lockfile must be summarized, not dumped');
  assert.match(st.gitSummary, /changed file/);
});

test('captureGitState: budget enforced (payload never explodes)', { skip: !gitAvailable }, async () => {
  const dir = tmpdir();
  makeRepoWithChanges(dir);
  const st = await captureGitState(dir, 3000);
  assert.ok(st.diff.length < 3500, `diff (${st.diff.length} chars) must respect the budget`);
  assert.equal(st.truncated, true);
});

test('captureGitState: clean tree + non-repo handling', { skip: !gitAvailable }, async () => {
  const dir = tmpdir();
  git(dir, 'init');
  const clean = await captureGitState(dir, 4000);
  assert.equal(clean.available, true);
  assert.match(clean.status, /working tree clean/);

  const empty = tmpdir();
  const st = await captureGitState(empty, 4000);
  assert.equal(st.available, false, 'folder without .git → unavailable, not a crash');
  assert.match(st.note, /git/i);
});

test('packageCoderFeedback: builds a structured payload with report + sections', { skip: !gitAvailable }, async () => {
  const dir = tmpdir();
  makeRepoWithChanges(dir);
  fs.mkdirSync(path.join(dir, '.taskpilot'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.taskpilot', 'FEEDBACK.md'), 'Use kebab-case file names.\n');
  const task = { id: 'task-999', app: 'packager-test-app', title: 'Packager test', reportFile: null };
  const reportText = '# Report — task-999\n\n**STATUS: done**\n\nAll checks passed.\n';

  const pkg = await packageCoderFeedback(task, { reportText, appPath: dir });
  assert.match(pkg.payloadMarkdown, /FEEDBACK PACKAGE — task-999/);
  assert.match(pkg.payloadMarkdown, /STATUS: done/);
  assert.match(pkg.payloadMarkdown, /## Git status/);
  assert.match(pkg.payloadMarkdown, /## Git diff/);
  assert.match(pkg.payloadMarkdown, /Use kebab-case file names/, 'operator FEEDBACK.md must be included');
  assert.match(pkg.payloadMarkdown, /VERDICT: APPROVED/, 'review instructions must be embedded');
  assert.ok(pkg.gitSummary);
});

test('compressProjectState: compact restore prompt', async () => {
  const summary = await compressProjectState();
  assert.match(summary, /SESSION CONTEXT RESTORE/);
  assert.ok(summary.length < 4000, 'compressed summary must stay compact');
});
