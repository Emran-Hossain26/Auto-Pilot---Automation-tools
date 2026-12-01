// Unit tests — support helpers: version compare, redaction for public bug reports,
// update check against a fake GitHub API (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-support-'));
process.env.TASKPILOT_DATA_DIR = tmp;
const S = await import('../lib/support.js');

test('compareVersions handles v-prefix, missing parts and ordering', () => {
  assert.equal(S.compareVersions('2.1.0', '2.0.9'), 1);
  assert.equal(S.compareVersions('v2.0', '2.0.0'), 0);
  assert.equal(S.compareVersions('2.0.0', '10.0.0'), -1);
  assert.equal(S.compareVersions('2.0.1-beta', '2.0.0'), 1);
});

test('redact removes keys, tokens, e-mails, user names and the home dir', () => {
  const home = os.homedir();
  // fake key shapes are assembled at runtime so secret scanners never see a literal "key" in the repo
  const fake = (prefix) => prefix + 'abcdefghijklmnop1234567890';
  const raw = [
    'key ' + fake('AI' + 'zaSyA'),
    'vertex ' + fake('AQ' + '.Ab8RN6'),
    'openai ' + fake('sk' + '-proj-'),
    'gh ' + fake('gh' + 'p_'),
    'url https://x.test/a?key=SECRET123&b=1',
    'mail someone.name@example.com',
    'path C:\\Users\\Emran\\Desktop\\x.txt',
    `home ${home}\\AppData`,
    'auth Bearer abcdefghijklmnopqrstuvwxyz',
  ].join('\n');
  const out = S.redact(raw);
  for (const secret of ['AIzaSyA', 'AQ.Ab8', 'sk-proj', 'ghp_', 'SECRET123', 'someone.name', '\\Emran\\', 'abcdefghijklmnopqrstuvwxyz']) {
    assert.ok(!out.includes(secret), `leaked: ${secret}\n${out}`);
  }
  assert.match(out, /\[redacted-key\]/);
  assert.match(out, /\[email\]/);
  assert.match(out, /C:\\Users\\<user>/);
});

test('diagnostics are redacted and never include config secrets', () => {
  fs.writeFileSync(path.join(tmp, 'log.txt'), 'line one\ntoken ' + 'sk' + '-abcdefghijklmnop1234 used by bob@corp.com\n');
  const d = S.diagnostics({ cfg: { provider: 'gemini', model: 'gemini-2.5-pro', apiKeyEnv: 'GEMINI_API_KEY' }, driver: { up: true, inputOk: false }, extension: { connected: true } });
  assert.match(d.environment, /Provider: gemini · gemini-2\.5-pro/);
  assert.match(d.environment, /desktop locked\/minimized/);
  assert.doesNotMatch(d.logs, /sk-abcdef|bob@corp/);
});

test('update check: newer release, no releases, network failure (never throws)', async () => {
  const fake = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  S.resetUpdateCache();
  let r = await S.checkForUpdate({ force: true, fetchImpl: fake(200, { tag_name: 'v99.0.0', html_url: 'https://example.test/rel' }) });
  assert.equal(r.updateAvailable, true);
  assert.equal(r.latest, '99.0.0');
  r = await S.checkForUpdate({ force: true, fetchImpl: fake(200, { tag_name: 'v0.0.1' }) });
  assert.equal(r.updateAvailable, false);
  r = await S.checkForUpdate({ force: true, fetchImpl: fake(404, {}) });
  assert.equal(r.ok, true);
  assert.equal(r.latest, null);
  r = await S.checkForUpdate({ force: true, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(r.ok, false);
  assert.match(r.error, /offline/);
  // cached result is reused without calling fetch again
  const again = await S.checkForUpdate({ fetchImpl: async () => { throw new Error('should not be called'); } });
  assert.equal(again.cached, true);
});
