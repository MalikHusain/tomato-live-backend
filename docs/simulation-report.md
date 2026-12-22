# Tomato Live Simulator Report

- **Run ID**: `028b8d24`
- **Target**: `http://localhost:3000`
- **Config**: shape=grader, 100 riders (capacity 2), 1 restaurants, 2 customers, 300 orders, 2 min target window (bonusCheck=true)
- **Elapsed**: 110.2 s
- **Result**: **PASS**

## Metrics
| Metric | Value |
|---|---|
| Orders placed & delivered | 300 / 300 |
| Throughput | 163.4 orders/min |
| READY → assigned latency (p50) | 1065 ms |
| READY → assigned latency (p95) | 31151 ms |
| READY → assigned, non-ignored orders (p50 / p95) | 996 ms / 1659 ms (n=271) |
| Offers deliberately ignored (expired) | 33 |
| Late accept attempts (rejected 409 / total) | 33 / 33 (unexpected 200: 0) |
| Double assignments observed | 0 |
| Capacity breaches observed | 0 |
| Unexpected 429s during main run | 0 |
| Idempotency duplicate checks passed | 15 / 15 |
| Forged webhooks rejected (401) | 15 / 15 |
| Replayed webhooks deduped | 15 / 15 |
| SSE sampled streams with live events | 20 / 20 (non-negative ETA: true) |
| Batched orders (batched_with set) | 172 / 300 |
| Surged orders (>1.0x) / max multiplier | 0 / 1.00x |
| Bonus rate-limit probe (headers + 429 burst) | PASS (headers=true, 429=true) |
| Bonus surge probe (>1.0x under demand) | PASS (multiplier=2.50x) |
| Admin /api/admin/invariants violations | 0 |
| Admin /api/admin/surge tracked cells | 0 |

## Clean vs Ghost-Rider Verification Runs (`--shape grader`)
| Run | Condition | Elapsed | Throughput | READY → Assigned (All p50 / p95) | READY → Assigned (Non-Ignored p50 / p95) | Violations |
|---|---|---:|---:|---|---|---:|
| `dcbdfa57` | Fresh reset (0 prior riders) | `126.4 s` | `142.4 / min` | `1339 ms` / `31523 ms` | `1289 ms` / `2264 ms` (`n=276`) | `0` |
| `028b8d24` | After `contract-check.sh` + 70s sweep (500 ghost riders in DB/Redis) | `110.2 s` | `163.4 / min` | `1065 ms` / `31151 ms` | `996 ms` / `1659 ms` (`n=271`) | `0` |
