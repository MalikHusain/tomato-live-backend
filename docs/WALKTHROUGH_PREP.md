# Tomato Live — 20-Minute Walkthrough Q&A Prep (30 Questions)

Use these concise, file-grounded answers during your walkthrough.

---

### 1. How do you prevent double assignment under concurrency?
Three independent layers in PostgreSQL (`src/modules/dispatch/dispatch.service.ts` + `src/db/migrations/001_init.sql`):
1. `attemptDispatchForOrder()` and `acceptOffer()` both acquire `SELECT ... FROM orders WHERE id = $1 FOR UPDATE`, serializing dispatch and accept on that order.
2. The partial unique index `idx_offers_one_live_per_order` on `offers(order_id) WHERE status IN ('pending', 'accepted')` makes Postgres itself reject any second live or accepted offer (`23505`).
3. `acceptOffer()` finishes with a conditional `UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = $2 AND rider_id IS NULL AND status = 'READY'` and rolls back if rowCount is `0`.

### 2. Why did you add a partial unique index instead of just relying on `FOR UPDATE`?
`FOR UPDATE` protects transactions while active, whereas `idx_offers_one_live_per_order` (`001_init.sql`) is a structural invariant enforced even across separate code paths, bugs, or migrations—Postgres physically cannot store two `pending`/`accepted` offers for the same `order_id`.

### 3. How do you prevent a rider from exceeding their carrying capacity?
In `attemptDispatchForOrder()` (`src/modules/dispatch/dispatch.service.ts`), we use an atomic conditional update instead of read-then-write:
```sql
UPDATE riders SET reserved_slots = reserved_slots + 1
WHERE user_id = $1 AND is_online = true AND reserved_slots < capacity
RETURNING user_id
```
If two orders race for the rider's last slot, one gets 0 rows and moves to the next candidate. Table constraint `CHECK (reserved_slots >= 0 AND reserved_slots <= capacity)` enforces the ceiling in Postgres (`001_init.sql`).

### 4. What happens when a rider tries to accept an offer after the 30 s timeout?
In `acceptOffer()` (`src/modules/dispatch/dispatch.service.ts`), we lock the order and offer `FOR UPDATE` and check `expires_at > now()` evaluated **using PostgreSQL's clock**. Even if the BullMQ delayed expiry job or the 2 s `sweepExpiredOffers()` has not run yet, Postgres sees `expired = true`, returns `409 OFFER_EXPIRED`, immediately calls `expireOffer()`, and re-enqueues dispatch for the next rider.

### 5. Why must the database clock decide offer expiry instead of Node.js `Date.now()`?
Clock skew across API/worker containers or GC/event-loop pauses in Node.js could cause an API node to think an offer is still valid while a worker already expired it on Postgres time. Using `expires_at > now()` inside the `acceptOffer()` SQL query gives a single authoritative clock across all replicas.

### 6. Why do all transactions use a fixed lock ordering (`order -> offer -> rider`)?
If transaction A locked `rider` then `order` (e.g., offer dispatch) while transaction B locked `order` then `rider` (e.g., `transitionOrder()` cancelling or delivering an order), concurrent load would trigger PostgreSQL deadlocks (`40P01`). Locking **`order -> offer -> rider`** everywhere guarantees deadlock freedom (`dispatch.service.ts`, `stateMachine.ts`).

### 7. Why never dispatch synchronously inside `POST /api/orders/:id/status`?
Dispatching inside the HTTP handler would hold locks during `GEOSEARCH` and retry loops, inflate request tail latency, and lose unretried assignments if the HTTP worker crashes. Instead, `transitionOrder()` marks `dispatch_state = 'pending'` inside the transaction and `onOrderReady()` enqueues a BullMQ job `dispatch-${orderId}` after commit, backed by `sweepUnassignedReadyOrders()` every 3 s.

### 8. What happens if all nearby riders ignore or reject an order?
When `findNearestRiders()` minus already-offered riders returns empty while online riders exist, `attemptDispatchForOrder()` writes `dispatch_exclusion_reset_at = now() + DISPATCH_EXCLUSION_COOLDOWN_SECONDS` (5 s) and schedules a delayed retry. After the cooldown, previous non-accepted `offers` before that reset timestamp no longer block re-offering, and `COUNT 50` expands to `COUNT 200` across 5 -> 8 -> 10 km radii before backing off.

### 9. Why use PostgreSQL raw SQL (`pg`) instead of an ORM like Prisma/TypeORM?
Dispatch safety depends on exact lock ordering (`SELECT ... FOR UPDATE`), conditional updates checking `rowCount`, partial unique indexes, `ON CONFLICT DO NOTHING` atomic idempotency/webhook dedupe, and multi-row `UNNEST` location inserts (`withTx` in `src/db/pool.ts`). Raw SQL makes lock boundaries and round-trips completely explicit.

### 10. How does `POST /api/orders` guarantee concurrent idempotency?
In `createOrderIdempotent()` (`src/modules/orders/orders.service.ts`), we normalize the request body into a canonical SHA-256 `request_hash` and run `INSERT INTO idempotency_keys ... ON CONFLICT (customer_id, key) DO NOTHING` inside the order transaction. Out of 20 concurrent requests with the same key, 1 inserts and returns `201`, while the remaining 19 fetch the existing `idempotency_keys` row: matching hash returns `200` + `Idempotent-Replay: true`, differing hash raises `422 IDEMPOTENCY_KEY_REUSED`.

### 11. Where does order state machine validation live, and how is it kept concurrency-safe?
All transitions go through `TRANSITION_TABLE` and `transitionOrder()` in `src/modules/orders/stateMachine.ts`. Every status change locks the order row, checks role/ownership and `TRANSITION_TABLE[from][to]`, checks `payment_status === 'paid'` for `ACCEPTED`, and performs an optimistic `UPDATE orders SET status = $2, version = version + 1 ... WHERE id = $1 AND status = $3` alongside inserting `order_events`.

### 12. How do 5-second rider GPS pings scale without overloading PostgreSQL?
`ingestRiderLocation()` (`src/modules/riders/riders.service.ts`) performs **0 SQL queries** on steady-state pings: only one Redis read pipeline and one Redis write pipeline (`GEOADD riders:geo`, `ZADD riders:lastseen`, `HSET rider:<id>`, conditional `RPUSH`/`PUBLISH`). History is drained every 5 s by `flushLocationHistoryBatch()` in a single `UNNEST` `INSERT` (all pings for active deliveries; 1-in-6 sampled for idle riders).

### 13. Why use a Redis `ZSET` (`riders:lastseen`) alongside `riders:geo`?
Redis `GEO` stores coordinates but has no per-member TTL. Pairing it with `riders:lastseen` (scored by timestamp ms) lets `sweepOfflineRiders()` find stale riders in `O(log N + K)` via `ZRANGEBYSCORE` and atomically claim each offline rider via `ZREM` across multiple worker replicas.

### 14. Why does the teleport jump filter have a `seeded=1` bypass?
Eval/grading tools call `POST /api/eval/actors` (which scatters seeded coordinates around `near`) and immediately send the rider's real starting coordinates 1 s later—which can exceed 150 km/h implied speed. `seedEvalActors()` sets `seeded=1` in `rider:<id>`, and `ingestRiderLocation()` skips the jump filter on that first real ping (or if `dt > 30 s`), clearing `seeded`.

### 15. How do you ensure a forged webhook with invalid JSON still returns `401` instead of `400`?
In `src/modules/payments/payments.routes.ts`, an encapsulated content-type parser stores `request.rawBody`, and a `preValidation` hook runs `verifyWebhookSignature()` directly on `request.rawBody` *before* `JSON.parse()` or Fastify Zod validation runs. Re-serializing JSON before HMAC is never done.

### 16. Why do duplicate webhooks return `200` while forged/stale webhooks return `4xx`?
Payment webhooks are at-least-once deliveries: returning `200 { received: true, duplicate: true }` (deduped atomically via `INSERT INTO payment_events ... ON CONFLICT DO NOTHING` in `processPaymentWebhook()`) stops provider retries cleanly, whereas `401 INVALID_SIGNATURE` and `400 STALE_SIGNATURE` reject spoofed or >300 s replayed payloads immediately. Failed `404`/`422` validations roll back the `payment_events` row so corrected retries succeed.

### 17. Why does `orders.total` exclude delivery fees and surge?
Because external payment providers and webhooks send `data.amount` equal to item subtotal (`sum(price * quantity)`). Keeping `delivery_fee` and `surge_multiplier` in separate columns (`orders.service.ts`) prevents `422 AMOUNT_MISMATCH` during `processPaymentWebhook()` (`payments.service.ts`).

### 18. Why choose SSE over WebSockets for live order tracking?
Order tracking (`GET /api/orders/:id/track`) is server-to-client unidirectional streaming with built-in HTTP auth, automatic browser reconnection, `Last-Event-ID` replay, trivial `curl -N` debuggability, and clean HTTP/2 multiplexing through Caddy (`flush_interval -1`).

### 19. How does SSE work across multiple API instances without leaking Redis subscriptions?
`openOrderSseStream()` and `addSubscriber()` (`src/modules/tracking/tracking.service.ts`) use one shared `createRedisClient('sse-sub')` connection with a reference-counted `subscribersByOrder` map: `SUBSCRIBE order:events:<orderId>` runs only when local clients move `0 -> 1`, and `UNSUBSCRIBE` runs when `1 -> 0`. Location frames are throttled to ≤1/s per order, and `Last-Event-ID` replays missed events from Redis Stream `order:stream:<orderId>`.

### 20. How is ETA calculated and kept smooth without subscribers?
`computeEta()` (`src/modules/tracking/eta.service.ts`) uses `1.3 × haversineKm` divided by EMA-smoothed rider speed clamped to `8–35 km/h` (default `20`), combining pickup travel + remaining prep buffer + drop travel pre-pickup, and drop travel post-pickup (with EMA smoothing on the ETA output). `getOrderDetails()` (`orders.service.ts`) also calls `recomputeAndStoreOrderEta()` if cached `updated_at_ms` is > 10 s stale.

### 21. Why `reply.hijack()` on SSE and `X-Accel-Buffering: no` / Caddy `flush_interval -1`?
Fastify's normal lifecycle buffers responses until the handler returns, and reverse proxies (Nginx/Caddy) buffer HTTP chunks for compression/batching. Calling `reply.hijack()` gives direct socket writes via `reply.raw`, while `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`, and `flush_interval -1` force immediate chunk delivery.

### 22. How does the AI support agent prevent hallucinating status or falling for prompt injection?
`askSupport()` (`src/modules/support/support.service.ts`) loops against `LlmProvider` (`llm.ts`) with ownership-checked DB/Redis read tools, prompts the model to treat all text inside orders/items as untrusted data, then runs negation-aware `isAnswerGrounded()` on the model's reply. If no tool was called, or if any non-negated status/ETA disagrees with live DB state, it discards the LLM reply and renders the deterministic template—while always returning the DB `status` field.

### 23. What happens when `LLM_API_KEY` is missing or Gemini times out?
`askSupport()` catches timeouts/errors (8 s per call) or skips the LLM when `LLM_API_KEY` is empty and routes keyword intent (`where`/`eta`/`track` vs `late`/`delay`/`why`) through the exact same live tools into deterministic template responses with `grounded: true`. Missing and foreign orders both return `"I can't find that order."` so order existence is never leaked.

### 24. How does the delay classifier pick a delay reason?
`classifyOrderDelay()` (`src/modules/support/delay.ts`) inspects timestamps across `created_at`, `PAYMENT_SUCCEEDED`, `accepted_at`, `ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `promised_eta_at`, offer rejections/expiries, and `RIDER_OFFLINE_WARNING` events, computes excess seconds past each configurable threshold, and picks the dominant contributor by time lost (persisted every 30 s by `sweepLateAndDeliveredOrders()`).

### 25. What happens if Redis restarts or loses memory?
PostgreSQL holds all durable truth (`orders`, `offers`, `reserved_slots`, `order_events`). After Redis recovers: `sweepUnassignedReadyOrders()` (3 s) and `sweepExpiredOffers()` (2 s) repair any lost BullMQ dispatch/expiry jobs, and online riders repopulate `riders:geo` + `riders:lastseen` on their next 5 s ping. Production Redis also runs `--appendonly yes --maxmemory-policy noeviction` (`docker-compose.yml`).

### 26. What happens if a dispatch worker crashes mid-dispatch?
Offer creation and slot reservation live in one Postgres transaction (`attemptDispatchForOrder`), so a crash rolls back both `offers` and `reserved_slots` cleanly. The orphaned order stays `READY` with `rider_id IS NULL`, and BullMQ retry or `sweepUnassignedReadyOrders()` assigns it within 3 s.

### 27. Why pass `ROLE=all|api|worker` instead of hardcoding separate codebases?
Keeping HTTP/SSE (`api`) and BullMQ dispatch/presence/delay workers (`worker`) decoupled behind module entrypoints lets one container run locally or on a small VPS (`ROLE=all`), while allowing independent horizontal scaling of stateless API nodes vs worker pools (`startDispatchWorkers()`, `startRiderPresenceWorkers()`, `startDelayClassifierWorker()` in `src/server.ts`) without duplicating code.

### 28. How does graceful shutdown prevent dropped SSE connections or lost GPS history?
On `SIGTERM`/`SIGINT`, `src/server.ts` executes: (1) `app.close()` (stops new connections and triggers `preClose -> closeTrackingSubscribers()`), (2) `stopDelayClassifierWorker()` + `stopDispatchWorkers()` (drains in-flight BullMQ jobs and stops sweepers), (3) `stopRiderPresenceWorkers()` (flushes remaining buffered pings from `riders:history_queue` to Postgres), (4) `redis.quit()` + `closePool()`.

### 29. How does your simulator prove zero double assignment and test late accepts externally?
`src/scripts/simulate.ts` calls only public HTTP APIs: it records every `rider_id` returned on `/accept` and cross-checks final `GET /api/orders/:id` across all 300 orders (`seenRiderByOrder`), tracks live rider `heldOrders.size <= capacity`, deliberately ignores ~10% of offers, fires scheduled `POST /accept` at `expires_at + 1.2 s` verifying `409 OFFER_EXPIRED`, and optionally asserts `/api/admin/invariants` reports `0` violations.

### 30. What would you change first at 10x scale (500,000 orders/day)?
1. Run `ROLE=api` and `ROLE=worker` as separate autoscaled services behind PgBouncer.
2. Shard `riders:geo:<city>` and `riders:lastseen:<city>` by city/geohash across a Redis Cluster.
3. Offload `GET /api/admin/delays` and historical queries to a PostgreSQL read replica and partition `order_events` and `rider_location_history` by time.

---

### Bonus Questions (Phase 10)

### 31. Why implement the rate limiter as an atomic Redis Lua token bucket?
A naive Redis `INCR` + `EXPIRE` fixed-window counter has race conditions between increment and TTL creation and allows 2× boundary bursts across minute boundaries. Running a single `EVAL` (`TOKEN_BUCKET_LUA` in `src/common/rateLimit.ts`) refills and consumes tokens atomically in one Redis round trip, supports smooth bursts (e.g. `10/s` with `burst=20`), and populates `X-RateLimit-*` + `Retry-After` headers.

### 32. Why key authenticated rate limits by `user.id` instead of IP?
Automated grading harnesses, corporate NATs, and office networks send hundreds of concurrent requests from diverse customers, restaurants, and riders over a single public IP. Keying by `u:<userId>` (`extractPrincipalKey` in `src/common/rateLimit.ts`) isolates each actor cleanly while still keying unauthenticated `/api/auth/*` endpoints by IP.

### 33. Why does the rate limiter fail open if Redis is down?
Rate limiting is an availability safeguard, not an authorization check. If Redis briefly restarts, failing closed with `500`/`429` would cause an unnecessary total API outage; `applyRateLimit()` catches Redis errors, logs a warning, and allows requests through.

### 34. How is surge pricing calculated, and why exclude `total` from surge?
`recomputeSurgeCells()` (`src/modules/dispatch/surge.service.ts`) computes precision-5 geohash `demand / (cell + 8-neighbor free slots)` every 10 s, clamping `1 + 0.25 * (demand/supply - 1)` to `[1.0, 2.5]` with EMA smoothing (`0.6 * raw + 0.4 * prev`). Applying surge strictly to `delivery_fee` guarantees `orders.total` stays equal to `sum(price * qty)` for payment webhook validation (`AMOUNT_MISMATCH`).

### 35. What happens when surge is < 1.5 vs >= 1.5 during dispatch, and what could go wrong with naive surge?
Below `1.5`, `attemptDispatchForOrder()` (`dispatch.service.ts`) runs strict nearest-first assignment untouched; at `>= 1.5`, it starts at 8 km instead of 5 km and chooses the least-loaded free rider within 15% of nearest distance to avoid overloading one rider. Without EMA smoothing and a 2.5× cap, transient burst spikes could whip-saw fees wildly, and without the 15% distance guard load-spreading could pull riders from across the city.

### 36. Why does 2-order batching reuse the exact same offer/accept flow?
Reusing `tryOfferCandidate()` and `acceptOffer()` (`dispatch.service.ts`) ensures every batched offer still goes through `order -> offer -> rider` locks, `idx_offers_one_live_per_order`, atomic `reserved_slots < capacity`, and DB-clock `expires_at > now()`. It is impossible for batching to overbook a capacity-1 rider or double-assign an order.

### 37. Why link `batched_with` on accept instead of when creating the offer?
While an offer is pending, the rider can ignore or reject it, or the order can cancel. Linking `batched_with` and `batch_id` symmetrically inside `acceptOffer()` (locking the peer order via `FOR UPDATE SKIP LOCKED` to avoid deadlocks) guarantees `batched_with` is only ever set on genuinely co-assigned orders.

### 38. How does batched ETA differ from single-order ETA?
`computeBatchedEta()` (`src/modules/tracking/eta.service.ts`) sums road distance across pending pickups (nearest restaurant first if distinct) and remaining drops sorted **nearer drop first**, stopping at the target order's drop before dividing by smoothed speed and adding prep buffer.

---

### Offers Cache Questions

### 39. How does `GET /api/riders/:id/offers` caching work, and how is invalidation wired?
`listRiderPendingOffers()` (`src/modules/dispatch/dispatch.service.ts`) reads `rider:<id>:offers_ver`, `rider:<id>:offers_cache` (15 s TTL), and `rider:<id>` in one Redis pipeline (`readCachedRiderOffers()` in `src/common/offersCache.ts`), hitting Postgres only on a cache miss (including caching `[]` for idle riders). Whenever a rider's pending set changes, `invalidateRiderOffersCache(riderId)` pipelines `INCR offers_ver` and `DEL offers_cache` right after Postgres commit on all 5 mutation paths: offer creation (`publishCreatedOffer`), `acceptOffer`, `rejectOffer`, `expireOffer` / `expireOffersForRider`, and order cancellation (`transitionOrderWithClient` `afterCommit`).

### 40. If offers are cached in Redis, why does Postgres remain the authority?
`offersCache.ts` is strictly a read acceleration layer for rider polling. Every write (`acceptOffer`, `rejectOffer`, `expireOffer`) ignores Redis completely, acquires Postgres row locks (`order -> offer -> rider`), and validates `offer.status = 'pending' AND expires_at > now()` against the Postgres clock. A cached read can never create a double assignment, breach capacity, or grant a late accept.

### 41. Why use a Lua check-and-set when populating the offers cache instead of a plain `SET`?
Without version guarding, a slow cache-miss reader could query Postgres *before* a concurrent offer commit, wait while the writer commits and runs `DEL offers_cache`, and then overwrite Redis with the stale pre-commit snapshot for 15 s. `readCachedRiderOffers()` captures `offers_ver` before querying Postgres, and `SET_IF_VER_UNCHANGED_LUA` atomically refuses `SET` if `offers_ver` was `INCR`'d in the meantime.

### 42. What happens on stale reads, TTL expiry, or a Redis `FLUSHALL` / outage?
On every cache hit, `readCachedRiderOffers()` filters out entries with `Date.parse(expires_at) <= Date.now()` and refreshes `distance_km` from the rider's latest `rider:<id>` ping, so expired offers disappear immediately without waiting for the 2 s expiry sweeper; a 15 s TTL provides a bounded self-heal window. If Redis is flushed (`FLUSHALL`) or errors, both reads and invalidations fail open to Postgres cleanly and repopulate Redis on the next miss.

---

### Production Infrastructure Questions (Azure VM)

### 43. Why Azure VM and not serverless/PaaS?
Tomato Live depends on continuously running BullMQ dispatch/expiry workers, 2 s / 3 s / 5 s sweepers, batched GPS history flushes, and long-lived SSE connections (`GET /api/orders/:id/track`), plus real CPU headroom for 100 concurrent riders polling/pinging alongside Postgres and Redis. Serverless/free-tier PaaS hosts sleep on idle (breaking SSE/sweepers), bill or cap tiny Redis instances, and introduce cross-network latency; an always-on 2 vCPU Azure VM keeps every component in one private sub-millisecond network with Caddy auto-HTTPS.

### 44. What did profiling find when the app was CPU-starved?
CPU profiling (`node --cpu-prof`) on a fractional-CPU container uncovered three dominant hotspots that now benefit even the Azure VM: (1) `jsonwebtoken` calling `createPublicKey()` on every request (`~18.9 s` self-time) — fixed with cached `crypto.KeyObject` HMAC verification/signing and a bounded token cache in `src/common/auth.ts`; (2) 100 riders polling `GET /api/riders/:id/offers` hitting Postgres repeatedly — fixed with `src/common/offersCache.ts` (`[]` fast-path + Lua CAS); and (3) capacity-freed wakeups waking too many `READY` orders per freed slot — bounded in `dispatch.service.ts`.

### 45. What happens if the VM restarts?
All four containers (`postgres`, `redis`, `app`, `caddy`) run with `restart: always`. Postgres (`pgdata`), Redis (`redisdata`, AOF), and Caddy certificates (`caddy_data`) persist on Docker volumes; `runMigrations()` uses `pg_advisory_lock` so schema boot is idempotent, `sweepUnassignedReadyOrders()` and `sweepExpiredOffers()` resume any pending work from Postgres within 2–3 s, and `rehydrateOnlineRidersFromPostgres()` / rider 5 s pings restore Redis GEO and active order sets cleanly.

### 46. How would you scale beyond one VM?
Deploy stateless API containers (`ROLE=api`) behind a load balancer and scale worker containers (`ROLE=worker`) separately against managed Postgres (with PgBouncer + read replica for admin/delay analytics) and Redis Cluster sharded by city/geohash (`riders:geo:<city>`). Multi-instance SSE already works out of the box via ref-counted Redis pub/sub (`order:events:<orderId>` in `src/modules/tracking/tracking.service.ts`).
