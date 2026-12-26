# Security

## Authentication and authorization

- JWT HS256 (`jose`), issuer-checked. Access tokens last 15 minutes; evaluator tokens last 48 h,
  because the evaluator has no way to renew them.
  `JWT_SECRET` must be at least 16 characters. The app **refuses to start** with a secret that can be read
  in this repository, in production or on any public address (`PUBLIC_API_URL`). Only the local containers,
  whose address is `localhost`, may use the one in `.env.docker`; that is logged as a warning.
- Passwords are hashed with **argon2id** (`@node-rs/argon2`). Login runs a dummy hash for
  unknown emails, so timing doesn't reveal which accounts exist.
- **Google sign-in** (`modules/auth/google.ts`, optional). The API accepts an ID token only if it is signed
  by Google's current keys, issued for our client ID, not expired, and its email is verified.
  - The account is tied to Google's permanent `sub`, not to the email address, which can change.
  - New people always become customers. Google can never create a restaurant, rider or admin.
  - An email that already has an account is connected only with that account's password. Registration does
    not prove that someone owns an address, so without this step an attacker could register a victim's email
    first and keep a password to the account the victim later opens with Google.
  - If Google can't be reached, the answer is `503 GOOGLE_UNAVAILABLE`. Password login doesn't depend on it.
- **Refresh sessions** (`modules/auth/sessions.ts`). Login also starts a session with a random
  256-bit refresh token. Only its SHA-256 hash is stored.
  - Each refresh token works once and is replaced at every renewal. It lapses after 7 idle
    days, and the session ends after 30 days whatever the activity.
  - Presenting a used token again means two parties hold it, so the whole session is revoked
    and audited. A 10-second grace window covers a client whose response was lost.
  - Browsers hold it in an HttpOnly, SameSite=Lax cookie limited to `/api/auth`, one per role.
    Scripts can't read it, and requests from origins outside `CORS_ORIGINS` are refused.
    Other clients can ask for it in the body with `include_refresh_token: true`.
  - `logout` ends one session, `logout-all` ends every session of the account. An access token
    that was already issued stays valid until it expires (15 minutes at most).
- Roles: CUSTOMER, RESTAURANT, RIDER, ADMIN. Guards: `authenticate`, `requireRole()`, and
  per-resource ownership checks:
  - orders: `assertCanView()` returns **404, not 403**, for other people's orders, so IDs can't be probed (IDOR),
  - riders: `:id` in the path must equal the token subject for location, offers, accept, reject and availability,
  - transitions: `checkTransition()` checks role and ownership (restaurant owns order; assigned rider),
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
- The amount must equal `orders.total` (integer paise), and a `currency`, if sent, the order's currency.
- Every rejection is logged to `payment_rejections` (reason, event id, IP; never the
  secret) and shown on the System page. Pino redacts `x-signature`, `authorization`,
  `password*`, `*.token`, `*.credential` and `*.secret`.
- The local mock provider signs server-side, and the browser never receives the secret.

## Input validation and errors

- zod on every body, query string and path parameter (`lib/http.ts` → `parse()`). Unknown
  shapes return 400 `VALIDATION_ERROR` with field paths. Coordinates and amounts must be real numbers: `null`,
  `""`, `true` or `[]` are refused, not read as 0. `"false"` in a query or body means false.
- Prices come from the menu. Client-declared prices exist only in eval mode (`CLIENT_PRICING_DISABLED` otherwise).
- Body limit 256 KB. Coordinates are range-checked. Delivery distance is capped at 20 km.
  Item quantities are 1–50, prices at most ₹1,00,000 each, and an order at most ₹10,00,000.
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
| auth (login/register/Google) | 30/min | IP |
| refresh | 120/min | IP |
| order create | 600/min (one evaluator customer can create 300 in 2 min) | actor |
| order status changes | 3000/min (one kitchen may finish 300 orders at once) | actor |
| order reads | 20,000/min (one customer polling 300 orders every second) | actor |
| offer polls | 3000/min | actor |
| accept and reject | 600/min | actor |
| rider availability | 120/min | actor |
| rider location | 600/min (normal is 12/min) | actor |
| opening a live stream | 1200/min | actor |
| operations pages | 1200/min | actor |
| support | 20/min | actor |
| payment webhook | 3000/min | IP |
| eval actors | 60/min | IP |
| simulation control | 20/min | actor |
| sign out | 600/min | IP |

Exceeding a limit returns `429 RATE_LIMITED` with `Retry-After`. If Redis doesn't answer within
500 ms, each process counts for itself until it does (`tomato_rate_limit_fallback_total`). Ordering goes on, and
the limits still hold per process instead of disappearing.

Open live streams are limited as well, because each one costs memory for as long as it is open: 500 per account
(`SSE_MAX_PER_USER`, then `429 TOO_MANY_STREAMS`) and 10,000 per API process (`SSE_MAX_CONNECTIONS`, then 503).

## Evaluation hooks: implications

`ENABLE_EVAL_ENDPOINTS=true` lets anyone who can reach the API mint tokens for **new,
tagged** actors (riders, restaurants, customers). It can't mint ADMIN tokens or tokens for
existing users. With the **public** webhook secret `whsec_aiopen_r2_test`, anyone can
mark orders paid.

Therefore an evaluation deployment must:

- use an isolated database containing only evaluation data,
- never share a database or secret with real users,
- disable the flag and rotate `WEBHOOK_SECRET` after evaluation,
- share the admin password only while the database holds nothing but demo data. The live demo
  does so on purpose, so that evaluators can open Operations. Anyone can then start a
  simulation, change or cancel any order, and read every customer's name and address there.
  Otherwise set `ADMIN_PASSWORD` before seeding.

`ENABLE_DEMO_FEATURES` (role switcher, mock checkout, simulation lab) has the same caveat.

## Known gaps

- Access tokens are stateless, so logout can't cancel one early (15 minutes at most).
- The browser app keeps its current access token in `localStorage`, so a script injection could
  use it until it expires. The refresh token stays out of reach.
- Demo accounts share one documented password and are meant only for local and
  evaluation deployments with isolated data.
- Registering with a password doesn't verify the email address. Google sign-in does.
- There's no password reset. No emails are sent at all.
- An ID token isn't bound to one page load (no nonce), so a stolen one works until it expires, about an hour.
- There's no per-user audit log of admin reads, only of state changes.
- While Redis is unavailable, limits are counted per API process, so several processes together allow more.
