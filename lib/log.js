// TaskPilot — logging (data/log.txt + stderr mirror)
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'log.txt'), line, 'utf8');
  } catch {
    // লগ লিখতে না পারলেও মূল কাজ থামবে না
  }
  process.stderr.write(line);
}

export function logQuiet(message) {
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'log.txt'), `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // ignore
  }
}
