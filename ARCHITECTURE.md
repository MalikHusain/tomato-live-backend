# Tomato Live — System Architecture

## 1. High-Level Module Architecture

```text
                        HTTPS / SSE (flush_interval -1 on /api/orders/*/track)
                                         │
                                    [ Caddy ]
                                         │
                                    [ Fastify ] (src/app.ts, ROLE=all|api)
       ┌──────────────┬──────────────┬───┴───────────┬──────────────┬──────────────┐
       ▼              ▼              ▼               ▼              ▼              ▼
  [ modules/     [ modules/     [ modules/      [ modules/     [ modules/     [ modules/
     auth ]        orders ]      payments ]       riders ]     tracking ]     support ]
       │              │              │               │              ▲              │
       │         stateMachine   raw-body HMAC    1 Redis pipe   SSE + ETA     LLM tools +
       │         + idempotency  + payment_events   (GEO/ZSET)  pub/sub bridge delay.ts
       │              │                                                            │
       └──────────────┴──────────────┬────────────────────────┬────────────────────┘
                                     ▼                        ▼
                               [ PostgreSQL ]            [ Redis ]
                          (Source of Truth: SQL     (GEO index, ZSET lastseen,
                           migrations + locks)       Streams, Pub/Sub, BullMQ)
                                                              ▲
                                                              │ ROLE=all|worker
                                                   [ modules/dispatch ]
                                                  (BullMQ Dispatch + Expiry
                                                   workers & 2s/3s DB sweepers)
```

One TypeScript codebase deploys either as a single combined process (`ROLE=all`) or independently scaled API (`ROLE=api`) and worker (`ROLE=worker`) containers sharing PostgreSQL and Redis.

---

## 2. Data Model (PostgreSQL + Redis)

### PostgreSQL (Source of Truth)
- `users(id, role, name, email, password_hash, lat, lng, created_at)`
- `riders(user_id PK, capacity, reserved_slots DEFAULT 0, is_online, last_seen_at)` — enforced by `CHECK (reserved_slots >= 0 AND reserved_slots <= capacity)`.
- `orders(id, customer_id, restaurant_id, items jsonb, total numeric, delivery_fee numeric, surge_multiplier numeric, delivery_lat, delivery_lng, status, payment_status, rider_id, dispatch_attempts, dispatch_state, dispatch_exclusion_reset_at, promised_eta_at, delay_reason, delay_evidence jsonb, version, ...)`
- `order_events(id, order_id, type, from_status, to_status, actor, payload jsonb, at)` — append-only timeline powering SSE, delay classification, and AI support.
- `offers(id, order_id, rider_id, status, created_at, expires_at, responded_at)` — protected by partial unique index `idx_offers_one_live_per_order ON offers(order_id) WHERE status IN ('pending', 'accepted')`.
- `idempotency_keys(customer_id, key, request_hash, order_id, response jsonb, created_at, PRIMARY KEY (customer_id, key))`
- `payment_events(event_id PRIMARY KEY, order_id, type, amount, received_at)`
- `rider_location_history(rider_id, lat, lng, at)`

### Redis Keyspace
- `riders:geo` (`GEO`) — online rider coordinates queried via `GEOSEARCH`
- `riders:lastseen` (`ZSET`) — score = epoch ms of last ping, scanned by offline sweeper
- `rider:<id>` (`HASH`) — last `lat`, `lng`, `speed`, `heading`, `ts`, `online`, `seeded`
- `rider:<id>:active_orders` (`SET`) — active `orderId`s triggering live location fan-out
- `riders:history_queue` (`LIST`) — batched GPS buffer drained every 5 s to Postgres
- `order:events:<orderId>` (`PUBSUB`) — cross-instance realtime order channel
- `order:stream:<orderId>` (`STREAM`, `MAXLEN ~100`, 24 h TTL) — SSE `Last-Event-ID` replay log
- `order:<orderId>:eta` (`HASH`) — cached `eta_seconds`, `eta_at`, `eta_state`, `updated_at_ms`
- `${BULLMQ_PREFIX}:tomato-dispatch` & `tomato-offer-expiry` — BullMQ queues (`appendonly yes`, `noeviction`)

---

## 3. Order State Machine (`src/modules/orders/stateMachine.ts`)

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED : restaurant / admin (requires payment_status=paid)
  PLACED --> CANCELLED : customer / restaurant / admin
  ACCEPTED --> READY : restaurant / admin (enqueues dispatch)
  ACCEPTED --> CANCELLED : customer / restaurant / admin (refunds payment)
  READY --> PICKED_UP : assigned rider / admin
  READY --> CANCELLED : admin only (cancels offers, releases slot)
  PICKED_UP --> DELIVERED : assigned rider / admin (releases slot)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Every transition enters `transitionOrder()`, locks `orders` (`SELECT ... FOR UPDATE`), validates `TRANSITION_TABLE[from][to]`, checks `payment_status === 'paid'` before `ACCEPTED`, performs an optimistic conditional `UPDATE ... WHERE id = $1 AND status = $2`, inserts an `order_events` row, and publishes realtime events.

---

## 4. Dispatch Under Concurrency

### Sequence Diagram

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant API as Fastify API
  participant PG as PostgreSQL
  participant Q as BullMQ (Redis)
  participant W as Dispatch Worker
  participant GEO as Redis GEO
  participant D as Rider

  R->>API: POST /api/orders/:id/status (READY)
  API->>PG: TX: lock order FOR UPDATE, set status=READY, dispatch_state='pending', log event
  API-->>Q: enqueue dispatch-<orderId> (after commit)
  API-->>R: 200 READY

  Q->>W: deliver dispatch job
  W->>GEO: GEOSEARCH riders:geo 5km -> 8km -> 10km (COUNT 50, fallback COUNT 200)
  W->>PG: TX (lock order -> offer -> rider):<br/>1) SELECT order FOR UPDATE (READY, rider_id IS NULL)<br/>2) SELECT live offer FOR UPDATE (none)<br/>3) UPDATE riders SET reserved_slots=reserved_slots+1 WHERE is_online AND reserved_slots<capacity<br/>4) INSERT offer (pending, expires_at = now() + OFFER_TTL_SECONDS)
  W-->>Q: schedule delayed expire-<offerId> (TTL)
  W-->>D: publish offer event

  D->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: TX (lock order -> offer -> rider):<br/>verify offer.status='pending' AND expires_at > now()<br/>UPDATE orders SET rider_id=$r WHERE rider_id IS NULL AND status='READY'<br/>UPDATE offers SET status='accepted'
  API-->>D: 200 accepted
```

### Three Layers Against Double Assignment
1. **Order Row Lock (`SELECT ... FROM orders WHERE id = $1 FOR UPDATE`)**: Serializes dispatch attempts, offer acceptance, offer expiry, and order cancellation on the same order.
2. **Partial Unique Index (`idx_offers_one_live_per_order`)**: `CREATE UNIQUE INDEX ... ON offers (order_id) WHERE status IN ('pending', 'accepted')` makes two live offers or two accepted offers structurally impossible in Postgres.
3. **Conditional Order Update (`UPDATE orders SET rider_id = $1 ... WHERE id = $2 AND rider_id IS NULL AND status = 'READY'`)**: Returns 0 rows and aborts cleanly if an order was assigned or cancelled concurrently.

### Capacity Reservation & Fixed Lock Ordering
- `reserved_slots` represents `pending offers + accepted-but-undelivered orders`.
- Allocation uses an atomic conditional `UPDATE riders SET reserved_slots = reserved_slots + 1 WHERE user_id = $1 AND is_online = true AND reserved_slots < capacity RETURNING user_id` backed by the table `CHECK (reserved_slots >= 0 AND reserved_slots <= capacity)`.
- Every write transaction acquires locks in the canonical order **`order -> offer -> rider`**, eliminating cross-transaction deadlocks.
- Slots are released **exactly once** inside the same transaction that moves a pending offer to `expired`/`rejected`/`cancelled`, or an assigned order to `DELIVERED`/`CANCELLED`.

### Accept After Timeout (DB Clock Authority)
- Inside `acceptOffer()`, PostgreSQL evaluates `offer.status === 'pending' && offer.expires_at > now()` using the database server clock while holding row locks on `orders` and `offers`.
- Even if BullMQ delayed jobs or the 2 s expiry sweeper have not executed yet, a late `accept` immediately fails with `409 OFFER_EXPIRED`, preventing a stale rider from stealing a re-queued order.

### Rider Offers Read Cache (`src/common/offersCache.ts`)
- **Why cache**: 100 online riders polling `GET /api/riders/:id/offers` every `300–900 ms` generate `111–333` 4-table `JOIN` queries/sec against Postgres, most returning `[]`. Serving polls from Redis (`rider:<id>:offers_cache`, `15 s` TTL) cuts idle and warm polling to **0 Postgres queries** and drops Postgres CPU by >3× under load.
- **Invalidation**: `invalidateRiderOffersCache(riderId)` pipelines `INCR rider:<id>:offers_ver`, `EXPIRE offers_ver 3600`, and `DEL rider:<id>:offers_cache` immediately after commit across all 5 mutations that change a rider's pending set: offer creation (`publishCreatedOffer`), `acceptOffer`, `rejectOffer`, `expireOffer` / `expireOffersForRider`, and `CANCELLED` in `transitionOrderWithClient` `afterCommit`.
- **Why Lua check-and-set (`SET_IF_VER_UNCHANGED_LUA`)**: On a cache miss, `readCachedRiderOffers()` snapshots `offers_ver` *before* querying Postgres. When `writeCachedRiderOffersIfUnchanged()` runs after Postgres returns, a Lua `EVAL` checks that `offers_ver` still matches the pre-query version before calling `SET`. If an offer was created, accepted, rejected, expired, or cancelled while the slow Postgres read was in flight, `offers_ver` has already incremented and the stale snapshot is discarded.
- **Why Postgres stays the authority & stale/error handling**: The cache is strictly a read-through acceleration layer. All state transitions (`acceptOffer`, `rejectOffer`, `expireOffer`) still lock `orders` and `offers` `FOR UPDATE` in Postgres and verify `status` + `expires_at > now()`. On every cache hit, `readCachedRiderOffers()` filters `Date.parse(expires_at) > Date.now()` in memory (so expired offers disappear immediately before the 2 s expiry sweeper runs) and recomputes `distance_km` from the rider's latest Redis `rider:<id>` ping; a `15 s` TTL bounds worst-case drift, and any Redis `FLUSHALL` or error fails open cleanly to Postgres and repopulates the cache.

---

## 5. Location Writes & Presence at Scale

### Throughput Math (50,000 orders/day)
- **Peak fleet**: 5,000 active online riders pinging every 5 s = **1,000 pings/sec**.
- **Hot path (`ingestRiderLocation`)**: **0 Postgres queries**. Executes 1 Redis read pipeline (`HGETALL` + `SMEMBERS`) and 1 Redis write pipeline (`GEOADD`, `ZADD`, `HSET`, conditional `RPUSH`/`PUBLISH`) — roughly 4–6 Redis commands (~6,000 ops/sec, ~3 MB RAM for 5,000 riders).
- **History batching**: `flushLocationHistoryBatch()` drains `riders:history_queue` every 5 s via one multi-row `UNNEST` `INSERT` (~0.2 queries/sec vs. 1,000/sec). Active deliveries persist every ping; idle riders sample 1-in-6. Retention deletes rows > 24 h.
- **Jump filter & eval seeding**: Eval-seeded riders start with `seeded=1`, so their initial real ping bypasses the teleport check (`>5 km && >150 km/h` only when previous ping `<30 s` ago). Stale out-of-order pings (`ts < lastTs`) return `200 { ok: true, status: 'stale', ignored: true }`.
- **O(log N) offline sweep**: Every 5 s, `sweepOfflineRiders()` queries `ZRANGEBYSCORE riders:lastseen -inf (now - OFFLINE_AFTER_SECONDS*1000)` and claims each rider atomically with `ZREM` (`1` = claimed) before marking `is_online=false` and calling `expireOffersForRider()`. Active already-accepted orders are flagged in logs for ops rather than dropped.

---

## 6. Live SSE Tracking & ETA

- **Ref-counted pub/sub (`tracking.service.ts`)**: One shared ioredis subscriber connection subscribes to `order:events:<orderId>` only when local subscriber count moves `0 -> 1` and unsubscribes on `1 -> 0` (capped at 20 clients/order).
- **Proxy safety**: Routes call `reply.hijack()`, flush headers (`X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`), emit 15 s `: ping` heartbeats, and Caddy configures `flush_interval -1` on `/api/orders/*/track`.
- **Reconnect replay**: Events append to `order:stream:<orderId>` (`MAXLEN ~100`), so `Last-Event-ID` replays missed events before sending the `snapshot` frame.
- **ETA (`eta.service.ts`)**: Road factor `1.3 × haversineKm`, EMA-smoothed speed clamped `8–35 km/h` (default `20`), EMA-smoothed ETA recomputed per ping for subscribed orders and on read if cached > 10 s stale.

---

## 7. Payment Webhook Security

- Encapsulated Fastify plugin (`payments.routes.ts`) replaces the JSON parser with a buffer parser preserving `request.rawBody`.
- A `preValidation` hook runs `verifyWebhookSignature()` *before* `JSON.parse` or Zod schema validation (so forged garbage payloads return `401 INVALID_SIGNATURE`, not `400`).
- Verifies `t=<unix>,v1=<hex>` within ±300 s (`400 STALE_SIGNATURE`) using `crypto.timingSafeEqual` on `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw>")`.
- Deduplicates `event_id` inside the same Postgres transaction via `INSERT INTO payment_events ... ON CONFLICT DO NOTHING`; `404`/`422` rolls back cleanly so corrected retries succeed, while replayed valid IDs return `200 { received: true, duplicate: true }` with zero state mutation.

---

## 8. AI Support Grounding & Delay Classifier

- **Tool loop (`support.service.ts`)**: Up to 4 tool-call turns against `LlmProvider` (`GeminiProvider` with 8 s timeout or `MockLlmProvider` in tests) using 5 ownership-enforced read tools (`get_latest_order_for_customer`, `get_order_status`, `get_order_timeline`, `get_rider_location_and_eta`, `get_delay_analysis`).
- **Grounding guard & fallback**: System prompt treats order text as untrusted data. `isAnswerGrounded()` enforces tool execution, checks non-negated status and ETA consistency against live data, and falls back to deterministic keyword templates whenever `LLM_API_KEY` is absent, fails, or fails grounding.
- **Delay classifier (`delay.ts`)**: Pure deterministic classifier evaluating real DB timestamps (`PAYMENT_DELAY`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `SLOW_RIDER_ACCEPTANCE`, `RIDER_OFFLINE`, `RIDER_TRAVEL_DELAY`, `ON_TIME`, `UNKNOWN`), persisted every 30 s for overdue/delivered orders.

---

## 9. Failure Modes & 10x Scale Plan

### Failure Modes & Recovery
- **Redis restart**: BullMQ jobs are ephemeral, while `orders` (`READY` + `rider_id IS NULL`) and `offers` persist in Postgres. On recovery, `sweepUnassignedReadyOrders()` (3 s) and `sweepExpiredOffers()` (2 s) repair dispatch state automatically; riders repopulate `riders:geo` on their next 5 s ping. Redis runs `--appendonly yes --maxmemory-policy noeviction` so queues never drop keys under memory pressure.
- **Worker crash mid-transaction**: Postgres transaction rolls back uncommitted `reserved_slots` increments and `offers` inserts; the BullMQ stall detector or 3 s ready sweeper retries cleanly.
- **Duplicate queue delivery**: Dispatch and expiry handlers lock `orders` / `offers` `FOR UPDATE` and exit cleanly when state has already moved.
- **Graceful shutdown (`SIGTERM`/`SIGINT`)**: Stops HTTP + closes SSE streams first (`app.close()`), drains BullMQ workers & stops sweepers (`stopDispatchWorkers()`, `stopDelayClassifierWorker()`), drains remaining buffered GPS pings to Postgres (`stopRiderPresenceWorkers()`), then closes Redis and Postgres pools.

### Deployment Topology (Azure Student VM)
```text
Azure NSG (22, 80, 443) -> Ubuntu 24.04 LTS (Standard_B2als_v2: 2 vCPU, 4 GB RAM + 2 GB swap)
  ├── Docker log rotation (/etc/docker/daemon.json: json-file 20m × 5)
  ├── caddy (ports 80/443, automatic Let's Encrypt TLS for 172.198.76.251.sslip.io)
  │     └── Volumes: caddy_data, caddy_config (preserved across scripts/reset-live.sh)
  ├── app (Node 20, ROLE=all, --max-old-space-size=1024, restart: always)
  ├── postgres:16-alpine (127.0.0.1:5433 loopback only, volume pgdata, restart: always)
  └── redis:7-alpine (127.0.0.1:6380 loopback only, appendonly yes, noeviction, volume redisdata)
```

### Capacity and Limits
- **Burstable `B`-series CPU credits**: `Standard_B2als_v2` accrues CPU credits during steady/idle traffic and spends banked credits to burst up to 2 full vCPUs under 100-rider/300-order simulations (`591 ms` non-ignored p50); sustained high baseline load would eventually drain credits down to baseline CPU.
- **Single-VM blast radius**: All 4 containers co-locate on one host (eliminating cross-network DB/Redis hops, but sharing VM RAM/disk/CPU). UptimeRobot `/health` monitoring, `pg_dump` backups, and `fail2ban` protect single-host availability.
- **Horizontal scale-out path**: Split `ROLE=api` and `ROLE=worker` containers across multiple hosts behind managed PostgreSQL + PgBouncer and managed Redis/Cluster; Redis pub/sub (`order:events:<id>`) already bridges SSE across multiple API replicas.

### 10x Scale Plan (500,000 orders/day, ~50,000 riders)
1. Split API (`ROLE=api`) and dispatch workers (`ROLE=worker`) across separate stateless replicas behind a load balancer.
2. Shard Redis location keys by `city_id` / coarse geohash (`riders:geo:<city>`, `riders:lastseen:<city>`) across a Redis Cluster so single-shard GEO writes stay ~1,000–2,000/sec.
3. Add PgBouncer transaction pooling in front of Postgres, move analytics/delay reads to a read replica, and partition `order_events` and `rider_location_history` by week.

---

## 10. Bonus Subsystems (`RATE_LIMIT_ENABLED`, `SURGE_ENABLED`, `BATCHING_ENABLED`)

1. **Redis Lua Token Bucket (`src/common/rateLimit.ts`)**: Runs a single atomic `redis.eval` script in Fastify `onRequest`, decoding valid JWTs to key authenticated routes by `u:<userId>` (preventing multi-user IP collisions from shared graders) and auth routes by `ip:<ip>`. Exempts `/api/payments/webhook`, `/api/eval/actors`, `/health`, `/docs`, and SSE `/track`, and fails open on Redis exceptions. Location ingestion incurs at most one extra Redis round trip and zero SQL.
2. **Geohash Surge Pricing & Dispatch (`src/modules/dispatch/surge.service.ts`)**: Background worker recomputes precision-5 geohash cells every 10 s (`demand / (cell + neighbor free slots)`), storing EMA-smoothed multipliers `[1.0, 2.5]` in Redis. Applied at order creation strictly to `delivery_fee` so `orders.total` matches payment webhooks; high-surge dispatch (`>= 1.5`) widens initial radius to 8 km and spreads load within a 15% distance band.
3. **Conservative 2-Order Batching (`src/modules/dispatch/batching.service.ts`)**: Pre-filters online riders holding 1 unbatched order (`reserved_slots < capacity`) with <=1.0 km drop separation and <=150 m pickup/detour bounds, reuses `tryOfferCandidate()` and `acceptOffer()` unmodified for all invariants, links `batched_with`/`batch_id` on accept via `FOR UPDATE SKIP LOCKED`, and computes multi-stop pickup-both/nearer-drop-first ETA (`computeBatchedEta()`).
