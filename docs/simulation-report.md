# Tomato Live Simulator Report

- **Run ID**: `53d29611`
- **Target**: `http://127.0.0.1:3000`
- **Config**: 100 riders (capacity 2), 300 orders, 2 min target window
- **Elapsed**: 124.0 s
- **Result**: **PASS**

## Metrics
| Metric | Value |
|---|---|
| Orders placed & delivered | 300 / 300 |
| Throughput | 145.2 orders/min |
| READY → assigned latency (p50) | 644 ms |
| READY → assigned latency (p95) | 30740 ms |
| READY → assigned, non-ignored orders (p50 / p95) | 578 ms / 1060 ms (n=268) |
| Offers deliberately ignored (expired) | 36 |
| Late accept attempts (rejected 409 / total) | 36 / 36 (unexpected 200: 0) |
| Double assignments observed | 0 |
| Capacity breaches observed | 0 |
| Idempotency duplicate checks passed | 15 / 15 |
| Forged webhooks rejected (401) | 15 / 15 |
| Replayed webhooks deduped | 15 / 15 |
| SSE sampled streams with live events | 20 / 20 (non-negative ETA: true) |
| Admin /api/admin/invariants violations | 0 |
