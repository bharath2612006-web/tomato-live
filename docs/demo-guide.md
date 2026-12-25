# Demo guide

Start: `cp .env.example .env && pnpm install && pnpm setup && pnpm dev`, or `docker compose --profile app up --build`.
Open http://localhost:3200. Every demo account uses the password **`Tomato@123`** (local and evaluation deployments only).

| Role | Account | Page |
| --- | --- | --- |
| Admin / ops | `admin@demo.tomato.live` | `/ops` (command centre), `/ops/sim`, `/ops/delays`, `/ops/system` |
| Restaurant | `dosa@…`, `biryani@…`, `pizza@…`, `thali@…`, `noodle@…`, `cafe@…` (`@demo.tomato.live`) | `/restaurant` |
| Rider | `ravi@…`, `meena@…`, `arjun@…`, `fatima@…`, `kiran@…`, `deepa@…` | `/rider` |
| Customer | `asha@…`, `vikram@…` | `/customer` |

The account menu (person icon, top right) switches between the demo roles with real sign-ins, changes
between light and dark, and signs out. For road routes on the maps, run `pnpm routing:setup && pnpm routing:up` once.
Open four windows side by side for the full story.

## 5-minute live demo

1. **Ops** (`/ops`). This is a live city map with riders (idle, busy, offline), restaurants,
   active routes and H3 demand zones. Every counter on screen comes from `/api/ops/overview`.
2. **Customer** (`/customer`, Asha). Pick Indiranagar Biryani, add two items, then
   **Place order & pay**. The mock provider signs a real webhook server-side, and the
   timeline ticks *Payment verified*.
3. **Restaurant** (`/restaurant`, biryani). The order appears in *New* without a
   refresh. **Accept**, then **Mark ready**. The customer's ETA changes stage immediately.
4. **Rider** (`/rider`, Ravi). Go online (simulated location is labelled). Within about a
   second an offer card appears with a 30 s countdown from the server's `expires_at`.
   **Accept**. The simulated position drives toward the next stop by itself (turn on
   *Fast-forward simulated movement* to speed it up). Every step is a real `POST /api/riders/:id/location`
   ping, which moves the marker on the customer's map while the ETA counts down.
5. **Picked up**, then **Mark delivered**. The customer sees *Delivered at …*, the rider's
   carried orders drop to 0, and the ops feed shows each event.
6. **Support** (customer order page, ask "why is it late?"). The answer cites facts from
   tool calls. With no LLM key it's labelled as an automatic
   answer without a language model.

## Things worth showing an interviewer

- **Timeout:** let an offer expire. It disappears from the rider app at 0 s and the next
  nearest rider gets it. An accept sent after expiry returns `409 OFFER_EXPIRED`.
- **Simulation lab** (`/ops/sim`, preset *AccioJob evaluation*): 100 riders and 300 orders
  in 120 s through the real APIs. Watch the correctness panel: double assignments 0,
  capacity violations 0, late accepts rejected. Download the JSON report afterwards.
- **Payment security** preset: forged, stale, tampered and replayed webhooks, all rejected
  and counted.
- **Two instances and a crash:** `scripts/load-tests/multi-instance.sh failover` kills one API and one
  worker in the middle of the evaluator scenario. Run `… down` afterwards to return to the normal app.
- **System health** (`/ops/system`): queue depths, worker heartbeat, outbox lag, and the
  invariant queries with a re-run button.
- **A silent rider:** close the rider's tab while they carry an order. The customer's page first says that the position
  may be out of date (20 s), then takes the arrival time away (60 s). Nobody has to reload.
- **Swagger:** http://localhost:4100/docs

## CLI equivalents

```bash
pnpm simulate            # quick run
pnpm simulate:eval       # 100 riders / 300 orders / 120 s, prints the correctness table
node scripts/blackbox-probe.mjs   # contract tolerance probe, brief-only client
node scripts/smoke-test.mjs http://localhost:4100   # the evaluator's workflow in 25 steps, about 3 s
pnpm bench worker-restart,redis-outage   # crash the worker and stop Redis mid-run, on a throw-away stack
```
