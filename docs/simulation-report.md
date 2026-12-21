# Tomato Live Simulator Report

- **Run ID**: `b42546b2`
- **Target**: `http://127.0.0.1:8088`
- **Config**: shape=grader, 100 riders (capacity 2), 1 restaurants, 2 customers, 300 orders, 2 min target window (bonusCheck=true)
- **Elapsed**: 117.9 s
- **Result**: **PASS**

## Metrics
| Metric | Value |
|---|---|
| Orders placed & delivered | 300 / 300 |
| Throughput | 152.7 orders/min |
| READY → assigned latency (p50) | 709 ms |
| READY → assigned latency (p95) | 30721 ms |
| READY → assigned, non-ignored orders (p50 / p95) | 647 ms / 1622 ms (n=273) |
| Offers deliberately ignored (expired) | 33 |
| Late accept attempts (rejected 409 / total) | 33 / 33 (unexpected 200: 0) |
| Double assignments observed | 0 |
| Capacity breaches observed | 0 |
| Unexpected 429s during main run | 0 |
| Idempotency duplicate checks passed | 15 / 15 |
| Forged webhooks rejected (401) | 15 / 15 |
| Replayed webhooks deduped | 15 / 15 |
| SSE sampled streams with live events | 20 / 20 (non-negative ETA: true) |
| Batched orders (batched_with set) | 206 / 300 |
| Surged orders (>1.0x) / max multiplier | 0 / 1.00x |
| Bonus rate-limit probe (headers + 429 burst) | PASS (headers=true, 429=true) |
| Bonus surge probe (>1.0x under demand) | PASS (multiplier=2.50x) |
| Admin /api/admin/invariants violations | 0 |
| Admin /api/admin/surge tracked cells | 4 |
