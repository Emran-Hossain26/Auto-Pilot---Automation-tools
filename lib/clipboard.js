// TaskPilot — Windows clipboard bridge (PowerShell via UTF-8 temp file,
// যাতে বাংলা টেক্সট নিরাপদে আদান-প্রদান হয়)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TMP_DIR } from './config.js';

function ps(command) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', timeout: 20000, windowsHide: true }
  );
}

function tmpFile(tag) {
  fs.mkdirSync(TMP_DIR, { recursive: true }); // self-healing — the dir may not exist yet
  return path.join(TMP_DIR, `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
}

function quote(p) {
  return `'${String(p).replace(/'/g, "''")}'`;
}

export function getClipboard() {
  const file = tmpFile('clip-get');
  // [IO.File]::WriteAllText ব্যবহার — Out-File এর BOM + অটো-নিউলাইন জটিলতা এড়াতে
  ps(`[IO.File]::WriteAllText(${quote(file)}, (Get-Clipboard -Raw), (New-Object System.Text.UTF8Encoding($false)))`);
  try {
    return fs.readFileSync(file, 'utf8');
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

export function setClipboard(text) {
  const file = tmpFile('clip-set');
  fs.writeFileSync(file, text, 'utf8');
  try {
    // ReadAllText + স্পষ্ট UTF-8: PS 5.1 এর Get-Content এনকোডিং না দিলে ANSI ধরে পড়ে (বাংলা ভাঙে)
    ps(`Set-Clipboard -Value ([IO.File]::ReadAllText(${quote(file)}, (New-Object System.Text.UTF8Encoding($false))))`);
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}
