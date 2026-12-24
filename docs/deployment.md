# Deployment

> Nothing has been deployed publicly. This is the plan for when publication is authorized.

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
| `JWT_SECRET` | `openssl rand -hex 32`. Startup fails on the dev default, but **not** on the one in `.env.docker`. That one is public in this repository, so anyone could sign admin tokens with it. Never reuse `.env.docker` on a server. |
| `CORS_ORIGINS` | the frontend origin |
| `TRUST_PROXY` | `1` behind the platform's load balancer |
| `ENABLE_EVAL_ENDPOINTS` | **`true`** for the evaluation deployment |
| `WEBHOOK_SECRET` | **`whsec_aiopen_r2_test`** for the evaluation deployment |
| `ADMIN_PASSWORD` | a private value, set before the first migrate/seed |
| `MOCK_PAYMENTS_ENABLED`, `ENABLE_DEMO_FEATURES` | `true` only on the evaluation/demo deployment |
| `COOKIE_SECURE` | `true` (HTTPS) |
| `COOKIE_SAMESITE` | `Lax` when web and API share a site; `None` when they are on different sites. Prefer one parent domain (`app.example.com`, `api.example.com`): some browsers block third-party cookies, and people would then be signed out after 15 minutes |
| `OSRM_URL` | optional; without it distances are labelled estimates |
| `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | optional; without them, support uses the deterministic grounded mode |
| `GOOGLE_CLIENT_ID` | optional; turns on "Continue with Google" (see below) |
| `METRICS_TOKEN` | protects `/metrics` |

Release steps: run `node dist/migrate.js --seed` once (idempotent), then start the API and
worker. Health checks: `/health/live` for liveness, `/health/ready` for readiness
(database + Redis).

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
data only, keep the admin password private, and turn both off (and rotate the secret)
after evaluation. See `security.md`.

## CI

`.github/workflows/ci.yml` runs on push and PR. It starts PostGIS and Redis service
containers, then runs install, typecheck (server + web), unit, integration and concurrency
tests, the production build, and finally a Docker image build.
