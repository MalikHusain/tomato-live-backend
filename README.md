# Tomato Live

> **3-line summary**:
> Tomato Live backend: Fastify/TypeScript + Postgres + Redis with a strict order state machine, idempotent order creation, and HMAC-verified idempotent payment webhooks.
> An async BullMQ dispatch worker offers READY orders to the nearest rider (Redis GEO) with 30 s offers, made race-safe by row locks, a partial unique index and atomic capacity reservation.
> SSE live tracking with a continuously updated ETA, a tool-calling AI support agent grounded in real order data, tests, a 100-rider simulator, rate limiting and batching/surge bonuses.

---

## Running Integration Tests
Start PostgreSQL and Redis first, then run the sequential test suite (`vitest` with `fileParallelism: false`):
```bash
npm run test:infra
npm test
```

## Running the Load & Concurrency Simulator
Runs an external-only simulation (100 riders capacity 2, 300 orders over 2 minutes by default `--orders 200`, using only public HTTP routes + tokens):
```bash
npm run simulate -- --base http://127.0.0.1:3000 --riders 100 --orders 300 --minutes 2 --report-out docs/simulation-report.md
```
Against a live deployment (optionally append `--admin-token <ADMIN_JWT>` to query `/api/admin/invariants` at the end):
```bash
npm run simulate -- --base https://<YOUR_LIVE_HOST> --riders 100 --orders 300 --minutes 2 --webhook-secret whsec_aiopen_r2_test
```

---

## Live SSE Tracking Contract (`GET /api/orders/:id/track`)

- **Auth**: `Authorization: Bearer <JWT>` header **or** `?token=<JWT>` query parameter (for browser `EventSource`). Allowed for the order's customer, restaurant, assigned rider, or admin. Auth/ownership errors (`401`/`403`/`404`/`429`) return the standard JSON error envelope before streaming starts.
- **Reconnect Replay**: Supports the standard `Last-Event-ID` header (or `?lastEventId=`) backed by a per-order Redis Stream (`MAXLEN ~100`, 24 h TTL).
- **Keepalive**: Sends `: ping` SSE comment every 15 s.
- **Throttling & Terminal Close**: `location` events are throttled to at most 1/sec per order. On `DELIVERED` or `CANCELLED`, a terminal event (`delivered` or `cancelled`) is emitted and the server closes the stream.

### Example `curl -N`
```bash
curl -N -H "Authorization: Bearer $TOKEN" https://HOST/api/orders/$ORDER_ID/track
```

### Sample SSE Frames
```text
id: 1734770000000-0
event: snapshot
data: {"id":"...","status":"READY","payment_status":"paid","rider":{"id":"...","lat":12.9716,"lng":77.5946},"eta_seconds":702,"eta_at":"2026-12-21T10:30:00.000Z","eta_state":"en_route_to_restaurant","timeline_tail":[...]}

id: 1734770002000-0
event: rider_assigned
data: {"rider_id":"...","offer_id":"...","status":"READY"}

id: 1734770008000-0
event: location
data: {"order_id":"...","rider_id":"...","lat":12.975,"lng":77.595,"speed":22,"heading":0,"at":"2026-12-21T10:20:08.000Z"}

id: 1734770008001-0
event: eta
data: {"eta_seconds":580,"eta_at":"2026-12-21T10:29:48.000Z","eta_state":"en_route_to_customer"}

id: 1734770600000-0
event: delivered
data: {"order_id":"...","status":"DELIVERED","at":"2026-12-21T10:30:00.000Z"}
```

---

## AI Support & Delay Classification (`POST /api/support/ask`)

- **Tool-calling loop**: Uses `LlmProvider` (`GeminiProvider` via `LLM_API_KEY` + `LLM_MODEL`, 8 s timeout, max 4 iterations) with 5 ownership-enforced tools: `get_latest_order_for_customer`, `get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `get_delay_analysis`.
- **Grounding guard**: Verifies that at least one tool ran, that any status or numeric ETA in the LLM reply matches the live database/Redis state (within ±3 min for ETA), and that no prompt/secret leaked. On mismatch, replaces the reply with the deterministic template. Missing and foreign orders both return `"I can't find that order."` so order existence is never leaked.
- **Deterministic fallback**: Runs automatically when `LLM_API_KEY` is unset or the LLM errors/times out, routing tracking vs. delay questions to grounded templates over the same live tools.

### Example `curl` Requests
```bash
# 1. Where is my order?
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"question":"Where is my order?","order_id":"<ORDER_UUID>"}'

# 2. Why is it late? (omitting order_id resolves latest active order)
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"question":"Why is my order taking so long?"}'
```

### Example Response
```json
{
  "answer": "Order status is PICKED_UP (payment: paid, placed at 2026-12-21T10:15:00.000Z). A rider is assigned (last ping 0.1 min ago at 12.9750, 77.5950). ETA is about 7 min (420s, state: en_route_to_customer).",
  "order_id": "<ORDER_UUID>",
  "status": "PICKED_UP",
  "tools_used": ["get_order_status", "get_rider_location_and_eta"],
  "grounded": true,
  "data": { "order": {}, "tracking": {}, "delay": {} }
}
```

### Running One Real Gemini Call Locally
```bash
LLM_API_KEY=your_gemini_api_key LLM_MODEL=gemini-2.5-flash npm run dev
# Then in another terminal, ask about an existing order:
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"question":"Where is my order?"}'
```

### Delay Classifier Reasons & Default Thresholds
| Reason | Condition | Env Threshold (default) |
|---|---|---|
| `ON_TIME` | Not past `promised_eta_at` and no stage exceeded threshold | — |
| `PAYMENT_DELAY` | `created_at → PAYMENT_SUCCEEDED` gap exceeded threshold | `DELAY_PAYMENT_THRESHOLD_SEC` (`180` s) |
| `RESTAURANT_PREP_DELAY` | `accepted_at → ready_at` (or now) exceeded threshold | `DELAY_PREP_THRESHOLD_SEC` (`600` s) |
| `NO_RIDER_AVAILABLE` | `ready_at → assigned_at` wait with `< N` rejected/expired offers | `DELAY_NO_RIDER_THRESHOLD_SEC` (`180` s) |
| `SLOW_RIDER_ACCEPTANCE` | `>= N` expired/rejected offers on the order | `DELAY_SLOW_ACCEPT_OFFERS` (`2`) |
| `RIDER_OFFLINE` | `RIDER_OFFLINE_WARNING` or `rider_offline` offer expiry event | — |
| `RIDER_TRAVEL_DELAY` | Travel exceeded expected road travel + buffer | `DELAY_TRAVEL_BUFFER_SEC` (`180` s) |
| `UNKNOWN` | Past `promised_eta_at` with no single threshold exceeded | — |

