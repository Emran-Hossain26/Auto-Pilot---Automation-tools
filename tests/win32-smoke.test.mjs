// Stage 6 — Win32 binding smoke test for the ghost driver.
// Runs `python gui-agent/ghost_driver.py --selftest` (pure reads: GetCursorPos,
// pyautogui parity, WindowFromPoint, find_window, ClientToScreen/ScreenToClient
// round-trip) and asserts it reports PASS with exit code 0 — the regression guard
// for the live 'expected LP_POINT instance instead of pointer to POINT' TypeError.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('ghost driver Win32 smoke test — cursor read + window lookup without TypeError', (t) => {
  if (process.platform !== 'win32') { t.skip('Win32-only check'); return; }
  const res = spawnSync('python', [path.join(ROOT, 'gui-agent', 'ghost_driver.py'), '--selftest'],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (res.error && res.error.code === 'ENOENT') { t.skip('python not available'); return; }
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(res.status, 0, `selftest exited ${res.status}:\n${out}`);
  assert.match(res.stdout || '', /== PASS ==/, `smoke test must report PASS:\n${out}`);
  assert.doesNotMatch(out, /TypeError/, 'no ctypes TypeError may appear');
});
