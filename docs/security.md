# Security

## Authentication and authorization

- JWT HS256 (`jose`), issuer-checked. Default TTL 12 h; evaluator tokens last 48 h.
  `JWT_SECRET` must be at least 16 characters, and the app **refuses to start in
  production** with the dev default.
- Passwords are hashed with **argon2id** (`@node-rs/argon2`). Login runs a dummy hash for
  unknown emails, so timing doesn't reveal which accounts exist.
- Roles: CUSTOMER, RESTAURANT, RIDER, ADMIN. Guards: `authenticate`, `requireRole()`, and
  per-resource ownership checks:
  - orders: `assertCanView()` returns **404, not 403**, for other people's orders, so IDs can't be probed (IDOR),
  - riders: `:id` in the path must equal the token subject for location, offers, accept, reject and availability,
  - transitions: `decideTransition()` checks role and ownership (restaurant owns order; assigned rider),
  - support tools: every tool re-checks ownership with the **server-side identity**; the LLM never chooses whose data it sees,
  - admin access is explicit (`requireRole('ADMIN')`), and admin transitions are recorded with `actor_role` in `order_status_history`.
- Browsers never put a JWT in a URL: SSE uses fetch with an `Authorization` header.

## Payment webhook

`modules/payments/signature.ts` → `verifySignature()`:

- HMAC-SHA256 over `"<t>.<raw body>"`, using the **exact raw bytes**. The route registers a
  raw-body content parser, so JSON is never re-serialized. A body differing only in
  whitespace fails (unit test).
- Constant-time comparison (`crypto.timingSafeEqual`). Multiple `v1=` values are accepted,
  to allow secret rotation.
- Timestamps outside ±`WEBHOOK_TOLERANCE_SECONDS` (300) are rejected as `STALE_TIMESTAMP`.
- Replays: the event id is claimed with `INSERT … ON CONFLICT DO NOTHING` **in the same
  transaction** as the payment side effects, so a duplicate gets 409. A different event id
  for an already-paid order also gets 409 with no effect. An invalid event (amount mismatch,
  unknown order) rolls back its claim, so a later valid event still works.
- The amount must equal `orders.total` (integer paise).
- Every rejection is logged to `payment_rejections` (reason, event id, IP; never the
  secret) and shown on the System page. Pino redacts `x-signature`, `authorization`,
  `password*`, `*.token` and `*.secret`.
- The local mock provider signs server-side, and the browser never receives the secret.

## Input validation and errors

- zod on every body, query string and path parameter (`lib/http.ts` → `parse()`). Unknown
  shapes return 400 `VALIDATION_ERROR` with field paths.
- Prices come from the menu. Client-declared prices exist only in eval mode (`CLIENT_PRICING_DISABLED` otherwise).
- Body limit 256 KB. Coordinates are range-checked. Delivery distance is capped at 20 km.
  Item quantities are 1–50.
- A single error handler emits `{error:{code,message,request_id,details}}`. 5xx responses
  never include stack traces or SQL.
- All SQL is parameterized (`pg`, `$1…`), with no string concatenation of user input.

## Transport and headers

- `@fastify/helmet` security headers; CORS limited to `CORS_ORIGINS`.
- `TRUST_PROXY` defaults to **false**, so `X-Forwarded-For` is ignored and per-IP rate
  limits can't be dodged with fake addresses (regression test in `security.test.ts`).
  Behind a load balancer, set it to the hop count (e.g. `1`).
- Locally the API binds to `127.0.0.1` (`HOST`). Containers set `HOST=0.0.0.0` explicitly.

## Rate limiting (bonus)

`lib/ratelimit.ts`: Redis, two weighted fixed windows (a sliding-window approximation),
shared by every API instance. Keys are **per authenticated actor** where possible, so 100
riders behind one evaluator IP are never throttled as a single client.

| Bucket | Limit | Key |
| --- | --- | --- |
| auth (login/register) | 30/min | IP |
| order create | 600/min (one evaluator customer can create 300 in 2 min) | actor |
| rider location | 90/min (normal is 12/min) | actor |
| support | 20/min | actor |
| payment webhook | 3000/min | IP |
| eval actors | 60/min | IP |
| simulation control | 20/min | actor |

Exceeding a limit returns `429 RATE_LIMITED` with `Retry-After`. If Redis is unavailable
the limiter **fails open** (logged), so an outage of the limiter doesn't take ordering down.

## Evaluation hooks: implications

`ENABLE_EVAL_ENDPOINTS=true` lets anyone who can reach the API mint tokens for **new,
tagged** actors (riders, restaurants, customers). It can't mint ADMIN tokens or tokens for
existing users. With the **public** webhook secret `whsec_aiopen_r2_test`, anyone can
mark orders paid.

Therefore an evaluation deployment must:

- use an isolated database containing only evaluation data,
- never share a database or secret with real users,
- disable the flag and rotate `WEBHOOK_SECRET` after evaluation,
- keep the admin password private (change it from the demo default with `ADMIN_PASSWORD`
  before seeding).

`ENABLE_DEMO_FEATURES` (role switcher, mock checkout, simulation lab) has the same caveat.

## Known gaps

- No refresh tokens: sessions simply expire (12 h).
- Demo accounts share one documented password and are meant for local use only.
- There's no per-user audit log of admin reads, only of state changes.
