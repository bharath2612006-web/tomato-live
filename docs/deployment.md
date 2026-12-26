# Deployment

> Live since 26 December 2026 at https://tomato-live-app.duckdns.org: one AWS server (2 vCPU, 4 GB) in Sydney runs the
> Compose stack with OSRM, behind Caddy for HTTPS. `/api`, `/docs` and `/health` on that address go to the API, everything
> else to the website.

## Local (verified)

```bash
cp .env.example .env
pnpm install
pnpm setup          # starts PostgreSQL+PostGIS and Redis in Docker, migrates, seeds demo data
pnpm dev            # API :4100, worker, sim runner, web :3200
```

Or run the whole stack in containers:

```bash
docker compose --profile app up --build    # postgres, redis, migrate (+seed), api, worker, simrunner, web
```

Images: `infrastructure/docker/server.Dockerfile` (one image; the entry point picks
`dist/api.js`, `dist/worker.js`, `dist/simrunner.js` or `dist/migrate.js`) and
`infrastructure/docker/web.Dockerfile` (Next.js standalone). Configuration for compose is
`.env.docker`, which holds local-only dev secrets.

## What production needs

| Need | Why |
| --- | --- |
| Long-running Node processes for the API **and** the worker | BullMQ consumers, the outbox relay and the 1 s sweeper are persistent. **Serverless functions are not suitable.** |
| PostgreSQL 15+ with **PostGIS** | KNN dispatch, geography types |
| Redis 7 (`noeviction`, AOF on) | Queues and replay streams must not be evicted |
| HTTP/1.1 keep-alive, idle timeout ≥ 60 s, no response buffering | SSE (`X-Accel-Buffering: no` is sent) |
| HTTPS | Tokens travel in headers |

Suitable platforms: Render, Railway or Fly.io (web service + background worker + managed
Postgres with PostGIS + Redis), or a single VM running `docker compose`. The frontend can go
on the same platform or on Vercel. It only needs `NEXT_PUBLIC_API_URL` at build time.

## Environment (production)

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `HOST` / `PORT` | `0.0.0.0` / platform port |
| `DATABASE_URL`, `REDIS_URL` | managed instances |
| `PUBLIC_API_URL` | the API's public HTTPS address. It also tells the app that it is not running locally. |
| `JWT_SECRET` | `openssl rand -hex 32`. Startup fails on every secret published in this repository, including the one in `.env.docker`, as soon as `PUBLIC_API_URL` is not local. Never reuse `.env.docker` on a server. |
| `CORS_ORIGINS` | the frontend origin |
| `TRUST_PROXY` | the number of proxies in front, usually `1`. Left at `false`, all clients share one address for the per-IP limits; startup warns about it. |
| `ENABLE_EVAL_ENDPOINTS` | **`true`** for the evaluation deployment |
| `WEBHOOK_SECRET` | **`whsec_aiopen_r2_test`** for the evaluation deployment |
| `ADMIN_PASSWORD` | a private value, set before the first migrate/seed. Left empty, the admin has the published demo password |
| `MOCK_PAYMENTS_ENABLED`, `ENABLE_DEMO_FEATURES` | `true` only on the evaluation/demo deployment |
| `SSE_MAX_CONNECTIONS`, `SSE_MAX_PER_USER` | open live streams per API process (10,000 in total, 500 per account) |
| `COOKIE_SECURE` | `true` (HTTPS) |
| `COOKIE_SAMESITE` | `Lax` when web and API share a site; `None` when they are on different sites. Prefer one parent domain (`app.example.com`, `api.example.com`): some browsers block third-party cookies, and people would then be signed out after 15 minutes |
| `OSRM_URL` | optional; without it distances are labelled estimates |
| `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_DAILY_LIMIT` | optional; without them, support uses the deterministic grounded mode |
| `GOOGLE_CLIENT_ID` | optional; turns on "Continue with Google" (see below) |
| `METRICS_TOKEN` | protects `/metrics`; startup warns when it is empty on a public address |

Startup checks all of this and stops with a message that names the variable. With evaluation and demo
features both off, it is a real production system, and these are refused as well: a missing `DATABASE_URL` or
`REDIS_URL`, the evaluation webhook secret, mock payments, cookies without `Secure`, and a local or `*` origin.

## Checklist for the evaluation deployment

On one server with Docker, behind an HTTPS proxy. On a platform (Render, Railway, Fly.io), the commands in
step 3 become the start commands of three services that use the same image.

1. **Configuration.** Create `production.env` on the server from `.env.example`, never in the repository.
   Set every row of the table above, and check that the two evaluation values are exact:

   ```bash
   grep -E '^(ENABLE_EVAL_ENDPOINTS|PUBLIC_API_URL|CORS_ORIGINS|TRUST_PROXY|COOKIE_SECURE)=' production.env
   ```

2. **Images.** The web app's API address is fixed when it is built:

   ```bash
   docker build -f infrastructure/docker/server.Dockerfile -t tomato-server .
   docker build -f infrastructure/docker/web.Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://api.example.com -t tomato-web .
   ```

3. **Database, then processes.** Migrations are safe to repeat, and only one runner at a time does the work.
   The database user must be allowed to `create extension postgis` (or have it created beforehand).

   ```bash
   docker run --rm --env-file production.env tomato-server node dist/migrate.js --seed
   docker run -d --name api       --env-file production.env --restart unless-stopped --stop-timeout 15 -p 127.0.0.1:4100:4100 tomato-server node dist/api.js
   docker run -d --name worker    --env-file production.env --restart unless-stopped --stop-timeout 20 tomato-server node dist/worker.js
   docker run -d --name simrunner --env-file production.env --restart unless-stopped tomato-server node dist/simrunner.js
   docker run -d --name web       --restart unless-stopped -p 127.0.0.1:3200:3000 tomato-web
   ```

   The simulation runner is only needed for the Simulation page.
4. **Proxy.** Forward HTTPS to port 4100 (API) and 3200 (web). For `/api/orders/*/track` and `/api/*/stream`: HTTP/1.1,
   no buffering, read timeout of at least 60 s (heartbeats come every 15 s). In nginx:
   `proxy_http_version 1.1; proxy_buffering off; proxy_read_timeout 1h; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
5. **Check it.** The health page must say `"status":"ok"` (`degraded` means that no worker is running). Then run the smoke
   test: the evaluator's whole workflow in 25 steps, from actors to delivery, with its own synthetic riders and order.

   ```bash
   curl -s https://api.example.com/health
   SMOKE_ADMIN_EMAIL=admin@demo.tomato.live SMOKE_ADMIN_PASSWORD=… node scripts/smoke-test.mjs https://api.example.com --allow api.example.com
   ```

   It has no default address, asks for a public host to be named twice, and stops if evaluation endpoints are off.
6. **Rate limits.** From two different networks, `X-Forwarded-For` must lead to separate limits. If `TRUST_PROXY` is too
   low, everybody shares one; if it is too high, clients can choose their own address.

7. **Is the repository eligible?** The brief asks for a public repository that was created after the brief was unlocked.
   Nothing in the code can prove that: compare the creation time that GitHub reports with the unlock time in the
   original brief. Commit dates are not evidence, because they come from the author's computer.

   ```bash
   curl -s https://api.github.com/repos/bharath2612006-web/tomato-live | grep -E '"(created_at|private)"'
   ```

**New version:** build, run the migration step, then replace the worker and the API. Migrations only add things, so
the old version keeps working in between. Open live streams reconnect by themselves and get what they missed.
Migration 008 builds four indexes and blocks writes to those tables while it does (about 0.3 s for 200,000 orders).

**Back to the previous version:** start the previous image. No migration has to be undone.

## Health, monitoring and logs

`/health/live` answers as long as the process runs (restart if it doesn't). `/health/ready` needs PostgreSQL and Redis
(send no traffic if it fails, but don't restart). Logs are JSON lines on standard output with `request_id`; tokens,
passwords and signatures are left out. Worth an alert, from `/metrics`:

| Metric | Alert when |
| --- | --- |
| `tomato_outbox_events{state="failed"}` | above 0: an administrator has to look |
| `tomato_outbox_events{state="waiting"}` | growing for a minute: no worker, or Redis is unavailable |
| `tomato_shed_requests_total` | rising: the API turns requests away |
| `tomato_rate_limit_fallback_total` | rising: Redis doesn't answer |

The System page (`/ops/system`) shows the same, plus the correctness checks over all orders.

## Recovery

PostgreSQL holds everything that must not be lost. Redis holds queues, live messages and counters, all of which
are rebuilt.

| What happened | What the system does | What you do |
| --- | --- | --- |
| Worker crashed | Another copy, or the restarted one, continues. Its database transaction rolled back, and overdue offers and waiting orders are found within a second or two of its start. An order it was dispatching at that very moment can wait up to 60 s. | Nothing |
| API crashed | Clients retry; an `Idempotency-Key` makes repeating an order safe. | Nothing |
| Redis restarted or lost its data | Events wait in the `outbox` table and are published afterwards. The worker finds waiting orders in PostgreSQL. | Nothing |
| PostgreSQL restarted | Requests get 503 until it is back; processes reconnect, and waiting orders are queued again, also those whose job used up its attempts. | Nothing |
| An event failed ten times | It is parked, and later events of that order wait behind it. | Read the reason on the System page, fix it, press **Publish them again** |
| PostgreSQL restored from a backup | Queues and live messages in Redis are newer than the database. | Stop API and worker, `redis-cli FLUSHDB`, start them again |
| Lost or leaked `JWT_SECRET` | | Set a new one and restart: everybody signs in again |

Tried on 24 December 2026 with the Compose stack while requests were running: after a PostgreSQL restart one request got
503 and the API answered again within 0.5 s; after the API process ended, Docker had it back in 0.9 s, and the worker
came back as well. A worker crash and a Redis outage in the middle of a simulation are in
[performance-results.md](performance-results.md#failures-during-a-run).

Back up PostgreSQL daily (`pg_dump -Fc`), or use the provider's point-in-time recovery, and try a restore once.

## More than one instance

The API and worker can run as several copies behind any balancer; no sticky sessions are needed.
Set `DATABASE_POOL_MAX` so that all processes together stay below PostgreSQL's connection limit
(each process also opens up to 4 connections for location writes). The balancer must not buffer
SSE, and should retry another copy when one refuses the connection.
`docker-compose.multi.yml` is a working local example.

## Road routing (optional)

`pnpm routing:setup` downloads the Bengaluru roads from OpenStreetMap and builds the OSRM graph;
`pnpm routing:up` starts the service. For another city, set `ROUTING_BBOX`. The data is
© OpenStreetMap contributors (ODbL), and the attribution on the maps must stay visible.

## Google sign-in (optional)

Needs a web client ID from Google. It is public; the client secret is not used and must not be copied here.

1. In [Google Cloud Console](https://console.cloud.google.com/auth/clients), pick or create a project and fill in
   the consent screen (app name, support email, audience "External").
2. Create a client of type **Web application**. Under **Authorized JavaScript origins** add
   `http://localhost` and `http://localhost:3200`, and for a deployment its web address, such as `https://app.example.com`.
   Redirect URIs stay empty.
3. Set `GOOGLE_CLIENT_ID` to the client ID and restart the API. The web app needs no rebuild: it asks the API.
4. While the consent screen is in "Testing", only the listed test users can sign in. Publish it to let anyone in.

The page loads Google's script from `accounts.google.com`, and the API fetches Google's public keys from
`www.googleapis.com`. If a Content Security Policy is added later, it has to allow the first.

## Security implications of the evaluation configuration

`ENABLE_EVAL_ENDPOINTS=true` plus the **published** webhook secret means anyone who knows
the URL can create actors and mark orders paid. Use a dedicated database with evaluation
data only, and turn both off (and rotate the secret) after evaluation. Share the admin
password only if the database holds nothing but demo data. See `security.md`.

## CI

`.github/workflows/ci.yml` runs on push and PR, always against its own PostgreSQL and Redis:

| Job | What it does |
| --- | --- |
| `verify` | Types (server and web), unit, integration (API contract and migrations included) and concurrency tests, the latter four times; production build |
| `simulation` | Two APIs and two workers: cross-instance checks, then a simulation that fails on any double assignment, capacity violation or duplicate order |
| `browser` | Built API, worker and web app, driven by the Playwright tests |
| `docker` | Builds the images, starts the whole Compose stack, runs the smoke test against it |
