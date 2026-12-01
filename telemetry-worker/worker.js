// TaskPilot — opt-in anonymous install counter (Cloudflare Worker + D1).
//
// What a TaskPilot install sends (ONLY if the user turned the toggle on):
//   POST /ping  { "id": "<random UUID made on that PC>", "version": "2.0.0" }
// Nothing else: no IP is stored, no names, no settings, no prompts, no logs.
//
//   GET /stats  → public totals (all installs, by version, new installs per day)
//   GET /badge  → shields.io endpoint JSON for the README badge
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra } });
}

async function totals(db) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM installs').first('n')) || 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (url.pathname === '/ping' && request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 512) return json({ ok: false, error: 'too large' }, 413);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'invalid JSON' }, 400); }
      const id = String(body?.id || '');
      const version = String(body?.version || '');
      if (!UUID.test(id) || !VERSION.test(version)) return json({ ok: false, error: 'invalid id or version' }, 400);
      const day = new Date().toISOString().slice(0, 10);
      await env.DB.prepare(
        `INSERT INTO installs (id, first_day, first_version, last_version, last_day)
         VALUES (?1, ?2, ?3, ?3, ?2)
         ON CONFLICT(id) DO UPDATE SET last_version = excluded.last_version, last_day = excluded.last_day`,
      ).bind(id.toLowerCase(), day, version).run();
      return json({ ok: true });
    }

    if (url.pathname === '/stats' && request.method === 'GET') {
      const [total, byVersion, perDay] = await Promise.all([
        totals(env.DB),
        env.DB.prepare('SELECT last_version AS version, COUNT(*) AS installs FROM installs GROUP BY last_version ORDER BY installs DESC LIMIT 20').all(),
        env.DB.prepare("SELECT first_day AS day, COUNT(*) AS installs FROM installs WHERE first_day >= date('now', '-30 day') GROUP BY first_day ORDER BY first_day").all(),
      ]);
      return json({ ok: true, total, byVersion: byVersion.results, newPerDay: perDay.results }, 200, { 'cache-control': 'public, max-age=300' });
    }

    if (url.pathname === '/badge' && request.method === 'GET') {
      const total = await totals(env.DB);
      return json({ schemaVersion: 1, label: 'opt-in installs', message: String(total), color: '6a7bff' }, 200, { 'cache-control': 'public, max-age=3600' });
    }

    return json({ ok: true, service: 'taskpilot-installs', endpoints: ['POST /ping', 'GET /stats', 'GET /badge'] });
  },
};
