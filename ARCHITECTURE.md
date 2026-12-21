# Tomato Live — Architecture & Scaling Notes

> This document is built incrementally across phases and finalized in Phase 9 with full diagrams and walkthrough notes.

---

## Location Writes & Presence at Scale (Phase 4)

### 1. Throughput Math (50,000 orders/day in one city)
- **Active fleet size**: Suppose peak evening rush requires ~2,000–5,000 online riders.
- **Ping cadence**: 1 GPS ping every 5 seconds per online rider.
- **Write rate**:
  - `5,000 riders / 5 s = 1,000 pings/sec` sustained.
  - Each steady-state ping executes **zero PostgreSQL queries**: only 1 Redis read pipeline (`HGETALL` + `SMEMBERS`) and 1 Redis write pipeline (`GEOADD` + `ZADD` + `HSET` + conditional `RPUSH`/`PUBLISH`), i.e., ~4–6 Redis commands batched into **2 network round-trips** (~2,000–6,000 Redis ops/sec total — well under a single Redis core's ~100,000 ops/sec ceiling).
  - Memory footprint for 5,000 riders in Redis: `riders:geo` (~500 KB) + `riders:lastseen` (~400 KB) + 5,000 `rider:<id>` hashes (~1.5 MB) = **< 3 MB RAM**.

### 2. Why Redis `GEO` + `ZSET` (`riders:lastseen`) Instead of SQL
- **Hot-path isolation**: Updating a PostgreSQL `riders` row 1,000 times/sec would generate 1,000 row-lock/WAL/MVCC tuple versions/sec and heavy `VACUUM` churn. Keeping steady-state pings in Redis reduces Postgres location writes to **0** on the request path and **1 batched `UNNEST` `INSERT` every 5 s** (~0.2 queries/sec) for `rider_location_history`.
- **History sampling & retention**: Riders actively carrying an order persist every ping; idle riders are sampled 1-in-6 (every ~30 s). A retention job purges `rider_location_history` rows older than 24 hours so table size stays bounded.
- **O(log N) presence sweep**: `ZRANGEBYSCORE riders:lastseen -inf (now - OFFLINE_AFTER_SECONDS*1000)` scans only expired riders in O(log N + K), rather than scanning all riders. Multi-instance workers claim each stale rider atomically via `ZREM` return value (`1` = claimed, `0` = already handled by another worker).

### 3. Pub/Sub Fan-Out Discipline
- A ping publishes a `location` event on `order:events:<orderId>` **only** if `rider:<id>:active_orders` is non-empty.
- On the subscriber side (SSE gateway), the server only subscribes to a Redis pub/sub channel while at least one client is watching that order, avoiding unnecessary fan-out for unviewed orders.

### 4. Failure Mode: Redis Restart
- Redis is treated as a **fast ephemeral spatial/presence index**, never the source of truth for orders or capacity.
- If Redis restarts cleanly or loses state:
  - Online riders reappear in `riders:geo` and `riders:lastseen` automatically on their very next 5 s GPS ping (because `prevState.online !== '1'` triggers a clean re-population and DB `is_online = true` sync).
  - Order assignments and rider `reserved_slots` remain intact in PostgreSQL.

### 5. Horizontal Scaling (10x / Multi-City)
- **Stateless API horizontal scaling**: Multiple Fastify API instances behind a load balancer share the same Redis and PostgreSQL pool; location ingestion has no local memory state.
- **Sharding by city / geohash prefix**: At 50,000+ riders across multiple cities, shard `riders:geo:<city_id>` and `riders:lastseen:<city_id>` (or coarse geohash-3 prefixes) across a Redis Cluster so `GEOSEARCH` never crosses city boundaries and each Redis shard handles one metro's write load.

---

## Dispatch, Concurrency & Failure Modes (Phase 5)

### 1. Dispatch Sequence Diagram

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
  API-->>Q: enqueue dispatch:<orderId> (after commit)
  API-->>R: 200 READY

  Q->>W: deliver dispatch job
  W->>GEO: GEOSEARCH riders:geo 5km -> 8km -> 10km (ASC)
  W->>PG: TX (lock order -> offer -> rider):<br/>1) SELECT order FOR UPDATE (READY, rider_id IS NULL)<br/>2) SELECT live offer FOR UPDATE (none)<br/>3) UPDATE riders SET reserved_slots=reserved_slots+1 WHERE is_online AND reserved_slots<capacity<br/>4) INSERT offer (pending, expires_at = now() + TTL)
  W-->>Q: schedule delayed expire:<offerId> (TTL)
  W-->>D: publish offer event

  D->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: TX (lock order -> offer -> rider):<br/>check offer.status='pending' AND expires_at > now()<br/>UPDATE orders SET rider_id=$r WHERE rider_id IS NULL AND status='READY'<br/>UPDATE offers SET status='accepted'
  API-->>D: 200 accepted
```

### 2. Three Layers Against Double Assignment
1. **Order Row Lock (`SELECT ... FROM orders WHERE id = $1 FOR UPDATE`)**: Serializes every dispatch attempt, offer accept, offer expiry, and order cancel for a given order.
2. **Partial Unique Index (`idx_offers_one_live_per_order`)**: `CREATE UNIQUE INDEX ... ON offers (order_id) WHERE status IN ('pending', 'accepted')`. PostgreSQL itself refuses a second live offer or second accepted offer for the same order (`23505`).
3. **Conditional Order Update (`UPDATE orders SET rider_id = $1 ... WHERE id = $2 AND rider_id IS NULL AND status = 'READY'`)**: Even if an offer somehow raced past checks, assigning a second rider updates 0 rows and rolls back.

### 3. Capacity Safety (Never Overbooked)
- `reserved_slots` tracks `pending offers + accepted-but-undelivered orders`.
- Capacity is reserved atomically via `UPDATE riders SET reserved_slots = reserved_slots + 1 WHERE user_id = $1 AND is_online = true AND reserved_slots < capacity RETURNING user_id` (no read-then-write race).
- A PostgreSQL `CHECK (reserved_slots >= 0 AND reserved_slots <= capacity)` acts as an unbypassable database safety net.
- Slots are released **exactly once** inside the same transaction that transitions a pending offer to `expired`/`rejected`/`cancelled` or an assigned order to `DELIVERED`/`CANCELLED`.
- Every transaction acquires locks in the fixed order **`order → offer → rider`** to eliminate deadlocks.

### 4. Accept After Timeout
- Inside `POST /api/riders/:id/offers/:offerId/accept`, PostgreSQL evaluates `expires_at > now()` using the **database clock**, while holding row locks on the order and offer.
- Even if the BullMQ delayed job or 2 s expiry sweeper has not run yet, a late accept gets `409 OFFER_EXPIRED` and triggers immediate expiry/re-dispatch so the next-nearest rider gets the order without delay.

### 5. Failure Modes
- **Redis restart**: BullMQ jobs in Redis are lost, but `orders` (`status = 'READY' AND rider_id IS NULL`) and `offers` live in PostgreSQL. Within 3 s, `sweepUnassignedReadyOrders()` and `sweepExpiredOffers()` re-enqueue every waiting order and expire overdue offers. Riders reappear in Redis GEO on their next 5 s ping.
- **Worker crash mid-dispatch**: Because reservation + offer creation happen inside a single PostgreSQL transaction, a crashed worker rolls back cleanly with zero leaked `reserved_slots`. The BullMQ job stalls/retries, or the 3 s DB sweeper re-enqueues the order.
- **Duplicate queue delivery**: `attemptDispatchForOrder` is idempotent—if a live offer or assignee already exists, the `order FOR UPDATE` check and partial unique index abort cleanly without creating a second offer or incrementing `reserved_slots`.

