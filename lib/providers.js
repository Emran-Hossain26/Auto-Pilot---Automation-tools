// TaskPilot — প্রোভাইডার অ্যাডাপ্টার: যেকোনো API আর যেকোনো মডেল
// সাপোর্ট: gemini | openai-compatible (OpenAI/DeepSeek/Groq/OpenRouter/Ollama...) | anthropic | manual
import { getApiKey } from './config.js';

async function httpJson(url, options = {}) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(120000) });
  } catch (err) {
    // never leak a ?key= secret into logs / the dashboard
    throw new Error(`Network error (${String(url).replace(/([?&]key=)[^&]+/i, '$1***')}): ${err.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`API response is not JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || text.slice(0, 300);
    throw new Error(`API error (HTTP ${res.status}): ${msg}`);
  }
  return data;
}

// Google issues two kinds of Gemini keys:
//   AIza…  → Google AI Studio key  → generativelanguage.googleapis.com (x-goog-api-key header)
//   AQ.…   → Vertex AI express key → aiplatform.googleapis.com (?key= query param)
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google';
const GEMINI_FALLBACK_MODELS = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
export function isVertexExpress({ baseUrl = '', apiKey = '' }) {
  return /aiplatform\.googleapis\.com/i.test(baseUrl) || (!baseUrl && String(apiKey).startsWith('AQ.'));
}

const gemini = {
  label: 'Google Gemini',
  async send({ system, history, baseUrl, model, apiKey }) {
    const vertex = isVertexExpress({ baseUrl, apiKey });
    const base = (baseUrl || (vertex ? VERTEX_EXPRESS_BASE : 'https://generativelanguage.googleapis.com/v1beta')).replace(/\/$/, '');
    const url = `${base}/models/${model}:generateContent${vertex ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: history.map((h) => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.text }],
      })),
      generationConfig: { temperature: 0.4, maxOutputTokens: 8192 },
    };
    const data = await httpJson(url, {
      method: 'POST',
      headers: vertex ? { 'content-type': 'application/json' } : { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('');
    if (!text) {
      throw new Error(`Gemini returned an empty response: ${JSON.stringify(data).slice(0, 300)}`);
    }
    return text;
  },
  async listModels({ baseUrl, apiKey }) {
    if (isVertexExpress({ baseUrl, apiKey })) {
      // express-mode keys cannot list the model catalog — offer the current Gemini line-up
      return GEMINI_FALLBACK_MODELS;
    }
    const base = baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
    const data = await httpJson(`${base}/models`, { headers: { 'x-goog-api-key': apiKey } });
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''));
  },
};

const openai = {
  label: 'OpenAI-compatible (OpenAI / DeepSeek / Groq / OpenRouter / Ollama ...)',
  async send({ system, history, baseUrl, model, apiKey }) {
    const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const messages = [
      { role: 'system', content: system },
      ...history.map((h) => ({ role: h.role, content: h.text })),
    ];
    const data = await httpJson(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.4 }),
    });
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new Error(`Empty response: ${JSON.stringify(data).slice(0, 300)}`);
    return text;
  },
  async listModels({ baseUrl, apiKey }) {
    const base = (baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    const data = await httpJson(`${base}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
    return (data.data || []).map((m) => m.id).filter(Boolean);
  },
};

const anthropic = {
  label: 'Anthropic Claude',
  async send({ system, history, baseUrl, model, apiKey }) {
    const base = (baseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '');
    const body = {
      model,
      max_tokens: 8192,
      system,
      messages: history.map((h) => ({
        role: h.role === 'assistant' ? 'assistant' : 'user',
        content: h.text,
      })),
    };
    const data = await httpJson(`${base}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });
    const text = (data?.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    if (!text) throw new Error(`Empty response: ${JSON.stringify(data).slice(0, 300)}`);
    return text;
  },
  async listModels({ baseUrl, apiKey }) {
    const base = (baseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '');
    const data = await httpJson(`${base}/models?limit=100`, {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    });
    return (data.data || []).map((m) => m.id).filter(Boolean);
  },
};

const manual = {
  label: 'Manual mode (no API)',
  async send() {
    throw new Error(
      'Provider is "manual" — automatic API calls are not available.\n' +
      '  In manual mode: paste the architect reply in Dashboard → Architect tab,\n' +
      '  or run: node taskpilot.mjs capture --source architect'
    );
  },
  async listModels() {
    return [];
  },
};

const REGISTRY = {
  gemini,
  'openai-compatible': openai,
  anthropic,
  manual,
};

export function getProvider(cfg) {
  const p = REGISTRY[cfg.provider];
  if (!p) {
    throw new Error(
      `Unknown provider: "${cfg.provider}" — must be one of: manual | gemini | openai-compatible | anthropic`
    );
  }
  return p;
}

/** Local OpenAI-compatible servers (Ollama, LM Studio …) need no API key. */
export function isLocalEndpoint(cfg) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(String(cfg.baseUrl || '') + '/');
}

/**
 * Test a provider configuration WITHOUT saving it (Settings → Test).
 * Lists models; when a model is given, also sends a tiny prompt to prove it answers.
 */
export async function testProvider({ provider, baseUrl = '', model = '', apiKey = '' }) {
  const p = getProvider({ provider });
  if (provider === 'manual') return { ok: true, models: [], note: 'Manual mode — no API needed.' };
  if (!apiKey && !isLocalEndpoint({ baseUrl })) throw new Error('No API key — paste one (or save it first).');
  const out = { ok: true, models: [], modelOk: null, reply: null, modelError: null };
  out.models = (await p.listModels({ baseUrl, apiKey })).sort();
  // Vertex express keys cannot list models → the list is a built-in suggestion, not proof the key works
  out.verified = !(provider === 'gemini' && isVertexExpress({ baseUrl, apiKey }));
  if (model) {
    try {
      const reply = await p.send({ system: 'You are a connectivity test. Reply with exactly: OK', history: [{ role: 'user', text: 'Reply with OK' }], baseUrl, model, apiKey });
      out.modelOk = true;
      out.reply = String(reply).trim().slice(0, 120);
    } catch (e) {
      out.modelOk = false;
      out.modelError = e.message;
    }
  }
  return out;
}

export function assertProviderReady(cfg) {
  if (cfg.provider === 'manual') return;
  if (!cfg.model) {
    throw new Error(`"model" is empty — e.g. "gemini-2.5-pro". Run \`taskpilot models\` or Dashboard → Settings → List models.`);
  }
  const key = getApiKey(cfg);
  if (!key && !isLocalEndpoint(cfg)) {
    const name = cfg.apiKeyEnv || (cfg.provider === 'gemini' ? 'GEMINI_API_KEY' : cfg.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
    throw new Error(
      `API key not found — put it in the tool's .env file: ${name}=your-key\n` +
      `  (or Dashboard → Settings → API key). Never paste keys into chats or screenshots.`
    );
  }
}

export function providerLabel(cfg) {
  return REGISTRY[cfg.provider]?.label || cfg.provider;
}
