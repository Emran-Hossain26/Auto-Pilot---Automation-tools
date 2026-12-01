// TaskPilot — support helpers: version info, update check, privacy-safe diagnostics.
//
// Nothing here sends user data anywhere:
//   • the update check only READS the public GitHub "latest release" endpoint
//     (GitHub sees an ordinary anonymous request — no IDs, no settings, no logs)
//   • diagnostics are only shown to the user, who reviews/edits them before they
//     choose to paste them into a public GitHub issue
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { TOOL_ROOT, DATA_DIR, loadConfig, saveConfig } from './config.js';

export const REPO = 'Emran-Hossain26/Auto-Pilot---Automation-tools';
export const REPO_URL = `https://github.com/${REPO}`;
const UPDATE_TTL_MS = 6 * 60 * 60 * 1000; // re-check at most every 6 hours

export function appVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(TOOL_ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** -1 / 0 / 1 — tolerant of a leading "v" and missing parts ("2.1" == "2.1.0"). */
export function compareVersions(a, b) {
  const parse = (v) => String(v || '').trim().replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) > (y[i] || 0)) return 1;
    if ((x[i] || 0) < (y[i] || 0)) return -1;
  }
  return 0;
}

let cache = null; // { at, result }

/** Latest GitHub release vs the running version. Never throws. */
export async function checkForUpdate({ force = false, fetchImpl = fetch } = {}) {
  if (!force && cache && Date.now() - cache.at < UPDATE_TTL_MS) return { ...cache.result, cached: true };
  const current = appVersion();
  let result;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'TaskPilot-update-check' },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) {
      result = { ok: true, current, latest: null, updateAvailable: false, url: `${REPO_URL}/releases`, note: 'No releases published yet.' };
    } else if (!res.ok) {
      result = { ok: false, current, latest: null, updateAvailable: false, url: `${REPO_URL}/releases`, error: `GitHub answered HTTP ${res.status}` };
    } else {
      const rel = await res.json();
      const latest = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
      result = {
        ok: true,
        current,
        latest,
        updateAvailable: Boolean(latest) && compareVersions(latest, current) > 0,
        url: rel.html_url || `${REPO_URL}/releases/latest`,
        publishedAt: rel.published_at || null,
        notes: String(rel.body || '').slice(0, 1200),
      };
    }
  } catch (e) {
    result = { ok: false, current, latest: null, updateAvailable: false, url: `${REPO_URL}/releases`, error: `Could not reach GitHub (${e.name === 'TimeoutError' ? 'timeout' : e.message})` };
  }
  result.checkedAt = new Date().toISOString();
  cache = { at: Date.now(), result };
  return result;
}

export function resetUpdateCache() { cache = null; }

/**
 * Strip secrets and personal details before anything is shown for a public issue:
 * API keys/tokens, e-mail addresses, Windows user names in paths, home directory.
 */
export function redact(text) {
  let s = String(text || '');
  const home = os.homedir();
  if (home) s = s.split(home).join('%USERPROFILE%');
  return s
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
    .replace(/AQ\.[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
    .replace(/\b(sk|gsk|ghp|gho|github_pat|xox[abp])[-_][0-9A-Za-z_-]{16,}/g, '[redacted-key]')
    .replace(/([?&](key|token|api_key)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(Bearer)\s+[0-9A-Za-z._-]{16,}/g, '$1 [redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, '$1<user>')
    .replace(/(\/(?:home|Users)\/)[^/\s"']+/g, '$1<user>');
}

function logTail(lines = 40) {
  try {
    const all = fs.readFileSync(path.join(DATA_DIR, 'log.txt'), 'utf8').trim().split(/\r?\n/);
    return all.slice(-lines).join('\n');
  } catch {
    return '(no log yet)';
  }
}

// ---------- opt-in anonymous install count (OFF by default) ----------
// When — and only when — the user turns it on in Settings, TaskPilot sends
//   { id: <random UUID generated on this PC>, version: "x.y.z" }
// once per version to the counter below. Turning it off deletes the id for good.
export const TELEMETRY_URL = 'https://taskpilot-installs.emranhossain-it.workers.dev'; // telemetry-worker/ (Cloudflare Worker + D1)

export function telemetryStatus(cfg = loadConfig()) {
  return {
    enabled: Boolean(cfg.telemetry),
    endpoint: Boolean(TELEMETRY_URL),
    statsUrl: TELEMETRY_URL ? TELEMETRY_URL.replace(/\/$/, '') + '/stats' : null,
    sentVersion: cfg.telemetrySentVersion || null,
  };
}

export function setTelemetry(on, { load = loadConfig, save = saveConfig } = {}) {
  const cfg = load();
  cfg.telemetry = Boolean(on);
  if (!cfg.telemetry) { cfg.telemetryId = ''; cfg.telemetrySentVersion = ''; } // forget this install completely
  save(cfg);
  return telemetryStatus(cfg);
}

/** Never throws. Sends nothing unless the user opted in and an endpoint is configured. */
export async function sendInstallPing({ fetchImpl = fetch, url = TELEMETRY_URL, load = loadConfig, save = saveConfig } = {}) {
  let cfg = load();
  if (!cfg.telemetry) return { sent: false, reason: 'off' };
  if (!url) return { sent: false, reason: 'no-endpoint' };
  const version = appVersion();
  if (!cfg.telemetryId) { cfg.telemetryId = crypto.randomUUID(); save(cfg); }
  if (cfg.telemetrySentVersion === version) return { sent: false, reason: 'already-sent' };
  try {
    const res = await fetchImpl(url.replace(/\/$/, '') + '/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: cfg.telemetryId, version }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { sent: false, reason: `HTTP ${res.status}` };
    cfg = load(); // re-read: settings may have changed while the request was in flight
    if (!cfg.telemetry) return { sent: false, reason: 'turned-off-meanwhile' };
    cfg.telemetrySentVersion = version;
    save(cfg);
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: e.message };
  }
}

/** Environment summary + recent log lines, already redacted. The user still reviews it. */
export function diagnostics({ cfg = {}, driver = null, extension = null } = {}) {
  const env = [
    `TaskPilot: ${appVersion()}`,
    `OS: ${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    `Node.js: ${process.version}`,
    `Provider: ${cfg.provider || 'manual'}${cfg.model ? ` · ${cfg.model}` : ''}`,
    `Cycle mode: ${cfg.cycleMode || 'manual'}`,
    `Desktop driver: ${driver ? (driver.up ? (driver.inputOk === false ? 'running, desktop locked/minimized' : 'running') : 'not running') : 'unknown'}`,
    `Browser extension: ${extension ? (extension.connected ? 'connected' : 'offline') : 'unknown'}`,
  ].join('\n');
  return { environment: redact(env), logs: redact(logTail(40)) };
}
