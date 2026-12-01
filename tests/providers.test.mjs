// Unit tests — provider helpers: Vertex express detection, local (no-key) endpoints,
// manual-mode test, and that ?key= secrets never leak into error messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVertexExpress, isLocalEndpoint, testProvider, assertProviderReady, getProvider } from '../lib/providers.js';

test('Vertex express keys (AQ.) are routed to aiplatform, AI Studio keys are not', () => {
  assert.equal(isVertexExpress({ apiKey: 'AQ.abc' }), true);
  assert.equal(isVertexExpress({ apiKey: 'AIzaSyabc' }), false);
  assert.equal(isVertexExpress({ apiKey: 'AQ.abc', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }), false, 'explicit base URL wins');
  assert.equal(isVertexExpress({ baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google' }), true);
});

test('local OpenAI-compatible servers need no key', () => {
  assert.equal(isLocalEndpoint({ baseUrl: 'http://127.0.0.1:11434/v1' }), true);
  assert.equal(isLocalEndpoint({ baseUrl: 'http://localhost:1234/v1' }), true);
  assert.equal(isLocalEndpoint({ baseUrl: 'https://api.openai.com/v1' }), false);
  assert.doesNotThrow(() => assertProviderReady({ provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyEnv: 'NO_SUCH_KEY_ENV_X' }));
  assert.throws(() => assertProviderReady({ provider: 'openai-compatible', model: 'gpt', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'NO_SUCH_KEY_ENV_X' }), /API key not found/);
});

test('testProvider: manual ok, remote without key refused before any network call', async () => {
  assert.deepEqual((await testProvider({ provider: 'manual' })).models, []);
  await assert.rejects(testProvider({ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }), /No API key/);
});

test('a ?key= secret is redacted from network errors', async () => {
  // unroutable port → network error whose message includes the URL
  await assert.rejects(
    getProvider({ provider: 'gemini' }).send({ system: 's', history: [{ role: 'user', text: 'x' }], baseUrl: 'http://127.0.0.1:9/aiplatform.googleapis.com', model: 'm', apiKey: 'AQ.SECRET123' }),
    (e) => { assert.doesNotMatch(e.message, /SECRET123/); return true; },
  );
});
