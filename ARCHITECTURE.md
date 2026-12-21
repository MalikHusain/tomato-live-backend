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
