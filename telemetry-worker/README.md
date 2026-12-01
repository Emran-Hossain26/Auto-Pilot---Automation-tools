# TaskPilot install counter

A tiny Cloudflare Worker + D1 database that counts **opt-in, anonymous** TaskPilot installs.

- Live: <https://taskpilot-installs.emranhossain-it.workers.dev>
- Public totals: [`/stats`](https://taskpilot-installs.emranhossain-it.workers.dev/stats) · README badge: [`/badge`](https://taskpilot-installs.emranhossain-it.workers.dev/badge)

## What it receives

Only when a user turns on *Settings → About & support → Share an anonymous install count*:

```json
POST /ping   { "id": "<random UUID made on that PC>", "version": "2.0.0" }
```

It stores the id, the first/last version and the first/last day. **No IP addresses, names, settings, prompts or logs** are stored, and request logging (observability) is disabled in `wrangler.toml`. Turning the setting off deletes the id on the user's PC, so that install can never be linked again.

## Deploy your own (fork)

```bash
npx wrangler login
npx wrangler d1 create taskpilot-installs          # copy the database_id into wrangler.toml
npx wrangler d1 execute taskpilot-installs --remote --file=schema.sql
npx wrangler deploy
```

Then set `TELEMETRY_URL` in `lib/support.js` to your Worker URL. Free plan limits (100k requests/day, D1 100k writes/day) are far above what a counter needs.
