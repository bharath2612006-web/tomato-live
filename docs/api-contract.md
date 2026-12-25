# API contract

Base URL (local): `http://localhost:4100`. Interactive OpenAPI docs: **`/docs`**; JSON at
`/docs/json` and `/openapi.json`. All required endpoints use exactly the paths from the brief, with no `/v1`
prefix and no response envelope.

Auth: `Authorization: Bearer <JWT>` (HS256). Roles: `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`.
Tokens from `POST /api/eval/actors` work directly.

## Error format (every error, every route)

```json
{ "error": { "code": "PAYMENT_REQUIRED", "message": "The order cannot be accepted until payment has succeeded.",
             "request_id": "c382e347-…", "details": { "from": "PLACED", "to": "ACCEPTED" } } }
```

`request_id` also comes back as the `x-request-id` header, and you can supply your own.
Validation errors are `400 VALIDATION_ERROR` with `details.issues[]` listing field paths.
Stack traces and SQL never leak; 5xx responses return `INTERNAL_ERROR`.

| Status | Typical codes |
| --- | --- |
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `IDEMPOTENCY_KEY_REQUIRED`, `ITEMS_REQUIRED`, `MALFORMED_SIGNATURE`, `MISSING_SIGNATURE`, `INVALID_PAYLOAD` |
| 401 | `UNAUTHORIZED` (missing token), `INVALID_TOKEN`, `TOKEN_EXPIRED`, `INVALID_REFRESH_TOKEN`, `INVALID_GOOGLE_TOKEN`, `INVALID_SIGNATURE`, `STALE_TIMESTAMP` |
| 403 | `FORBIDDEN`, `NOT_ASSIGNED_RIDER` |
| 404 | `ORDER_NOT_FOUND` (also returned for other people's orders, to avoid leaking existence), `OFFER_NOT_FOUND` |
| 409 | `IDEMPOTENCY_KEY_REUSED`, `INVALID_ORDER_TRANSITION`, `ORDER_TERMINAL`, `PAYMENT_REQUIRED`, `RIDER_NOT_ASSIGNED`, `OFFER_EXPIRED`, `OFFER_NOT_AVAILABLE`, `ORDER_NOT_AVAILABLE`, `RIDER_NOT_AVAILABLE`, `DUPLICATE_EVENT`, `PAYMENT_ALREADY_PROCESSED` |
| 422 | `RESTAURANT_NOT_FOUND`, `RESTAURANT_CLOSED`, `MENU_ITEM_NOT_FOUND`, `MENU_ITEM_UNAVAILABLE`, `OUT_OF_DELIVERY_AREA`, `ORDER_TOTAL_TOO_LARGE`, `CLIENT_PRICING_DISABLED`, `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `ORDER_NOT_FOUND` (webhook) |
| 429 | `RATE_LIMITED`, `TOO_MANY_STREAMS` (+ `Retry-After` header and `details.retry_after_seconds`) |
| 503 | Overloaded (+ `Retry-After`). Reads are turned away first, and only if the backlog has not cleared after half a second. |

## Evaluator hooks (exact)

### `POST /api/eval/actors`  (requires `ENABLE_EVAL_ENDPOINTS=true`, otherwise 404)

```json
{ "riders": 100, "restaurants": 10, "customers": 200, "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
```

Returns the following, with an extra `location` per actor for convenience:

```json
{ "riders": [{ "id": "b90d…", "token": "<jwt>", "capacity": 2, "location": { "lat": 12.93, "lng": 77.63 } }],
  "restaurants": [{ "id": "37e8…", "token": "<jwt>", "location": { … } }],
  "customers": [{ "id": "80c2…", "token": "<jwt>", "location": { … } }] }
```

Restaurants are within 150 m of `near`; riders and customers within 2 km. An optional `radius_m`
spreads all three over that radius instead. Riders start ONLINE with a fresh location,
so they're dispatchable immediately. Each restaurant gets a small menu. Each customer gets
a saved address and location. All are tagged `eval` (users.tag), which isolates them from demo
and simulation data.

### `GET /api/riders/:id/offers`  (that rider, or admin)

```json
{ "offers": [{ "offer_id": "…", "order_id": "…", "status": "PENDING", "expires_at": "…", "seconds_left": 27.4,
               "pickup_distance_m": 812, "trip_distance_m": 2140, "batch": false, "order_total": 15000,
               "restaurant": { "name": "…", "address": "…" }, "pickup": {…}, "dropoff": {…} }] }
```

Only unexpired PENDING offers, judged by the database clock.

### `POST /api/payments/webhook`

Body `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`, header
`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
The secret is `WEBHOOK_SECRET` (`whsec_aiopen_r2_test` for evaluation).

| Case | Response |
| --- | --- |
| Valid, first delivery | `200 {"received":true,"event_id","order_id","payment_status":"PAID"}` |
| Same event id again (replay) | `409 DUPLICATE_EVENT`, no side effects |
| Different event id, order already paid | `409 PAYMENT_ALREADY_PROCESSED`, recorded, no side effects |
| Valid, but the order was already cancelled | `200 … "payment_status":"REFUNDED"`. The payment is stored as refunded and the order stays cancelled. |
| Bad HMAC / wrong secret / tampered body | `401 INVALID_SIGNATURE` |
| Timestamp outside ±300 s | `401 STALE_TIMESTAMP` |
| Header missing or malformed | `400 MISSING_SIGNATURE` / `MALFORMED_SIGNATURE` |
| Amount ≠ order total | `422 AMOUNT_MISMATCH`. The event id is **not** consumed, so a correct event can still follow. |
| `data.currency` sent, but not the order's (INR) | `422 CURRENCY_MISMATCH`, event id not consumed. Leaving it out is fine. |
| Unknown order | `422 ORDER_NOT_FOUND` |
| `payment.failed` | `200`, payment_status `FAILED` (order stays PLACED; it can be cancelled or paid later) |

`amount` is in **paise** (minor units), the same unit as the order's `total`.

## Required endpoints

### `POST /api/orders`  (CUSTOMER, header `Idempotency-Key` required)

Minimal body, as the evaluator would send:

```json
{ "restaurant_id": "37e8…" }
```

Full body, all fields optional except `restaurant_id`:

```json
{ "restaurant_id": "…",
  "items": [{ "menu_item_id": "…", "quantity": 2 }],          // or { "name", "price", "quantity" }
  "delivery_location": { "lat": 12.98, "lng": 77.61 },
  "delivery_address": "Flat 402 …", "notes": "no onions" }
```

The brief doesn't define this body, so common spellings are accepted:

| Part | Also accepted |
| --- | --- |
| Any field name | camelCase, such as `restaurantId` or `deliveryLocation` |
| Delivery place | `dropoff`, `dropoff_location`, `drop`, `drop_location`, `delivery`, `destination`, `location`, `customer_location`, a `delivery_address` or `address` object, or flat `delivery_lat` + `delivery_lng`. Coordinates may be `latitude`/`longitude` or `lon`. |
| Item | `item_id`, `qty`, `unit_price`; a `name` from the menu instead of an id |
| Amount | `amount` for `total` |

Coordinates under any other name get `400` instead of being ignored, because the order would
otherwise go to the wrong address. The pickup is always the restaurant.

Pricing: menu items are always priced server-side. Client-declared prices (a `total`, or
`{name, price}` lines) are accepted **only when `ENABLE_EVAL_ENDPOINTS=true`**, so an external
evaluator can pay exactly what it ordered. Such orders carry no delivery fee. Otherwise they get
`422 CLIENT_PRICING_DISABLED`. In evaluation mode an unlisted item with no price takes the `total`,
or else the price of the first menu item. Always pay the `total` from the response.

Whole-number amounts are paise. If any amount in the request has decimals (`249.50`), all of them
are read as rupees. More than two decimals gets `400`, and so does a request whose amounts only add up
if some are paise and others rupees. A price may be at most 10,000,000 paise and an order at most 100,000,000 (`422 ORDER_TOTAL_TOO_LARGE`).

Defaults (evaluation mode only): if `items` is omitted or empty with a `total`, that total is the price; with neither, the restaurant's first menu item is used once. Without evaluation mode, an order without items gets `400 ITEMS_REQUIRED`. If
`delivery_location` is omitted, the customer's saved location is used. Delivery fee is ₹30
(3000 paise), and the maximum delivery distance is 20 km.

Response `201`: an order JSON (see below). Repeating with the same key and same payload
returns the same order (201, header `idempotent-replayed: true`). Same key with a different
payload returns `409 IDEMPOTENCY_KEY_REUSED`. Keys are scoped to (customer, operation) and
kept for 24 h.

### Order JSON (`GET /api/orders/:id`, and every order-returning route)

```json
{ "id": "63dd…", "status": "PLACED", "total": 15000, "subtotal": 12000, "delivery_fee": 3000, "currency": "INR",
  "payment_status": "PENDING", "customer_id": "…", "restaurant_id": "…", "rider_id": null,
  "restaurant": { "id", "name", "address", "prep_minutes" }, "rider": null, "customer": { "id", "name" },
  "pickup": { "lat", "lng" }, "dropoff": { "lat", "lng", "address" },
  "items": [{ "id", "menu_item_id", "name", "unit_price", "quantity" }],
  "dispatch_attempts": 0, "created_at": "…", "paid_at": null, "accepted_at": null, "ready_at": null,
  "assigned_at": null, "picked_up_at": null, "delivered_at": null, "cancelled_at": null }
```

Visibility: a customer sees only their own orders, a restaurant only its orders, a rider
only orders assigned to them, an admin everything. Any other caller gets 404.

### `POST /api/orders/:id/status`

Body `{"status": "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED", "reason"?: "…"}`.

| To | Who |
| --- | --- |
| ACCEPTED | that order's restaurant (or admin), only after payment succeeded |
| READY | that order's restaurant (or admin). This triggers async dispatch. |
| PICKED_UP, DELIVERED | the assigned rider only |
| CANCELLED | customer from PLACED/ACCEPTED; restaurant from PLACED/ACCEPTED/READY; admin up to PICKED_UP; riders never. The system cancels and refunds an order that finds no rider within `DISPATCH_GIVE_UP_MINUTES` (15), shown as `cancelled_by: "SYSTEM"`. |

Repeating the current status returns 200 (no-op). Skips, backwards moves and terminal
orders return 409.

### `POST /api/riders/:id/location`  (that rider)

```json
{ "lat": 12.9716, "lng": 77.5946, "heading": 90, "speed": 6.5, "accuracy": 8, "recorded_at": "2026-12-21T10:00:00Z" }
```

Aliases are accepted: `latitude`/`longitude`, a nested `location`, `coords` or `position`, `lon`, `bearing`, `speed_mps`, and epoch
`timestamp` (seconds or milliseconds). Only `lat` and `lng` are required. Response (202):

```json
{ "accepted": true, "applied": true, "online": true, "connected": true, "availability": "ONLINE", "gps": "fresh", "came_online": false, "server_time": "…" }
```

| Field | Meaning |
| --- | --- |
| `applied` | `false`: the fix was older than the stored one. The position is kept, and the rider still counts as in contact. |
| `gps` | `stale`: the last *new* position is more than 60 s old, for example because the phone keeps repeating one old reading |
| `availability` | The rider's own switch. A ping never turns it on. |
| `online` | The rider can receive orders: `availability` is `ONLINE` and `gps` is `fresh` |

Leaving out `recorded_at` means "now", so every such ping counts as a new position.

### `POST /api/riders/:id/offers/:offerId/accept`  (that rider)

| Case | Response |
| --- | --- |
| Valid, in time | `200 {"offer_id","order_id","rider_id","assignment_id","status":"ACCEPTED","assigned_at","idempotent_replay":false}` |
| Same rider retries | `200 … "idempotent_replay": true` |
| After `expires_at` (DB clock), whether or not the expiry job ran | `409 OFFER_EXPIRED` |
| Order cancelled, otherwise taken, or taken back after the rider went silent | `409 ORDER_NOT_AVAILABLE` |
| The rider switched offline after the offer was made | `409 RIDER_NOT_AVAILABLE`. The order goes to the next rider. |
| Someone else's offer | `404 OFFER_NOT_FOUND` |

Only riders with a location from the last 60 s get offers. Answering one in time counts as contact, so an accept isn't
refused because the location became older than that while the rider was deciding.

Also: `POST /api/riders/:id/offers/:offerId/reject` and `POST /api/riders/:id/availability {"online": bool}`.

### `GET /api/orders/:id/track` (Server-Sent Events)

```bash
curl -N http://localhost:4100/api/orders/$ORDER/track -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

| Event | When | Data |
| --- | --- | --- |
| `snapshot` | First, and after every reconnect (has `id:`) | `{order, rider_location, eta, timeline}` |
| `payment_status`, `order_status` | Payment or status change (has `id:`) | `{order_id, status, at, …}` |
| `rider_assigned` | Accept (has `id:`) | `{rider:{id,name,vehicle}, offer_id}` |
| `rider_unassigned` | The rider went silent before pickup; a new search has started (has `id:`) | `{order_id, …}` |
| `dispatch_update` | Offer sent, expired or rejected | `{offer_id, …}` (no rider identity) |
| `rider_location` | Every applied ping of the assigned rider | `{lat, lng, heading, speed, recorded_at, server_time}` |
| `eta_updated` | Each ping, and each stage change | `{stage, eta_minutes, eta_at, remaining_m, confidence, note, stale_location, basis}` |
| `order_delivered`, `order_cancelled` | Terminal, then the stream ends. Also sent, after the snapshot, when the order had already ended. | |
| `heartbeat` | Every 15 s | `{t}` |
| `token_expired` | The token ran out; reconnect with a new one | `{}` |

Reconnect with a `Last-Event-ID` header to get the status events you missed (kept for 24 h), followed by a new
snapshot. Every status event arrives once and in order. An unknown or too old id simply gets the snapshot. Browsers use fetch-based SSE with the same Bearer header, so no token ever
goes in a URL. A non-streaming JSON snapshot is at `GET /api/orders/:id/tracking`.

ETA `stage` values: `AWAITING_RESTAURANT` (also covers awaiting payment), `PREPARING`, `FINDING_RIDER`,
`TO_RESTAURANT`, `TO_CUSTOMER`, `DONE`. `eta_minutes` is `null` (with `confidence:"none"`
and a reason in `note`) when an honest estimate isn't possible: before the kitchen accepts,
or when the assigned rider has been silent longer than the offline threshold.

### `POST /api/support/ask`  (customer: own orders; admin: any)

```json
{ "question": "Why is my order late?", "order_id": "…" }   // order_id optional: defaults to the customer's latest active order
```

`message` or `query` also work for `question`.

```json
{ "answer": "…", "mode": "llm" | "deterministic", "order_id": "…",
  "facts": { "status": "READY", "payment_status": "PAID", "eta_minutes": 14, … },
  "tool_calls": [{ "name": "get_delay_reason", "args": {} }],
  "validation": { "passed": true, "issues": [] }, "fallback_reason": "…" }
```

`mode` says who chose the tools: a language model or rules. In both cases the server writes the answer from the
tool results. `fallback_reason` appears when rules had to step in.

Questions that no order record covers (a refund request, cold or missing food, a changed address, phone numbers,
allergies, weather, thanks, "who are you?", how to order or pay, talking to a person) go to the tool `get_help_info`.
Its fixed sentences say what support can and can't do, so neither a rule nor a model can promise a refund or a new address.
"What should I eat?" and dish names go to `find_food`, which reads the open restaurants and their menus. A question about
something else gets "I can only help with food orders", or a short answer from the model when one is connected.

## Other endpoints (used by the frontend; all in `/docs`)

- Auth: `POST /api/auth/login`, `POST /api/auth/register` (customer), `GET /api/auth/me`. Login returns a
  15-minute access token (`expires_in: 900`) and sets a refresh cookie; `include_refresh_token: true` also returns
  the refresh token in the body. `POST /api/auth/refresh` with `{"role": "CUSTOMER"}` (cookie) or
  `{"refresh_token": "…"}` returns a new pair; `POST /api/auth/logout` and `/logout-all` end sessions.
  Evaluator tokens from `/api/eval/actors` last 48 h and need no renewal.
- Google sign-in: `GET /api/auth/options` returns `{"google_client_id": "…"}`, or `null` when it is off.
  `POST /api/auth/google` with `{"credential": "<Google ID token>"}` answers like login: `201` when it created
  a customer account, `200` after that. `409 PASSWORD_REQUIRED_TO_LINK` means the email already has a password
  account: repeat the call with `"password"` to connect the two.
- Catalogue: `GET /api/restaurants?lat&lng`, `GET /api/restaurants/:id`
- Orders: `GET /api/orders` (scoped to the caller), `GET /api/orders/:id/timeline`
- Payments (local mock provider, `MOCK_PAYMENTS_ENABLED`): `POST /api/payments/mock/checkout`, `POST /api/payments/mock/security-scenarios`. Both sign server-side and call the real webhook; the browser never sees the secret.
- Streams: `GET /api/events/stream` (per-actor), `GET /api/ops/stream` (admin)
- Ops (admin): `overview`, `map`, `zones`, `events`, `delays`, `orders/:id`, `orders/:id/delay`, `riders/:id`, `system`, `invariants`, `outbox/failed`, `outbox/retry`, `outbox/:id/retry`
- Simulation (admin): `GET /api/sim/presets`, `POST /api/sim/runs`, `GET /api/sim/runs[/:id]`, `…/stream`, `…/report`, `…/control`, `POST /api/sim/reset`
- Health: `GET /health`, `/health/live`, `/health/ready`, `GET /metrics` (Prometheus; protected by `METRICS_TOKEN` when set)

## Full lifecycle with curl

```bash
API=http://localhost:4100
A=$(curl -s -X POST $API/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
CT=$(echo $A | jq -r .customers[0].token); RID=$(echo $A | jq -r .restaurants[0].id)
RT=$(echo $A | jq -r .restaurants[0].token); RIDER=$(echo $A | jq -r .riders[0].id); RDT=$(echo $A | jq -r .riders[0].token)

ORDER=$(curl -s -X POST $API/api/orders -H "Authorization: Bearer $CT" -H "Idempotency-Key: $(uuidgen)" \
  -H 'content-type: application/json' -d "{\"restaurant_id\":\"$RID\"}")
OID=$(echo $ORDER | jq -r .id); TOTAL=$(echo $ORDER | jq -r .total)

# signed webhook (exact raw bytes)
BODY="{\"id\":\"evt_$(uuidgen)\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$OID\",\"amount\":$TOTAL}}"
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test | sed 's/^.* //')
curl -s -X POST $API/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'content-type: application/json' --data-raw "$BODY"

curl -s -X POST $API/api/orders/$OID/status -H "Authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"ACCEPTED"}'
curl -s -X POST $API/api/orders/$OID/status -H "Authorization: Bearer $RT" -H 'content-type: application/json' -d '{"status":"READY"}'
sleep 1
OFFER=$(curl -s $API/api/riders/$RIDER/offers -H "Authorization: Bearer $RDT" | jq -r .offers[0].offer_id)
curl -s -X POST $API/api/riders/$RIDER/offers/$OFFER/accept -H "Authorization: Bearer $RDT"
curl -s -X POST $API/api/riders/$RIDER/location -H "Authorization: Bearer $RDT" -H 'content-type: application/json' -d '{"lat":12.97,"lng":77.59}'
curl -s -X POST $API/api/orders/$OID/status -H "Authorization: Bearer $RDT" -H 'content-type: application/json' -d '{"status":"PICKED_UP"}'
curl -s -X POST $API/api/orders/$OID/status -H "Authorization: Bearer $RDT" -H 'content-type: application/json' -d '{"status":"DELIVERED"}'
curl -s $API/api/orders/$OID -H "Authorization: Bearer $CT" | jq '{id,status,total}'
```

## Assumptions (where the brief is silent)

1. `amount` and `total` are integer **paise**. Mixing rupees and paise would fail the amount check, deliberately.
2. Orders start `PLACED` with `payment_status: PENDING`. The restaurant can only accept after a verified `payment.succeeded`.
3. Duplicate webhooks return **409** (explicit replay rejection) rather than 200. The response code is the only difference: there are no side effects either way.
4. One pending offer per order at a time (sequential offers, nearest first), with a 30 s TTL.
5. A rider's capacity counts accepted orders **and** pending offers (reservations).
6. Tracking uses SSE, not WebSocket: one-directional, proxy-friendly, and resumable with `Last-Event-ID`.
