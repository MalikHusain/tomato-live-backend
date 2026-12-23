#!/usr/bin/env bash
set -euo pipefail

# Verifies POST /api/support/ask on a running/deployed URL (including live Gemini LLM vs fallback).
# Usage: bash deploy/live-ai-check.sh https://172.198.76.251.sslip.io [--admin-token <TOKEN>]

BASE_URL="${1:-}"
shift || true
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --admin-token) ADMIN_TOKEN="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [ -z "$BASE_URL" ]; then
  echo "Usage: deploy/live-ai-check.sh <BASE_URL> [--admin-token <TOKEN>]   (e.g. https://172.198.76.251.sslip.io)" >&2
  exit 1
fi
BASE_URL="${BASE_URL%/}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"

echo "[1/5] Seeding 1 customer, 1 restaurant, 1 rider via /api/eval/actors ..."
ACTORS=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')

CUST_TOK=$(echo "$ACTORS" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).customers[0].token)")
REST_ID=$(echo "$ACTORS" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).restaurants[0].id)")
REST_TOK=$(echo "$ACTORS" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).restaurants[0].token)")
RIDER_ID=$(echo "$ACTORS" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).riders[0].id)")
RIDER_TOK=$(echo "$ACTORS" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).riders[0].token)")

echo "[2/5] Creating and paying order ..."
ORDER_JSON=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" \
  -H "Idempotency-Key: aicheck-$(date +%s)-$RANDOM" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Paneer Tikka\",\"price\":240,\"quantity\":1}],\"delivery\":{\"lat\":12.98,\"lng\":77.60}}")
ORDER_ID=$(echo "$ORDER_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")
ORDER_TOTAL=$(echo "$ORDER_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).total)")

TS=$(date +%s)
WH_BODY="{\"id\":\"evt_ai_${TS}_$RANDOM\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"${ORDER_ID}\",\"amount\":${ORDER_TOTAL}}}"
SIG=$(printf '%s' "${TS}.${WH_BODY}" | openssl dgst -sha256 -hmac "${WEBHOOK_SECRET}" -hex | sed 's/^.* //')
curl -fsS -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "${WH_BODY}" >/dev/null

echo "[3/5] Driving order ACCEPTED -> READY -> offer accept -> PICKED_UP -> DELIVERED ..."
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" -H "Content-Type: application/json" -d '{"status":"ACCEPTED"}' >/dev/null
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" -H "Content-Type: application/json" -d '{"status":"READY"}' >/dev/null

OFFER_ID=""
for _ in $(seq 1 20); do
  OFFERS=$(curl -fsS "${BASE_URL}/api/riders/${RIDER_ID}/offers" -H "Authorization: Bearer ${RIDER_TOK}")
  OFFER_ID=$(echo "$OFFERS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const m=(d.offers||[]).find(o=>o.order_id==='${ORDER_ID}'); if(m) console.log(m.offer_id);" 2>/dev/null || true)
  [ -n "$OFFER_ID" ] && break
  sleep 0.4
done
[ -n "$OFFER_ID" ]

curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offers/${OFFER_ID}/accept" \
  -H "Authorization: Bearer ${RIDER_TOK}" >/dev/null
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" -H "Content-Type: application/json" -d '{"status":"PICKED_UP"}' >/dev/null
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" -H "Content-Type: application/json" -d '{"status":"DELIVERED"}' >/dev/null
curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offline" \
  -H "Authorization: Bearer ${RIDER_TOK}" >/dev/null

echo "[4/5] Querying POST /api/support/ask (with and without order_id) ..."
ask_and_print() {
  local label="$1"
  local body="$2"
  local resp
  resp=$(curl -fsS -X POST "${BASE_URL}/api/support/ask" \
    -H "Authorization: Bearer ${CUST_TOK}" \
    -H "Content-Type: application/json" \
    -d "$body")
  echo "$resp" | node -e "
    const r = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    if (r.grounded !== true || r.status !== 'DELIVERED' || !r.answer) {
      console.error('FAILED:', r);
      process.exit(1);
    }
    console.log('--- ' + process.argv[1] + ' ---');
    console.log('order_id   :', r.order_id);
    console.log('status     :', r.status);
    console.log('source     :', r.source);
    console.log('grounded   :', r.grounded);
    console.log('tools_used :', JSON.stringify(r.tools_used));
    console.log('answer     :', r.answer);
  " "$label"
}

ask_and_print "where is my order? (with order_id)" "{\"question\":\"where is my order?\",\"order_id\":\"${ORDER_ID}\"}"
ask_and_print "why is it late? (with order_id)" "{\"question\":\"why is it late?\",\"order_id\":\"${ORDER_ID}\"}"
ask_and_print "where is my order? (no order_id)" '{"question":"where is my order?"}'
ask_and_print "why is it late? (no order_id)" '{"question":"why is it late?"}'

if [ -n "$ADMIN_TOKEN" ]; then
  echo "--- /api/admin/metrics llm_status ---"
  curl -fsS "${BASE_URL}/api/admin/metrics" -H "Authorization: Bearer ${ADMIN_TOKEN}" \
    | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.llm_status, null, 2));"
fi

echo "[5/5] LIVE AI CHECK PASS for order ${ORDER_ID}"
