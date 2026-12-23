# Tomato Live

> **3-line summary**:
> Tomato Live backend: Fastify/TypeScript + Postgres + Redis with a strict order state machine, idempotent order creation, and HMAC-verified idempotent payment webhooks.
> An async BullMQ dispatch worker offers READY orders to the nearest rider (Redis GEO) with 30 s offers, made race-safe by row locks, a partial unique index and atomic capacity reservation.
> SSE live tracking with a continuously updated ETA, a tool-calling AI support agent grounded in real order data, tests, a 100-rider simulator, rate limiting and batching/surge bonuses.

**Live URL**: `https://<LIVE_HOST>` *(update after VPS deployment)*  
**Interactive OpenAPI Docs**: `https://<LIVE_HOST>/docs` (JSON spec at `/docs/json`)  
**Docs & Reports**: [ARCHITECTURE.md](ARCHITECTURE.md) · [docs/WALKTHROUGH_PREP.md](docs/WALKTHROUGH_PREP.md) · [docs/simulation-report.md](docs/simulation-report.md) · [docs/perf-profile.md](docs/perf-profile.md) · [deploy/README-VPS.md](deploy/README-VPS.md) · [deploy/README-RENDER.md](deploy/README-RENDER.md)

### How Graders Can Test
```bash
export LIVE_BASE="https://<LIVE_HOST>"

# 1. Automated full checks (smoke, contract compatibility, 100-rider/300-order simulator)
bash deploy/post-deploy-check.sh "$LIVE_BASE"
bash deploy/live-ai-check.sh "$LIVE_BASE"

# 2. Inspect OpenAPI docs & seed test actors
curl -fsS "$LIVE_BASE/docs/json" | head -c 300
ACTORS=$(curl -fsS -X POST "$LIVE_BASE/api/eval/actors" -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')

# 3. Sign & send a payment webhook (X-Signature: t=<unix>,v1=<HMAC-SHA256>)
TS=$(date +%s)
WH_BODY='{"id":"evt_grader_1","type":"payment.succeeded","data":{"order_id":"<ORDER_UUID>","amount":360}}'
SIG=$(printf '%s' "${TS}.${WH_BODY}" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -hex | sed 's/^.* //')
curl -sS -X POST "$LIVE_BASE/api/payments/webhook" -H "Content-Type: application/json" -H "X-Signature: t=${TS},v1=${SIG}" -d "$WH_BODY"

# 4. Watch live SSE order tracking
curl -N -H "Authorization: Bearer <CUSTOMER_OR_RIDER_JWT>" "$LIVE_BASE/api/orders/<ORDER_UUID>/track"
```

> **Grader Operational Notes**:
> - **Seeded riders offline after 60 s**: Actors created via `POST /api/eval/actors` start online in Redis GEO/lastseen with `seeded=1` (their first GPS ping bypasses the >150 km/h jump guard), and go offline if silent for `OFFLINE_AFTER_SECONDS=60`. A fresh `POST /api/riders/:id/location` ping immediately brings them back online.
> - **Stale-order cleanup**: A multi-instance-safe `SKIP LOCKED` background job runs every 60 s (max 100 orders/tick) to auto-cancel stuck orders: `READY` unassigned > `STALE_READY_MINUTES=15` (`STALE_UNASSIGNED`), `PLACED` unpaid > `STALE_UNPAID_MINUTES=30` (`PAYMENT_TIMEOUT`), and `ACCEPTED` without `READY` > `STALE_ACCEPTED_MINUTES=60` (`RESTAURANT_TIMEOUT`).

---

## Table of Contents
1. [Features vs Rubric](#features-vs-rubric)
2. [Quick Start (Local Docker)](#quick-start-local-docker)
3. [Environment Variables](#environment-variables)
4. [Authentication & Role Matrix](#authentication--role-matrix)
5. [Error Format & Stable Machine Codes](#error-format--stable-machine-codes)
6. [Design Decisions & Interpretations](#design-decisions--interpretations)
7. [API Reference & `curl` Examples](#api-reference--curl-examples)
8. [Live SSE Tracking Contract (`GET /api/orders/:id/track`)](#live-sse-tracking-contract-get-apiordersidtrack)
9. [AI Support & Delay Classification (`POST /api/support/ask`)](#ai-support--delay-classification-post-apisupportask)
10. [Running Tests, Smoke Test, and Concurrency Simulator](#running-tests-smoke-test-and-concurrency-simulator)
11. [Deployment Guide (Always-On VPS + Caddy Auto-HTTPS)](#deployment-guide-always-on-vps--caddy-auto-https)
12. [Deploy on Render Free Tier (Neon Postgres + Render Key Value)](#deploy-on-render-free-tier-neon-postgres--render-key-value)

---

## Features vs Rubric

| Area | Pts | Implemented Capabilities |
|---|---:|---|
| API design & auth | 10 | JWT HS256 (`customer`, `restaurant`, `rider`, `admin`), ownership guards (401 vs 403), Zod validation (`fastify-type-provider-zod`), OpenAPI at `/docs`, `/health` (DB + Redis) |
| State machine & idempotency | 15 | Single `TRANSITION_TABLE` in `stateMachine.ts`, optimistic `WHERE id=$1 AND status=$expected`, atomic `order_events`, concurrent `Idempotency-Key` with `422 IDEMPOTENCY_KEY_REUSED`, lenient payload parsing |
| Location store | 10 | Redis-only hot path (single pipeline: `GEOADD` + `ZADD` + `HSET`), stale & teleport filters, batched `UNNEST` history writer, 60 s ZSET offline sweeper, `GEOSEARCH` |
| Dispatch under concurrency | 20 | BullMQ async queue + `order -> offer -> rider` lock order, partial unique index (`pending`/`accepted`), atomic `reserved_slots < capacity` + `CHECK`, DB-clock `expires_at > now()`, DB sweepers, `/api/admin/invariants` |
| Realtime tracking & ETA | 15 | Hijacked SSE (`X-Accel-Buffering: no`, Caddy `flush_interval -1`), ref-counted Redis pub/sub, Redis Stream `Last-Event-ID` replay, 1/s location throttle, smoothed Haversine × 1.3 road ETA |
| Payment webhook | 10 | Pre-JSON raw-body capture, HMAC-SHA256 `timingSafeEqual`, ±300 s anti-replay timestamp check, PK-deduped transactional `payment_events`, exact amount verification |
| AI support | 10 | Pluggable `LlmProvider` (`GeminiProvider` + `MockProvider`), 5 ownership-enforced tools, negation-aware grounding guard, deterministic keyword fallback, 8-reason delay classifier |
| Engineering | 10 | Multi-stage non-root `Dockerfile`, isolated `docker-compose.test.yml`, 7 Vitest suites, `scripts/smoke.sh`, external `scripts/simulate.ts` |

---

## Quick Start (Local Docker)

```bash
cp .env.example .env
# Edit .env if testing locally on non-default ports or enabling EVAL_ENABLED=true
docker compose up -d --build
curl -fsS http://localhost/health
```

Run the end-to-end smoke script against the running Docker stack:
```bash
bash scripts/smoke.sh http://localhost
```

For local Node development without building the app container:
```bash
npm install
npm run test:infra        # starts isolated Postgres (5433) + Redis (6380) via docker-compose.test.yml
npm run dev               # hot-reload API + workers on http://127.0.0.1:3000
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP bind host |
| `NODE_ENV` | `development` | `development`, `test`, or `production` (enforces strict secret validation) |
| `LOG_LEVEL` | `info` | Pino log level (`fatal`..`silent`) |
| `ROLE` | `all` | Process role: `all`, `api`, or `worker` |
| `DOMAIN` | `:80` | Caddy site address (set to `<ip>.sslip.io` or domain for auto HTTPS) |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL connection URL (supports `?sslmode=require` for Neon) |
| `PG_POOL_MAX` | `8` | Max PostgreSQL pool connections (`8` fits Neon free-tier limits cleanly) |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL (supports `redis://` and `rediss://` TLS) |
| `BULLMQ_PREFIX` | `tomato` | Redis key prefix for BullMQ queues |
| `REDIS_STREAM_MAXLEN` | `50` | Max retained events per order SSE replay stream (`order:stream:<id>`) |
| `REDIS_STREAM_TTL_SECONDS` | `7200` | TTL (2 h) for per-order SSE replay streams in Redis |
| `REDIS_HISTORY_MAXLEN` | `2000` | Max queued GPS pings in `riders:history_queue` before trimming (1 h TTL) |
| `JWT_SECRET` | dev default in non-prod | **Required in production**: non-default secret ≥ 32 chars |
| `JWT_EXPIRES_IN` | `7d` | JWT expiry (`jsonwebtoken` duration) |
| `EVAL_ENABLED` | `false` | Enables `POST /api/eval/actors` when `true` (`404` otherwise) |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (dev/test) | **Required explicitly in production** (`whsec_aiopen_r2_test` on grading deployments) |
| `MOCK_AUTO_PAY` | `false` | Automatically triggers internal signed mock payment after order creation |
| `CORS_ORIGIN` | `*` | Allowed CORS origin (`*` or comma-separated origins) |
| `BODY_LIMIT_BYTES` | `102400` | Max HTTP JSON body size (100 KB default) |
| `OFFER_TTL_SECONDS` | `30` | Rider offer acceptance deadline (evaluated via Postgres `now()`) |
| `OFFLINE_AFTER_SECONDS` | `60` | Silence duration before offline sweeper drops rider from GEO |
| `DISPATCH_CONCURRENCY` | `10` | BullMQ worker concurrency for dispatch and expiry workers |
| `DISPATCH_RADIUS_KM` | `5` | Initial `GEOSEARCH` radius around restaurant (expands to 8 km and 10 km) |
| `DISPATCH_EXCLUSION_COOLDOWN_SECONDS` | `5` | Cooldown before clearing offer exclusions when all nearby riders declined/timed out |
| `LOW_RESOURCE_MODE` | `false` | Low-resource profile for free-tier hosts (`warn` logging, disables per-request logs, slower periodic sweepers, in-process token buckets, `PG_POOL_MAX=5`, `DISPATCH_CONCURRENCY=4`) |
| `OVERLOAD_LAG_THRESHOLD_MS` | `500` (`250` in low-resource) | Event-loop lag ceiling above which non-critical `/api/support/*` & `/api/admin/*` routes return `503 OVERLOAD` (`Retry-After: 2`); `0` disables |
| `LLM_API_KEY` | `""` | Optional Gemini API key; when empty/failing, deterministic fallback handles support queries |
| `LLM_MODEL` | `gemini-2.5-flash` | Gemini model ID for REST `generateContent` tool calling (`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro`, `gemini-2.0-flash`) |
| `DELAY_PAYMENT_THRESHOLD_SEC` | `180` | `created_at -> paid_at` delay threshold |
| `DELAY_PREP_THRESHOLD_SEC` | `600` | `accepted_at -> ready_at` prep threshold |
| `DELAY_NO_RIDER_THRESHOLD_SEC` | `180` | `ready_at -> assigned_at` threshold when no rider accepted |
| `DELAY_SLOW_ACCEPT_OFFERS` | `2` | Expired/rejected offers threshold for `SLOW_RIDER_ACCEPTANCE` |
| `DELAY_TRAVEL_BUFFER_SEC` | `180` | Excess travel buffer for `RIDER_TRAVEL_DELAY` |
| `RATE_LIMIT_ENABLED` | `true` | Enables Redis Lua token-bucket rate limiter |
| `SURGE_ENABLED` | `true` | Enables geohash demand/supply surge multiplier & high-surge dispatch load spreading |
| `BATCHING_ENABLED` | `true` | Enables conservative 2-order batching on capacity-2+ riders |
| `STALE_READY_MINUTES` | `15` | Auto-cancel unassigned `READY` orders older than N min (`STALE_UNASSIGNED`) |
| `STALE_UNPAID_MINUTES` | `30` | Auto-cancel unpaid `PLACED` orders older than N min (`PAYMENT_TIMEOUT`) |
| `STALE_ACCEPTED_MINUTES` | `60` | Auto-cancel `ACCEPTED` orders with no `READY` older than N min (`RESTAURANT_TIMEOUT`) |

---

## Authentication & Role Matrix

| Route | Unauth | `customer` | `restaurant` | `rider` | `admin` |
|---|---|---|---|---|---|
| `GET /health`, `GET /docs` | Yes | Yes | Yes | Yes | Yes |
| `POST /api/auth/register`, `/login` | Yes | Yes | Yes | Yes | Yes |
| `POST /api/eval/actors` (`EVAL_ENABLED=true`) | Yes | Yes | Yes | Yes | Yes |
| `POST /api/payments/webhook` (HMAC signed) | Yes | — | — | — | — |
| `POST /api/orders` | 401 | Own | 403 | 403 | 403 |
| `GET /api/orders`, `GET /api/orders/:id` | 401 | Own | Own | Assigned | Any |
| `POST /api/orders/:id/status` | 401 | 403 | `ACCEPTED`/`READY` (own) | `PICKED_UP`/`DELIVERED` (assigned) | Any legal |
| `POST /api/orders/:id/cancel` | 401 | Own (`PLACED`/`ACCEPTED`) | Own (`PLACED`/`ACCEPTED`) | 403 | Up to `READY` |
| `POST /api/payments/mock/:orderId/succeed` | 401 | Own | 403 | 403 | Any |
| `POST /api/riders/:id/location`, `/online`, `/offline` | 401 | 403 | 403 | Self (`:id`) | Presence only (`/online`, `/offline`) |
| `GET /api/riders/:id/offers`, `POST .../accept`, `.../reject` | 401 | 403 | 403 | Self (`:id`) | 403 |
| `GET /api/orders/:id/track` (SSE; Bearer or `?token=`) | 401 | Own | Own | Assigned | Any |
| `POST /api/support/ask` | 401 | Own | 403 | 403 | Any |
| `GET /api/admin/*`, `POST /api/support/classify` | 401 | 403 | 403 | 403 | Any |

---

## Error Format & Stable Machine Codes

Every error response (including validation, `404`, `413`, `500`, auth, and SSE setup failures before streaming begins) returns:
```json
{
  "error": {
    "code": "ILLEGAL_TRANSITION",
    "message": "Cannot transition order from DELIVERED to CANCELLED",
    "details": {},
    "request_id": "7f3c9f1a-..."
  }
}
```

| HTTP | Code | Meaning |
|---:|---|---|
| 400 | `BAD_REQUEST` / `VALIDATION_ERROR` | Invalid JSON, schema mismatch, or missing `Idempotency-Key` |
| 400 | `STALE_SIGNATURE` | Webhook timestamp `t` outside ±300 s window |
| 401 | `UNAUTHORIZED` / `INVALID_CREDENTIALS` | Missing/invalid JWT or wrong email/password |
| 401 | `INVALID_SIGNATURE` | Missing, malformed, or mismatched `X-Signature` HMAC |
| 403 | `FORBIDDEN` | Authenticated user lacks required role or resource ownership |
| 404 | `NOT_FOUND` / `ORDER_NOT_FOUND` / `OFFER_NOT_FOUND` / `RIDER_NOT_FOUND` / `RESTAURANT_NOT_FOUND` / `USER_NOT_FOUND` | Resource does not exist (or `/api/eval/actors` disabled) |
| 409 | `ILLEGAL_TRANSITION` | Transition disallowed by `TRANSITION_TABLE` or concurrently modified |
| 409 | `PAYMENT_REQUIRED` | Restaurant attempted `ACCEPTED` before `payment_status = 'paid'` |
| 409 | `OFFER_EXPIRED` | Offer already expired (per DB `now()`), rejected, cancelled, or claimed |
| 409 | `EMAIL_EXISTS` | Duplicate email on registration |
| 413 | `PAYLOAD_TOO_LARGE` | Request body exceeded `BODY_LIMIT_BYTES` |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same `Idempotency-Key` sent with a different request payload |
| 422 | `AMOUNT_MISMATCH` | Webhook `data.amount` does not match order `total` (neither major nor `× 100` minor units) |
| 502 | `WEBHOOK_DELIVERY_FAILED` | Mock payment provider failed to reach internal webhook |

---

## Design Decisions & Interpretations

1. **Payment gates `ACCEPTED`, webhook does not auto-accept**: `POST /api/payments/webhook` sets `payment_status = 'paid'` and computes `promised_eta_at`, keeping order status at `PLACED`. The restaurant explicitly transitions `PLACED -> ACCEPTED` (returning `409 PAYMENT_REQUIRED` if unpaid).
2. **Webhook status semantics (`200` duplicate vs `4xx` forged/stale/mismatch)**:
   - Replayed event `id`s return `200 {"received": true, "duplicate": true}` inside a transaction without side effects so payment providers stop retrying.
   - Missing/invalid `X-Signature` is verified against the **raw request bytes** *before* JSON parsing and returns `401 INVALID_SIGNATURE`. Old timestamps (`> 300 s`) return `400 STALE_SIGNATURE`.
   - `404` / `422` errors roll back the `payment_events` transaction so corrected retries with the same event ID are not permanently burned.
3. **`total` vs `delivery_fee`**: `orders.total` equals exact `sum(price * quantity)` with zero tax/fees mixed in so it matches payment webhook `data.amount` directly; surge/delivery fees are stored in `delivery_fee` and `surge_multiplier`.
4. **Seeded / silent riders expire after 60 s**: Riders seeded via `/api/eval/actors` start online in Redis GEO/lastseen with `seeded=1` (first real ping skips the >150 km/h teleport filter). If a rider does not ping for `OFFLINE_AFTER_SECONDS` (default 60 s), the offline sweeper removes them from `riders:geo`, sets `is_online=false`, and expires their pending offers.
5. **ETA Formula**:
   - Road distance = `haversineKm * 1.3`.
   - Speed = EMA-smoothed rider speed clamped to `8–35 km/h` (default `20 km/h`).
   - Pre-pickup: `rider->restaurant travel + max(0, remaining prep buffer) + restaurant->customer travel`. Before assignment (`eta_state = "searching"`), adds an assumed 5-minute pickup arrival buffer. After `PICKED_UP`: `rider->customer travel` only (clamped `0–60 s` within 100 m; never negative).
   - Output ETA is EMA-smoothed during tracking pings and also recomputed on read in `GET /api/orders/:id` if cached ETA is >10 s stale.

---

## API Reference & `curl` Examples

Assume `BASE="http://localhost:3000"` (or `https://<YOUR_LIVE_HOST>`).

### Health & Docs
```bash
curl -sS "$BASE/health"
curl -sS "$BASE/docs/json" | head -c 300
```

### Auth & Eval Seeding
```bash
# Register
curl -sS -X POST "$BASE/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"role":"customer","name":"Asha","email":"asha@example.com","password":"password123"}'

# Login
curl -sS -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"asha@example.com","password":"password123"}'

# Profile
curl -sS "$BASE/api/auth/me" -H "Authorization: Bearer $CUST_TOK"

# Seed eval actors (requires EVAL_ENABLED=true)
curl -sS -X POST "$BASE/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":5,"restaurants":1,"customers":2,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

### Orders
```bash
# Create order (Idempotency-Key required)
curl -sS -X POST "$BASE/api/orders" \
  -H "Authorization: Bearer $CUST_TOK" \
  -H "Idempotency-Key: order-key-001" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"$REST_ID\",\"items\":[{\"name\":\"Biryani\",\"price\":250,\"quantity\":2}],\"delivery\":{\"lat\":12.98,\"lng\":77.60}}"

# List orders (filtered to actor's scope)
curl -sS "$BASE/api/orders" -H "Authorization: Bearer $CUST_TOK"

# Get order details (+ payment_status, rider, eta_seconds, timeline)
curl -sS "$BASE/api/orders/$ORDER_ID" -H "Authorization: Bearer $CUST_TOK"

# Restaurant accepts -> prepares -> marks READY (status is case-insensitive & trims whitespace/hyphens; accepts `status`, `to_status`, or `state`: PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $REST_TOK" -H "Content-Type: application/json" -d '{"status":"ACCEPTED"}'
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $REST_TOK" -H "Content-Type: application/json" -d '{"status":"READY"}'

# Rider marks PICKED_UP -> DELIVERED
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOK" -H "Content-Type: application/json" -d '{"status":"PICKED_UP"}'
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOK" -H "Content-Type: application/json" -d '{"status":"DELIVERED"}'

# Cancel (customer/restaurant while PLACED/ACCEPTED; admin up to READY)
curl -sS -X POST "$BASE/api/orders/$ORDER_ID/cancel" \
  -H "Authorization: Bearer $CUST_TOK"
```

### Payments & OpenSSL Webhook Signing
```bash
# Option A: Trigger mock payment provider (posts real signed HTTP webhook internally)
curl -sS -X POST "$BASE/api/payments/mock/$ORDER_ID/succeed" \
  -H "Authorization: Bearer $CUST_TOK"

# Option B: Sign and send a webhook manually with openssl
SECRET="whsec_aiopen_r2_test"
BODY="{\"id\":\"evt_manual_1\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER_ID\",\"amount\":500}}"
TS=$(date +%s)
SIG=$(printf '%s' "${TS}.${BODY}" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "$BASE/api/payments/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"
```

### Riders & Dispatch Offers
```bash
# Rider GPS location ping (hot path = 1 Redis pipeline, 0 SQL queries)
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/location" \
  -H "Authorization: Bearer $RIDER_TOK" -H "Content-Type: application/json" \
  -d '{"lat":12.9725,"lng":77.5955,"speed":22,"heading":90}'

# Explicit presence controls
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/online" -H "Authorization: Bearer $RIDER_TOK"
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/offline" -H "Authorization: Bearer $RIDER_TOK"

# Poll pending unexpired offers & accept / reject
curl -sS "$BASE/api/riders/$RIDER_ID/offers" -H "Authorization: Bearer $RIDER_TOK"
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/offers/$OFFER_ID/accept" -H "Authorization: Bearer $RIDER_TOK"
curl -sS -X POST "$BASE/api/riders/$RIDER_ID/offers/$OFFER_ID/reject" -H "Authorization: Bearer $RIDER_TOK"
```

### Admin & Ops
```bash
curl -sS "$BASE/api/admin/invariants" -H "Authorization: Bearer $ADMIN_TOK"
curl -sS "$BASE/api/admin/riders/nearby?lat=12.9716&lng=77.5946&radius=5" -H "Authorization: Bearer $ADMIN_TOK"
curl -sS "$BASE/api/admin/delays" -H "Authorization: Bearer $ADMIN_TOK"
curl -sS "$BASE/api/admin/surge" -H "Authorization: Bearer $ADMIN_TOK"
curl -sS "$BASE/api/admin/metrics" -H "Authorization: Bearer $ADMIN_TOK"
curl -sS -X POST "$BASE/api/support/classify" \
  -H "Authorization: Bearer $ADMIN_TOK" -H "Content-Type: application/json" -d "{\"order_id\":\"$ORDER_ID\"}"
```

---

## Live SSE Tracking Contract (`GET /api/orders/:id/track`)

- **Auth**: `Authorization: Bearer <JWT>` **or** `?token=<JWT>` (for browser `EventSource`). Errors return standard JSON before headers hijack.
- **Reconnect Replay**: Send `Last-Event-ID` (or `?lastEventId=`) backed by Redis Stream (`MAXLEN ~100`, 24 h TTL).
- **Keepalive & Proxy Buffering**: Emits `: ping` every 15 s; sets `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`; `Caddyfile` disables buffering (`flush_interval -1`).
- **Throttling & Terminal Close**: `location` events throttle to ≤1/s per order. On `DELIVERED`/`CANCELLED`, emits terminal `delivered`/`cancelled` event and closes.

```bash
curl -N -H "Authorization: Bearer $CUST_TOK" "$BASE/api/orders/$ORDER_ID/track"
```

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

- **Tool-calling loop**: Uses `LlmProvider` (`GeminiProvider` via `x-goog-api-key` header + `LLM_MODEL`, 8 s timeout, max 4 iterations) over 5 ownership-enforced tools: `get_latest_order_for_customer`, `get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `get_delay_analysis`.
- **LLM Diagnostics (`GET /api/admin/metrics`)**: Exposes `llm_status` (`configured`, `model`, `calls`, `failures`, `last_ok_at`, `last_error_kind`, `last_error_detail` sanitized & capped at 200 chars — never logging keys or prompts) and `event_loop_lag` (`current_ms`, `smoothed_ms`, `p50_ms`, `p95_ms`, `max_ms`).
- **Valid `LLM_MODEL` values**: Use current Google AI Studio Gemini REST model IDs such as `gemini-2.5-flash` (default, fast + tool calling), `gemini-2.5-flash-lite`, `gemini-2.5-pro`, or `gemini-2.0-flash` (older `gemini-1.5-*` models may return 404).
- **Order resolution & prompt safety**: If `order_id` is omitted, extracts a UUID from `question` if present, else resolves to the customer's latest active order (or latest order). Missing and foreign orders both return `"I can't find that order."`. Order/item text is treated strictly as untrusted data.
- **Grounding & source reporting**: Response includes `"grounded": true` and `"source": "llm" | "fallback"`. Any non-negated status or numeric ETA mismatch in an LLM reply is replaced by the deterministic template.
- **Deterministic fallback**: Runs automatically when `LLM_API_KEY` is unset or on provider error/timeout (`"source": "fallback"`). Verify live Gemini + `llm_status` with `bash deploy/live-ai-check.sh "$BASE" --admin-token "$ADMIN_TOK"`.

```bash
curl -sS -X POST "$BASE/api/support/ask" \
  -H "Authorization: Bearer $CUST_TOK" \
  -H "Content-Type: application/json" \
  -d '{"question":"Where is my order?","order_id":"<ORDER_UUID>"}'
```

### Running One Real Gemini Call Locally
```bash
LLM_API_KEY=your_gemini_api_key LLM_MODEL=gemini-2.5-flash npm run dev
```

### Delay Classifier Reasons (`src/modules/support/delay.ts`)
`ON_TIME`, `PAYMENT_DELAY`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `SLOW_RIDER_ACCEPTANCE`, `RIDER_OFFLINE`, `RIDER_TRAVEL_DELAY`, `UNKNOWN`. Dominant contributor is selected by max elapsed delay minutes; background sweeper classifies every 30 s.

---

## Bonus Features (`RATE_LIMIT_ENABLED`, `SURGE_ENABLED`, `BATCHING_ENABLED` — All Default `true`)

All three bonuses can be toggled independently via env flags and preserve nearest-free-rider dispatch & zero-double-assignment guarantees:

### 1. Per-Principal Redis Lua Token-Bucket Rate Limiting (`RATE_LIMIT_ENABLED`)
- **Keying**: Authenticated routes key by `user.id` (never by IP, so graders behind one NAT IP do not throttle each other); unauthenticated `/api/auth/login` and `/api/auth/register` key by IP.
- **Exempt**: `/api/payments/webhook`, `/api/eval/actors`, `/health`, `/docs`, and `/api/orders/:id/track` (SSE).
- **Fail-open**: If Redis errors on `EVAL`, the limiter logs a warning and allows the request.
- **Headers & Error**: Emits `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and returns `429 RATE_LIMITED` + `Retry-After` on exhaustion.

| Bucket | Default Limit | Scope |
|---|---|---|
| `POST /api/riders/:id/location` | `100/s` (burst `200`) | `user.id` |
| `GET/POST /api/riders/:id/offers*` | `100/s` | `user.id` |
| `POST /api/orders` | `1000/min` | `user.id` |
| `POST /api/orders/:id/(status\|cancel)` | `2000/min` | `user.id` |
| `POST /api/support/ask` | `20/min` | `user.id` |
| `POST /api/auth/(login\|register)` | `30/min` | Client IP |
| All other endpoints | `6000/min` | `user.id` / IP |

Trigger `429` cleanly live: burst >20 `POST /api/support/ask` calls with `$CUST_TOK` (or >30 `/api/auth/login` calls per IP), or override `RATE_LIMIT_ORDERS_RPM=5` in `.env` for a low-limit order-creation demo probe (inspect `Retry-After` and `error.code == "RATE_LIMITED"`).

### 2. Surge-Aware Pricing & Dispatch (`SURGE_ENABLED`)
- Every 10 s (`surge.service.ts`), computes per-precision-5 geohash cell `demand` (`READY` unassigned + `ACCEPTED` paid orders) and `supply` (free slots `capacity - reserved_slots` across cell + 8 neighbors):
  $$\text{multiplier} = \text{clamp}\!\left(1 + 0.25 \cdot \left(\frac{\text{demand}}{\text{supply}} - 1\right),\; 1.0,\; 2.5\right)$$
  (smoothed via EMA `0.6 * raw + 0.4 * prev`, stored in Redis).
- **Pricing**: Applied to `delivery_fee = 25 * surge_multiplier` at order creation; `orders.total` stays exact item subtotal so payment webhooks match unchanged.
- **Dispatch**: When `surge_multiplier >= 1.5`, widens initial `GEOSEARCH` radius from 5 km to 8 km and spreads load among free candidates within 15% of the nearest rider by lowest `reserved_slots`. Below `1.5`, behavior is strictly nearest-first.
- **Admin endpoint**: `curl -sS "$BASE/api/admin/surge" -H "Authorization: Bearer $ADMIN_TOK"` returns tracked cells (`geohash`, `demand`, `supply`, `multiplier`).

### 3. Conservative 2-Order Batching (`BATCHING_ENABLED`)
- Before normal search, `findBatchCandidates()` looks for an online rider holding **exactly 1** unbatched active order (`READY` or `PICKED_UP`) with `reserved_slots < capacity` (so capacity-1 riders never batch) where:
  1. Drops are within `<= 1.0 km`.
  2. Pickup is same restaurant / `<= 150 m` (if existing order still `READY`) or `<= 150 m` of rider's current GPS (if already `PICKED_UP`).
  3. Detour is `<= nearestFreeRiderDist + 150 m`.
- Uses the exact same offer/accept/capacity-reservation path (`order -> offer -> rider`); `acceptOffer()` symmetrically links `batched_with` and `batch_id` on both orders (`FOR UPDATE SKIP LOCKED`), and `computeBatchedEta()` estimates pickup-both, nearer-drop-first legs.

Trigger live: create 2 orders from the same restaurant to nearby drops (<= 1.0 km) and verify `batched_with` & shared `batch_id` via `GET /api/orders/:id`.

---

## Running Tests, Smoke Test, and Concurrency Simulator

```bash
# 1. Start isolated test Postgres + Redis (uses tmpfs so production volumes are untouched)
npm run test:infra

# 2. Run all 10 sequential integration & race test suites
npm test

# 3. Smoke-test & contract-check a running instance (local or live URL)
bash scripts/smoke.sh https://<YOUR_LIVE_HOST>
bash scripts/contract-check.sh https://<YOUR_LIVE_HOST>

# 4. Run 100-rider / 300-order external concurrency simulator (supports --shape grader for 1 restaurant / 2 customers)
npm run simulate -- --base https://<YOUR_LIVE_HOST> --shape grader --riders 100 --orders 300 --minutes 2 --webhook-secret whsec_aiopen_r2_test --bonus-check
```

### Local 100-Rider / 300-Order Simulation Result (`docs/simulation-report.md`, `--shape grader`, Run `b42546b2`)
- **Result (Bonuses ON)**: **PASS** (`300 / 300` orders delivered in `117.9 s`, throughput `152.7 orders/min`; 1 restaurant, 2 customers, 100 riders)
- **Result (All Bonus Flags OFF, Run `86e29817`)**: **PASS** (`300 / 300` orders delivered in `120.1 s`, throughput `149.9 orders/min`, `0` batched, `0` surge, `0` violations)
- **Zero invariant violations**: `0` double assignments observed, `0` capacity breaches observed, `0` unexpected `429`s, `0` admin DB/Redis invariant violations
- **Security & idempotency**: `15 / 15` duplicate keys deduped, `15 / 15` forged webhooks rejected (401), `15 / 15` webhook replays deduped, `33 / 33` late accepts rejected (409 `OFFER_EXPIRED`)
- **Bonus checks (`--bonus-check`)**: Rate-limit probe `PASS` (`429` + `X-RateLimit-*`), Surge burst probe `PASS` (`2.50x`), `206 / 300` orders batched
- **READY → assigned latency**:
  - Overall `p50`: `709 ms`
  - Overall `p95`: `30721 ms` *(reflects ~11% deliberately ignored offers waiting one 30 s `OFFER_TTL_SECONDS` before moving to the next rider)*
  - Non-ignored orders (`n=273`): **`p50 = 647 ms`**, **`p95 = 1622 ms`**

---

## Deployment Guide (Always-On VPS + Caddy Auto-HTTPS)

1. **Provision a small always-on Ubuntu 22.04/24.04 VPS** (e.g. 2 vCPU / 2–4 GB RAM) and open ports `22`, `80`, `443` in firewall/security groups. Avoid sleep-on-idle free tiers or metered Redis hosts.
2. **Install Docker & Docker Compose plugin**:
   ```bash
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker $USER && newgrp docker
   ```
3. **Clone the repo & configure `.env`**:
   ```bash
   git clone <YOUR_REPO_URL> tomato-live && cd tomato-live
   cp .env.example .env
   ```
   Pick a hostname: either point an `A` record to your VPS public IP or use a free automatic DNS hostname like `<YOUR_VPS_IP>.sslip.io` (e.g., `203.0.113.10.sslip.io`) so Caddy can issue Let's Encrypt TLS certificates automatically.
   Edit `.env`:
   ```env
   NODE_ENV=production
   DOMAIN=203.0.113.10.sslip.io
   JWT_SECRET=<paste output of: openssl rand -hex 32>
   WEBHOOK_SECRET=whsec_aiopen_r2_test
   EVAL_ENABLED=true
   LLM_API_KEY=<optional Gemini key>
   ```
4. **Boot the production stack**:
   ```bash
   docker compose up -d --build
   docker compose logs -f app caddy
   ```
5. **Verify live deployment**:
   ```bash
   bash scripts/smoke.sh https://203.0.113.10.sslip.io
   npm run simulate -- --base https://203.0.113.10.sslip.io --riders 100 --orders 300 --minutes 2 --report-out docs/simulation-report.md
   ```
6. **Operations (logs, update, restart, backups, pre-submission reset)**:
   - Logs: `docker compose logs -f --tail=200 app`
   - Update & zero-guess deploy: `git pull && docker compose up -d --build`
   - Restart: `docker compose restart app`
   - Clean pre-submission reset (wipes Postgres, Redis, and Caddy volumes cleanly and rebuilds):
     ```bash
     bash scripts/reset-live.sh
     ```
   - Background stale-order sweeper (`staleCleanup.ts`) runs every 60 s (`FOR UPDATE SKIP LOCKED`, bounded batch of 100/tick) and cancels stuck unassigned `READY` (`STALE_READY_MINUTES=15`), unpaid `PLACED` (`STALE_UNPAID_MINUTES=30`), and timed-out `ACCEPTED` (`STALE_ACCEPTED_MINUTES=60`) orders through the standard state machine.
   - Postgres backup:
     ```bash
     docker compose exec -T postgres pg_dump -U tomato tomato_live > backup_$(date +%F).sql
     ```
7. **Keep-It-Up Until 31 Jan Checklist**:
   - Confirm `restart: always` on all 4 services in `docker-compose.yml` (`postgres`, `redis`, `app`, `caddy`).
   - Verify Docker log rotation is configured (`/etc/docker/daemon.json` with `max-size: "20m"`, `max-file: "5"`) and monitor disk (`df -h`) so Postgres WAL / logs never fill disk.
   - Verify Redis runs `--appendonly yes --maxmemory-policy noeviction` (prevents BullMQ eviction errors).
   - Add an external free HTTP ping check (e.g. UptimeRobot) on `https://<DOMAIN>/health` every 5 minutes.

---

## Deploy on Render Free Tier (Neon Postgres + Render Key Value)

Tomato Live also supports zero-cost evaluation hosting via [render.yaml](render.yaml) and [deploy/README-RENDER.md](deploy/README-RENDER.md) without breaking the VPS `docker-compose.yml` + Caddy deployment:

1. **Neon PostgreSQL (free)**: Use the **direct** connection string with `?sslmode=require` (keeps migration `pg_advisory_lock` working). `PG_POOL_MAX` defaults to `8`, idle sockets close cleanly without crashing, and startup retries transient Neon scale-to-zero cold-start errors with exponential backoff (`connectWithRetry()`).
2. **Render Key Value / Redis (free 25 MB)**: Supports both `redis://` and `rediss://` TLS (`maxRetriesPerRequest: null`), caps BullMQ `removeOnFail` (`25`) / event streams (`100`), caps per-order SSE replay streams (`MAXLEN ~ 50`, `2 h` TTL) and `riders:history_queue` (`LTRIM` max `2000`), logs `maxmemory-policy` at boot (warning if not `noeviction`), and self-heals GEO/lastseen/active orders + offers cache from PostgreSQL after key eviction or restart.
3. **Render Docker Web Service (`plan: free`)**: Binds `0.0.0.0:$PORT` (injected by Render, default `3000`), emits direct SSE anti-buffering headers without Caddy (`X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`), and sets `NODE_OPTIONS=--max-old-space-size=300` (measured **`110–113 MB` avg / `117 MB` peak process RSS** and **`~90.4 MiB` peak container memory** during the 100-rider/300-order simulation, safely inside the `512 MB` container ceiling).
4. **Keep-warm**: Add an UptimeRobot HTTP check on `https://<service>.onrender.com/health` every 5 minutes.

### Known Limits & Measured Capacity on Free Tiers (`LOW_RESOURCE_MODE=true`)
- **Idle spin-down & SSE drops**: Render's free Web Service sleeps after ~15 minutes without inbound HTTP traffic (cold wake takes ~20–50 s) and terminates long-lived SSE connections on sleep/restart. UptimeRobot every 5 min mitigates idle sleep (within monthly free instance hours), while reconnects use `Last-Event-ID`.
- **Neon cold-start latency & connection cap**: Neon's free tier scales compute to zero after 5 minutes of inactivity (~1–3 s wake latency on the first query) and enforces strict concurrent connection limits (`PG_POOL_MAX=5` with `LOW_RESOURCE_MODE=true` keeps headroom).
- **25 MB volatile Redis**: Render Key Value free tier provides 25 MB RAM with no disk persistence and may evict keys if overloaded or restarted. PostgreSQL remains authoritative for all orders, offers, capacity slots, and rider online flags; active riders automatically re-populate Redis GEO/state on their next 5 s ping.
- **CPU throttling & graceful overload guard**: Under `--cpus 0.25 --memory 512m`, `eval/actors` finishes in `328 ms` (`n=100`) / `763 ms` (`n=500`), container memory peaks at `~67 MiB`, and the 100-rider/300-order run completes `293/300` orders with `0` HTTP 5xx and `0` invariant violations. At extreme `--cpus 0.1 --memory 512m`, `eval/actors` still passes in `1.56 s` (`n=100`) / `2.40 s` (`n=500`), while 100 concurrent riders polling `/offers` saturate 1/10th CPU, queuing `pg_pool` until `HTTP 500` connection timeouts occur and `event_loop_lag` reaches `2.2 s`; the overload guard cleanly sheds non-critical `/api/admin/*` and `/api/support/*` routes (`503 OVERLOAD`, `Retry-After: 2`) while never shedding webhooks, location pings, offers, or order status transitions.
