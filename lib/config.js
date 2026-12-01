// TaskPilot — config, apps registry, .env loader (zero-dependency core)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOOL_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// TASKPILOT_DATA_DIR override (tests / portable data location)
export const DATA_DIR = process.env.TASKPILOT_DATA_DIR
  ? path.resolve(process.env.TASKPILOT_DATA_DIR)
  : path.join(TOOL_ROOT, 'data');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
const CONFIG_FILE = path.join(TOOL_ROOT, 'config.json');
const APPS_FILE = path.join(TOOL_ROOT, 'apps.json');

export const DEFAULT_CONFIG = {
  provider: 'manual', // manual | gemini | openai-compatible | anthropic
  baseUrl: '',        // খালি = প্রোভাইডারের ডিফল্ট endpoint
  model: '',          // যেমন: gemini-2.5-pro, deepseek-chat, claude-sonnet-4-5
  apiKeyEnv: '',      // .env ফাইলে যে নামে key রাখবেন (খালি = প্রোভাইডারের ডিফল্ট নাম)
  defaultApp: '',     // টাস্কে অ্যাপ বলা না থাকলে এখানে যাবে
  pollMinutes: 5,     // cycle --watch এর ইন্টারভাল
  port: 7860,         // ড্যাশবোর্ড পোর্ট
  cdpPort: 9222,      // ব্রাউজার ট্যাব রিডার পোর্ট
  // ---- relay engine (Stage 1) ----
  maxRetries: 3,          // loop guard: same failure N বার হলে PAUSED_LOOP_GUARD
  maxTurnsPerChat: 8,     // context window guard: browser session-এ max turn
  contextMaxChars: 24000, // ContextPackager payload budget (chars)
  requireApproval: false, // AWAITING_APPROVAL human-in-the-loop gate
  // ---- cycle automation (Stage 4) ----
  cycleMode: 'manual',          // manual (step-by-step) | semi-auto (approve before dispatch) | full-auto
  autoCycleIntervalSec: 0,      // 0 = off | 10 | 30 | 60 — semi-auto/full-auto modes
  maxTurnsPerRun: 8,            // circuit breaker: এক টাস্ক-রানে max turn (runaway loop থামায়)
  // ---- workspace handshake (Stage 3) ----
  autoCopyTriggerPrompt: false, // dispatch হলে trigger prompt ক্লিপবোর্ডে + desktop notification
  desktopNotify: true,          // Windows balloon notification (autoCopy চালু থাকলে)
  updateCheck: true,            // read the latest GitHub release (sends nothing about the user)
  telemetry: false,             // opt-in anonymous install count — OFF unless the user turns it on
  telemetryId: '',              // random UUID, created only after opt-in, deleted on opt-out
  telemetrySentVersion: '',     // last version already counted (one ping per version)
  // ---- Ghost Mode (Stage 6) ----
  ghostMode: false,             // 👻 OS ghost cursor + human typing for desktop coder dispatches
  ghost: {                      // 🎯 calibration + driver settings (gui-agent/ghost_driver.py)
    driverPort: 7862,           // local HTTP port of the Python ghost driver
    calibration: null,          // { x, y, windowTitle, savedAt } — captured via 🎯 Calibrate (F8)
  },
};

export function ensureDirs() {
  for (const d of [DATA_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, obj) {
  const data = JSON.stringify(obj, null, 2) + '\n';
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${file}.${Date.now()}-${attempt}.tmp`;
    try {
      fs.writeFileSync(tmp, data, 'utf8');
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      if (attempt === 2) {
        // Last resort: direct overwrite. renameSync can transiently fail on Windows
        // (EPERM/EBUSY) while another process (e.g. the dashboard polling) holds the
        // file open — losing an update is worse than a non-atomic write.
        fs.writeFileSync(file, data, 'utf8');
        return;
      }
      // synchronous backoff (30/60 ms)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
    }
  }
}

export function loadConfig() {
  const raw = readJson(CONFIG_FILE, {});
  return { ...DEFAULT_CONFIG, ...raw };
}

export function saveConfig(cfg) {
  writeJsonAtomic(CONFIG_FILE, cfg);
}

// ---- .env loader (key কখনো লগ/আউটপুটে আসবে না) ----
export function loadEnvFile() {
  const file = path.join(TOOL_ROOT, '.env');
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#')) {
      out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return out;
}

export function defaultKeyEnvName(provider) {
  if (provider === 'gemini') return 'GEMINI_API_KEY';
  if (provider === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (provider === 'openai-compatible') return 'OPENAI_API_KEY';
  return 'API_KEY';
}

export function getApiKey(cfg) {
  const name = cfg.apiKeyEnv || defaultKeyEnvName(cfg.provider);
  const env = loadEnvFile();
  return env[name] || process.env[name] || '';
}

// .env ফাইলে key লেখা (বাকি লাইনগুলো অক্ষত রেখে) — value কখনো লগ/UI-তে ফেরত যাবে না
export function updateEnvKey(name, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid env var name: "${name}"`);
  }
  const file = path.join(TOOL_ROOT, '.env');
  let lines = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  } else {
    const example = path.join(TOOL_ROOT, '.env.example');
    if (fs.existsSync(example)) {
      lines = fs.readFileSync(example, 'utf8')
        .split(/\r?\n/)
        .map((l) => (l.trim().startsWith('#') ? l : l.replace(/=.*$/, '=')));
    }
  }
  const re = new RegExp(`^\\s*${name}\\s*=`);
  let replaced = false;
  const out = lines.map((line) => {
    if (re.test(line)) { replaced = true; return `${name}=${value}`; }
    return line;
  });
  if (!replaced) out.push(`${name}=${value}`);
  while (out.length && out[out.length - 1] === '') out.pop();
  fs.writeFileSync(file, out.join('\n') + '\n', 'utf8');
}

// ---- অ্যাপ রেজিস্ট্রি ----
export function loadApps() {
  return readJson(APPS_FILE, { apps: [] }).apps;
}

export function saveApps(list) {
  writeJsonAtomic(APPS_FILE, { apps: list });
}

export function findApp(name) {
  if (!name) return null;
  const n = String(name).toLowerCase();
  return loadApps().find((a) => a.name.toLowerCase() === n) || null;
}

/** Desktop apps are the default coder lane: work is delivered via `.taskpilot/HANDOFF.md`
 *  and the file watcher (lib/watcher.js) owns completion detection via STATUS.json.
 *  Only an app that explicitly sets `"browserCoder": true` in apps.json gets its coder
 *  prompts served through the browser bridge (GET /api/relay/next-prompt). */
export function usesBrowserCoder(app) {
  const a = typeof app === 'string' ? findApp(app) : app;
  return Boolean(a && a.browserCoder);
}

export function addApp(name, appPath) {
  const list = loadApps();
  if (list.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`App "${name}" is already registered`);
  }
  const resolved = path.resolve(appPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${resolved} — create the folder first`);
  }
  list.push({ name, path: resolved, createdAt: new Date().toISOString() });
  saveApps(list);
  return list.find((a) => a.name === name);
}

export function removeApp(name) {
  const list = loadApps();
  const idx = list.findIndex((a) => a.name.toLowerCase() === name.toLowerCase());
  if (idx === -1) throw new Error(`App "${name}" not found`);
  const [removed] = list.splice(idx, 1);
  saveApps(list);
  return removed;
}
