#!/usr/bin/env bash
set -euo pipefail

# Post-deployment verification runner:
#   1) bash deploy/post-deploy-check.sh https://172.198.76.251.sslip.io
#   2) bash deploy/post-deploy-check.sh --watch-stats [csv_path]   (run on Azure VM while load runs elsewhere)

if [ "${1:-}" = "--watch-stats" ]; then
  CSV_OUT="${2:-docker-stats-$(date +%Y%m%d_%H%M%S).csv}"
  echo "timestamp,container,cpu_pct,mem_usage" > "$CSV_OUT"
  echo "Watching docker stats every 2s -> ${CSV_OUT} (Ctrl+C to stop)..."
  while true; do
    TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    docker stats --no-stream --format "{{.Name}},{{.CPUPerc}},{{.MemUsage}}" 2>/dev/null \
      | awk -v ts="$TS" '{ gsub(/%/, ""); print ts "," $0 }' >> "$CSV_OUT" || true
    sleep 2
  done
fi

BASE_URL="${1:-}"
if [ -z "$BASE_URL" ]; then
  echo "Usage: deploy/post-deploy-check.sh <BASE_URL>   (e.g. https://172.198.76.251.sslip.io)" >&2
  echo "       deploy/post-deploy-check.sh --watch-stats [csv_path]" >&2
  exit 1
fi
BASE_URL="${BASE_URL%/}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"

SMOKE_STATUS="FAIL"
CONTRACT_STATUS="FAIL"
SIM_STATUS="FAIL"

echo "=== [1/3] Running smoke.sh against ${BASE_URL} ==="
if bash scripts/smoke.sh "$BASE_URL"; then
  SMOKE_STATUS="PASS"
fi

echo "=== [2/3] Running contract-check.sh against ${BASE_URL} ==="
if [ "$SMOKE_STATUS" = "PASS" ] && WEBHOOK_SECRET="$WEBHOOK_SECRET" bash scripts/contract-check.sh "$BASE_URL"; then
  CONTRACT_STATUS="PASS"
fi

echo "=== [3/3] Running grader-shape simulator (100 riders, 300 orders, 2 min, --bonus-check) ==="
SIM_ARGS=(--base "$BASE_URL" --shape grader --riders 100 --orders 300 --minutes 2 --webhook-secret "$WEBHOOK_SECRET" --bonus-check)
if [ -n "${ADMIN_TOKEN:-}" ]; then
  SIM_ARGS+=(--admin-token "$ADMIN_TOKEN")
fi
if [ "$CONTRACT_STATUS" = "PASS" ] && npm run simulate -- "${SIM_ARGS[@]}"; then
  SIM_STATUS="PASS"
fi

echo ""
echo "============================================"
echo " POST-DEPLOY CHECK SUMMARY: ${BASE_URL}"
echo "--------------------------------------------"
echo " 1. smoke.sh          : ${SMOKE_STATUS}"
echo " 2. contract-check.sh : ${CONTRACT_STATUS}"
echo " 3. grader simulator  : ${SIM_STATUS}"
echo "============================================"

if [ "$SMOKE_STATUS" != "PASS" ] || [ "$CONTRACT_STATUS" != "PASS" ] || [ "$SIM_STATUS" != "PASS" ]; then
  exit 1
fi
