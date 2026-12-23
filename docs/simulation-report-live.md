# Tomato Live — Live Azure VM Verification Report

- **Live Target**: `https://172.198.76.251.sslip.io`
- **Infrastructure**: Azure for Students VM (`India South Central`, `Standard_B2als_v2` — 2 vCPU / 4 GB RAM, Ubuntu 24.04 LTS, Static Standard Public IP), Docker Compose (`app`, `postgres:16-alpine`, `redis:7-alpine`, `caddy:2-alpine` automatic HTTPS)
- **Workload**: `--shape grader --riders 100 --orders 300 --minutes 2 --bonus-check` (`1` restaurant, `2` customers, `100` riders @ capacity `2`, `300` orders)
- **Result**: **PASS**

## End-to-End Verification Checks
| Check | Outcome | Notes |
|---|---|---|
| `bash scripts/smoke.sh https://172.198.76.251.sslip.io` | **PASS** | `/health`, `/docs`, order lifecycle, webhook, SSE, AI support |
| `bash scripts/contract-check.sh https://172.198.76.251.sslip.io` | **PASS** | Eval actors (`n=500`), lenient order bodies, raw-body HMAC, error shapes, SSE |
| `bash deploy/live-ai-check.sh https://172.198.76.251.sslip.io` | **PASS (`source: llm`)** | Grounded Gemini tool-calling response verified live |
| `npm run simulate -- --base https://172.198.76.251.sslip.io --shape grader --riders 100 --orders 300 --minutes 2 --bonus-check` | **PASS** | Zero invariant violations |

## Live Grader-Shape Simulator Summary
| Metric | Value |
|---|---|
| Orders placed & delivered | **300 / 300** |
| Double assignments observed | **0** |
| Capacity breaches observed | **0** |
| Unexpected HTTP `429` responses | **0** |
| Late accept attempts rejected (`409 OFFER_EXPIRED`) | **47 / 47** |
| `READY -> assigned` latency, non-ignored orders (`p50` / `p95`) | **591 ms / 1007 ms** |
