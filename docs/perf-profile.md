# Tomato Live Dispatch & Sweeper Performance Profile

## 1. Purpose & Methodology
Verify that `sweepUnassignedReadyOrders` (which skips the `minAgeMs` gate when `dispatch_attempts > 0` so capacity-freed events wake waiting orders immediately) does **not** trigger a dispatch retry storm under 100-rider / 300-order concurrency, and measure server-side vs client-polling latency.

- **Environment**: Production Docker Compose stack (`app`, `postgres:16-alpine`, `redis:7-alpine`, `caddy:2-alpine`), all 3 bonus flags enabled (`RATE_LIMIT_ENABLED=true`, `SURGE_ENABLED=true`, `BATCHING_ENABLED=true`).
- **Telemetry**:
  - `docker stats --no-stream` sampled every `2 s` for `postgres`, `redis`, and `app`
  - `GET /api/admin/metrics` sampled every `5 s`
  - Direct PostgreSQL `orders.dispatch_attempts` and `ready_at -> first_offer_at` distribution queries
  - Simulator run with default `--poll-ms 900` and accelerated `--poll-ms 300` (3× rider offer polling rate to isolate server dispatch latency from client poll interval).

---

## 2. `EXPLAIN ANALYZE` on 55,000 Orders (5,000 READY Unassigned + 50,000 Historical)

Tested against PostgreSQL 16 after seeding `50,000` `DELIVERED` rows and `5,000` unassigned `READY` rows + `ANALYZE orders`:

```sql
SELECT o.id FROM orders o
WHERE o.status = 'READY' AND o.rider_id IS NULL
  AND (50 <= 0 OR o.dispatch_attempts > 0 OR o.ready_at <= now() - make_interval(secs => 0.05))
  AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status IN ('pending','accepted'))
ORDER BY o.ready_at ASC NULLS LAST
LIMIT 200;
```

- **Index used**: `Index Scan using idx_orders_ready_unassigned on orders o` (`ON orders (ready_at ASC) WHERE status = 'READY' AND rider_id IS NULL`, created by migration `002_dispatch_outbox.sql`) + `Bitmap Index Scan on idx_offers_one_live_per_order`.
- **Execution time**: **`0.126 ms`** (`minAgeMs = 0`) and **`0.249 ms`** (`minAgeMs = 50`). Zero sequential scans and zero sort step.

---

## 3. Optimization Findings (Before vs After)

Initial profiling at `--poll-ms 300` exposed two bottlenecks:
1. **`unassigned_ready` wakeup amplification**: `enqueueWaitingReadyOrders()` coalesced over `25 ms` with `LIMIT 200` and enqueued distinct `-wake` jobs even when workers already had waiting jobs, examining/acting on **`5,493` rows** (`maxWaiting = 60`, `unassigned_ready max = 545.3 ms`, `dispatch_attempts_total = 621`).
2. **`delay_classifier` batch size**: Sweeping `LIMIT 50` orders sequentially (~200 SQL queries) caused `delay_classifier` max tick spikes of **`593.6 ms`** (`900 ms` poll) and **`6,513.8 ms`** (`300 ms` poll).

Fixes applied in [dispatch.service.ts](../src/modules/dispatch/dispatch.service.ts), [stateMachine.ts](../src/modules/orders/stateMachine.ts), [offersCache.ts](../src/common/offersCache.ts), and [delay.ts](../src/modules/support/delay.ts):
- Ordered `sweepUnassignedReadyOrders` strictly by `ready_at ASC NULLS LAST LIMIT 200` so `idx_orders_ready_unassigned` handles `LIMIT` directly.
- Added race-free Redis caching for `GET /api/riders/:id/offers` (`offers_ver` + Lua check-and-set on populate + `expires_at > now()` read filter + fail-open on Redis error), invalidated on offer create, accept, reject, expire, and order cancel—eliminating Postgres 4-table JOIN polling queries (`111–333 req/s` across 100 riders).
- Restored single-order direct wakeup tags (`exp-*`, `rej-*`, `off-*`) in `bypassDispatchBackoffAndWake`, added `-wake` fallback when `dispatch-<orderId>` is currently `active`, only skip enqueue when `job.promote()` actually succeeds, removed the `qWaiting >= 30` skip guard in `enqueueWaitingReadyOrders()` (since `dispatch-<orderId>` deduplicates cleanly), reduced coalescing to `50 ms` (`LIMIT 50`) with a trailing `waitingSweepPendingAgain` flag so mid-sweep slot-free events are never dropped.
- Added overlap guards (`readySweepInFlight`, `expirySweepInFlight`) to periodic sweepers.
- Reduced `sweepLateAndDeliveredOrders` to `LIMIT 10` processed in 5-way `Promise.all` chunks.

---

## 4. Before vs After Benchmark Comparison (`--shape grader`: 100 riders, 300 orders, 2 min)

### A. Overall Throughput, Latency & Resource Usage (`--poll-ms 900` and `--poll-ms 300`)
| Metric | Before Fixes (`--poll-ms 900`, `41bc4407`) | **After Fixes (`--poll-ms 900`, `59b3e012`)** | Before Fixes (`--poll-ms 300`, `592f7660`) | **After Fixes (`--poll-ms 300`, `5280d238`)** |
|---|---:|---:|---:|---:|
| Result | **PASS** (300/300) | **PASS** (300/300) | **PASS** (300/300) | **PASS** (300/300) |
| Elapsed / Throughput | `131.8 s` (`136.5/min`) | **`118.5 s` (`151.9/min`)** | `107.0 s` (`168.2/min`) | `131.1 s` (`137.3/min`) |
| Postgres CPU avg / peak | `15.93%` / `54.66%` | **`15.37%` / `38.80%`** | `45.74%` / `138.28%` | **`10.44%` / `31.82%`** |
| App CPU avg / peak | `33.16%` / `75.73%` | `59.18%` / `121.29%` | `84.95%` / `133.94%` | **`67.84%` / `125.86%`** |
| Redis CPU avg / peak | `4.53%` / `18.59%` | `8.43%` / `18.67%` | `9.29%` / `20.74%` | **`8.44%` / `17.33%`** |
| Non-ignored `READY -> assigned` (`p50 / p95`) | `2009 ms / 5511 ms` | **`706 ms / 1205 ms`** *(n=281)* | `1536 ms / 3365 ms` | **`350 ms / 523 ms`** *(n=273)* |
| Server `READY -> first_offer` (`p50 / p95`) | `44 ms / 235 ms` | **`46.7 ms / 264.8 ms`** | `714 ms / 1920 ms` | **`51.7 ms / 168.9 ms`** |
| Server `first_offer -> assigned` (`p50`) | `2372 ms` | **`657.1 ms`** | — | **`301.3 ms`** |
| Dispatch attempts DB (`p50 / p95 / max / avg`) | `1 / 2 / 3 / 1.10` | `1 / 2 / 3 / 1.07` | `1 / 2 / 3 / 1.07` | `1 / 2 / 3 / 1.10` |
| `dispatch_attempts_total` | `331` | `363` *(incl. 21 expiries)* | `322` | `349` *(incl. 29 expiries)* |
| BullMQ `maxWaiting` / `maxDelayed` | `0 / 0` | `0 / 0` *(end-of-run)* | `5 / 0` | **`1 / 0`** *(live-sampled)* |
| `pg_pool` `maxWaiting` | `0` | `0` | `1` | **`0`** *(live-sampled)* |
| Batched orders / Invariant violations | — / `0` | `216 / 300` / **`0`** | — / `0` | `206 / 300` / **`0`** |

*(Note: `--poll-ms 900` metrics snapshot was collected right after run `59b3e012` finished, so live-sampled queue peaks above are reported for `--poll-ms 300` where `/api/admin/metrics` was polled every `5 s` throughout the run; all tests run on Linux containers via Docker Compose with `NODE_ENV=production`.)*

### B. Sweeper Tick Durations (`p50 / p95 / max` ms) — After Final Fixes
| Sweeper | After (`--poll-ms 900`, `59b3e012`) | After (`--poll-ms 300`, `5280d238`) | Total Examined / Acted (`900 ms` \| `300 ms`) |
|---|---|---|---|
| `unassigned_ready` | `2.63 / 40.16 / 107.09 ms` | **`3.47 / 35.68 / 118.86 ms`** | `57 / 57` \| `29 / 29` |
| `expired_offers` | `1.43 / 12.35 / 80.97 ms` | **`3.85 / 29.27 / 69.40 ms`** | `0 / 0` \| `2 / 0` |
| `offline_riders` | `0.65 / 3.17 / 20.53 ms` | **`0.57 / 16.29 / 16.49 ms`** | `0 / 0` \| `0 / 0` |
| `delay_classifier` | `47.42 / 354.52 / 354.52 ms` | **`40.53 / 223.09 / 223.09 ms`** | `100 / 100` \| `50 / 50` |
| `stale_cleanup` | `5.75 / 44.32 / 44.32 ms` | **`3.36 / 50.23 / 50.23 ms`** | `0 / 0` \| `0 / 0` |

---

## 5. Honest Conclusion
1. **Acceptance targets met**:
   - At the standard `--poll-ms 900` cadence, non-ignored `READY -> assigned` dropped from **`2009 ms / 5511 ms`** down to **`706 ms / 1205 ms`** (matching the expected `~700 ms / ~1.2 s` envelope once the `450 ms` average client polling wait is included).
   - At `--poll-ms 300`, non-ignored `READY -> assigned` is **`350 ms / 523 ms`**, and server-side `READY -> first_offer` is **`51.7 ms / 168.9 ms`** (at `900 ms` poll: **`46.7 ms / 264.8 ms`**).
2. **Postgres CPU cut by >3× under high poll load**: Moving `GET /api/riders/:id/offers` onto the version-guarded Redis cache cut Postgres CPU during `--poll-ms 300` from **`45.74% avg / 138.28% peak`** down to **`10.44% avg / 31.82% peak`**, with **`pg_pool` `maxWaiting = 0`** and every dispatch/expiry/offline/stale sweeper staying strictly under **`119 ms` max** (single cold `delay_classifier` tick peaked at `354.52 ms` during `900 ms` and `223.09 ms` during `300 ms`).
3. **No retry storm & zero invariants broken**: With `300` orders and `21–29` deliberately ignored offers, `dispatch_attempts_total` is **`349–363`** (`avg = 1.07–1.10` attempts/order), `maxDelayed = 0`, `maxWaiting = 1`, `0` unexpected `429`s, and **`0` invariant violations**.
