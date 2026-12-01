// Unit tests — Command Bridge: endpoints, browser lane, desktop driver results, routes,
// stop word / max hops / echo guard, per-endpoint calibration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskpilot-bridge-'));
process.env.TASKPILOT_DATA_DIR = tmp; // must be set BEFORE importing config

const B = await import('../lib/bridge.js');

test('endpoints validate and get unique ids', () => {
  assert.throws(() => B.saveEndpoint({ kind: 'browser', name: 'X' }), /URL match/);
  assert.throws(() => B.saveEndpoint({ kind: 'desktop', name: 'Y' }), /window title/);
  const g = B.saveEndpoint({ kind: 'browser', name: 'Gemini', urlMatch: 'gemini.google.com' });
  const g2 = B.saveEndpoint({ kind: 'browser', name: 'Gemini', urlMatch: 'gemini.google.com/app' });
  assert.equal(g.id, 'gemini');
  assert.equal(g2.id, 'gemini-2');
  B.removeEndpoint('gemini-2');
  const z = B.saveEndpoint({ kind: 'desktop', name: 'ZCode', windowTitle: 'ZCode', reply: 'read' });
  assert.equal(z.reply, 'read');
  assert.equal(z.input, null);
});

test('per-endpoint calibration keeps input and output separate', () => {
  B.saveEndpointCalibration('zcode', 'input', { x: 10, y: 20, windowTitle: 'ZCode' });
  const ep = B.saveEndpointCalibration('zcode', 'output', { x: 300, y: 400, windowTitle: 'ZCode' });
  assert.deepEqual([ep.input.x, ep.input.y, ep.output.x, ep.output.y], [10, 20, 300, 400]);
});

test('browser lane: extension pulls, reports, reply is forwarded by a route', () => {
  B.saveRoute({ from: 'gemini', to: 'zcode', template: 'Do this:\n{{reply}}', maxHops: 3 });
  const c = B.sendCommand({ to: 'gemini', text: 'Plan a calculator' });
  assert.equal(c.status, 'queued');
  const pulled = B.nextBrowserCommand({});
  assert.equal(pulled.id, c.id);
  assert.equal(pulled.urlMatch, 'gemini.google.com');
  assert.equal(B.nextBrowserCommand({}), null, 'one in-flight command per browser endpoint');
  B.browserResult({ id: c.id, ok: true, text: 'Step 1: create calc.js with add()' });
  const s = B.loadBridge();
  const done = s.commands.find((x) => x.id === c.id);
  assert.equal(done.status, 'done');
  const fwd = s.commands.find((x) => x.chainId === c.chainId && x.to === 'zcode');
  assert.ok(fwd, 'route created a desktop command');
  assert.equal(fwd.text, 'Do this:\nStep 1: create calc.js with add()');
  assert.equal(fwd.hop, 1);
});

test('desktop lane: baseline → type → stable read gives only the new text', () => {
  const s = B.loadBridge();
  const c = s.commands.find((x) => x.to === 'zcode' && x.status === 'queued');
  // simulate the executor stages directly
  c.status = 'sending'; c.stage = 'baseline';
  fs.writeFileSync(path.join(tmp, 'bridge.json'), JSON.stringify(s));
  B.driverResult({ jobId: `${c.id}:baseline`, ok: true, text: 'old chat history' });
  let cur = B.loadBridge().commands.find((x) => x.id === c.id);
  assert.equal(cur.stage, 'type-pending');
  cur.stage = 'type';
  const s2 = B.loadBridge(); Object.assign(s2.commands.find((x) => x.id === c.id), cur);
  fs.writeFileSync(path.join(tmp, 'bridge.json'), JSON.stringify(s2));
  B.driverResult({ jobId: `${c.id}:type`, ok: true });
  cur = B.loadBridge().commands.find((x) => x.id === c.id);
  assert.equal(cur.status, 'waiting-reply');
  // first read: still changing
  const s3 = B.loadBridge(); s3.commands.find((x) => x.id === c.id).stage = 'read';
  fs.writeFileSync(path.join(tmp, 'bridge.json'), JSON.stringify(s3));
  B.driverResult({ jobId: `${c.id}:read`, ok: true, text: 'old chat history\nWorking on it' });
  const s4 = B.loadBridge(); s4.commands.find((x) => x.id === c.id).stage = 'read';
  fs.writeFileSync(path.join(tmp, 'bridge.json'), JSON.stringify(s4));
  B.driverResult({ jobId: `${c.id}:read`, ok: true, text: 'old chat history\nWorking on it' });
  cur = B.loadBridge().commands.find((x) => x.id === c.id);
  assert.equal(cur.status, 'done');
  assert.equal(cur.reply, 'Working on it');
});

test('stop word ends a chain; echo guard stops ping-pong', () => {
  B.saveRoute({ from: 'zcode', to: 'gemini', template: '{{reply}}' });
  const c = B.sendCommand({ to: 'gemini', text: 'go' });
  B.nextBrowserCommand({});
  B.browserResult({ id: c.id, ok: true, text: 'All finished.\nDONE' });
  const s = B.loadBridge();
  assert.equal(s.commands.filter((x) => x.chainId === c.chainId).length, 1, 'DONE → not forwarded');
  assert.match(s.commands.find((x) => x.id === c.id).log.map((l) => l.msg).join('\n'), /stop word/);
});

test('diffNewText strips the echoed command and old content', () => {
  assert.equal(B.diffNewText('A\nB', 'A\nB\nhello\nanswer here', 'hello'), 'answer here');
  assert.equal(B.diffNewText('', 'fresh'), 'fresh');
});

test('capture (read only) is desktop-only and cancel works', () => {
  assert.throws(() => B.sendCommand({ to: 'gemini', readOnly: true }), /desktop/);
  const c = B.sendCommand({ to: 'zcode', readOnly: true, forwardTo: 'gemini' });
  assert.equal(c.readOnly, true);
  assert.equal(B.cancelCommand(c.id).status, 'cancelled');
  assert.throws(() => B.sendCommand({ to: 'zcode', text: 'x', forwardTo: 'zcode' }), /same endpoint/);
});
