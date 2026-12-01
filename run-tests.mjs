// TaskPilot — test suite runner
// Runs each test file in its OWN node process (test files set process.env.TASKPILOT_DATA_DIR
// per file; a shared process would share the cached module graph and break isolation).
// Usage: node run-tests.mjs [file ...]   (default: every tests/*.test.mjs)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const files = args.length
  ? args
  : fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join('tests', f));

let pass = 0;
let fail = 0;
const failedFiles = [];
for (const file of files) {
  const res = spawnSync(process.execPath, ['--test', file], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const out = (res.stdout || '') + (res.stderr || '');
  const p = Number((out.match(/ℹ pass (\d+)/) || [0, 0])[1]);
  const f = Number((out.match(/ℹ fail (\d+)/) || [0, 0])[1]);
  pass += p;
  fail += f;
  const icon = f === 0 ? '✅' : '❌';
  console.log(`${icon} ${file} — pass ${p}, fail ${f}`);
  if (f > 0) {
    failedFiles.push(file);
    // print the failing test names for immediate context
    for (const m of out.matchAll(/✖ (.+?) \(/g)) console.log(`     ✖ ${m[1]}`);
  }
}
console.log(`\n══ TOTAL: pass ${pass}, fail ${fail} across ${files.length} file(s) ══`);
if (failedFiles.length) {
  console.log('failing files: ' + failedFiles.join(', '));
  process.exit(1);
}
