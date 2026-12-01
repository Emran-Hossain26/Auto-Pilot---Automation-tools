// Unit tests — opt-in anonymous install count: off by default, nothing sent without
// opt-in, exactly { id, version } once per version, opt-out deletes the id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-telemetry-'));
process.env.TASKPILOT_DATA_DIR = tmp;
const { DEFAULT_CONFIG } = await import('../lib/config.js');
const S = await import('../lib/support.js');

// in-memory config store (never touches the real config.json)
function store(initial = {}) {
  let cfg = { ...DEFAULT_CONFIG, ...initial };
  return { load: () => ({ ...cfg }), save: (c) => { cfg = { ...c }; }, peek: () => cfg };
}
function recorder(status = 200) {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: status < 300, status }; };
  return { calls, fetchImpl };
}

test('off by default: nothing is sent and no id is created', async () => {
  assert.equal(DEFAULT_CONFIG.telemetry, false);
  const st = store();
  const rec = recorder();
  const r = await S.sendInstallPing({ fetchImpl: rec.fetchImpl, url: 'https://counter.test', load: st.load, save: st.save });
  assert.deepEqual(r, { sent: false, reason: 'off' });
  assert.equal(rec.calls.length, 0);
  assert.equal(st.peek().telemetryId, '');
});

test('opted in: sends only { id, version }, once per version', async () => {
  const st = store({ telemetry: true });
  const rec = recorder();
  const opts = { fetchImpl: rec.fetchImpl, url: 'https://counter.test/', load: st.load, save: st.save };
  const first = await S.sendInstallPing(opts);
  assert.equal(first.sent, true);
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].url, 'https://counter.test/ping');
  assert.deepEqual(Object.keys(rec.calls[0].body).sort(), ['id', 'version']);
  assert.match(rec.calls[0].body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(rec.calls[0].body.version, S.appVersion());
  const second = await S.sendInstallPing(opts);
  assert.deepEqual(second, { sent: false, reason: 'already-sent' });
  assert.equal(rec.calls.length, 1, 'same version is never counted twice');
});

test('no endpoint configured: nothing is sent even when opted in', async () => {
  const st = store({ telemetry: true });
  const rec = recorder();
  const r = await S.sendInstallPing({ fetchImpl: rec.fetchImpl, url: '', load: st.load, save: st.save });
  assert.equal(r.reason, 'no-endpoint');
  assert.equal(rec.calls.length, 0);
});

test('failed ping is not marked as sent; network errors never throw', async () => {
  const st = store({ telemetry: true });
  const bad = await S.sendInstallPing({ fetchImpl: recorder(500).fetchImpl, url: 'https://counter.test', load: st.load, save: st.save });
  assert.equal(bad.sent, false);
  assert.equal(st.peek().telemetrySentVersion, '');
  const offline = await S.sendInstallPing({ fetchImpl: async () => { throw new Error('offline'); }, url: 'https://counter.test', load: st.load, save: st.save });
  assert.equal(offline.sent, false);
  assert.match(offline.reason, /offline/);
});

test('opting out deletes the id and the sent marker', () => {
  const st = store({ telemetry: true, telemetryId: '11111111-1111-4111-8111-111111111111', telemetrySentVersion: '2.0.0' });
  const status = S.setTelemetry(false, { load: st.load, save: st.save });
  assert.equal(status.enabled, false);
  assert.equal(st.peek().telemetryId, '');
  assert.equal(st.peek().telemetrySentVersion, '');
});
