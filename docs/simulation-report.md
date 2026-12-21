# Tomato Live Simulator Report

- **Run ID**: `94e1b3c7`
- **Target**: `http://127.0.0.1:3000`
- **Config**: 100 riders (capacity 2), 300 orders, 2 min target window (bonusCheck=true)
- **Elapsed**: 112.3 s
- **Result**: **PASS**

## Metrics
| Metric | Value |
|---|---|
| Orders placed & delivered | 300 / 300 |
| Throughput | 160.3 orders/min |
| READY → assigned latency (p50) | 945 ms |
| READY → assigned latency (p95) | 31295 ms |
| READY → assigned, non-ignored orders (p50 / p95) | 863 ms / 1404 ms (n=271) |
| Offers deliberately ignored (expired) | 32 |
| Late accept attempts (rejected 409 / total) | 32 / 32 (unexpected 200: 0) |
| Double assignments observed | 0 |
| Capacity breaches observed | 0 |
| Unexpected 429s during main run | 0 |
| Idempotency duplicate checks passed | 15 / 15 |
| Forged webhooks rejected (401) | 15 / 15 |
| Replayed webhooks deduped | 15 / 15 |
| SSE sampled streams with live events | 20 / 20 (non-negative ETA: true) |
| Batched orders (batched_with set) | 184 / 300 |
| Surged orders (>1.0x) / max multiplier | 0 / 1.00x |
| Bonus rate-limit probe (headers + 429 burst) | PASS (headers=true, 429=true) |
| Bonus surge probe (>1.0x under demand) | PASS (multiplier=2.50x) |
| Admin /api/admin/invariants violations | 0 |
| Admin /api/admin/surge tracked cells | 4 |
