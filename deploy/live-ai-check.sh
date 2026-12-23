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

use_node() {
  [ "${FORCE_PYTHON:-0}" != "1" ] && command -v node >/dev/null 2>&1
}

json_get() {
  local expr="$1"
  if use_node; then
    node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); const val = (${expr}); if (val === undefined || val === null) process.exit(1); console.log(typeof val === 'object' ? JSON.stringify(val) : val);"
  else
    python3 -c "import sys, json; from types import SimpleNamespace; d = json.load(sys.stdin, object_hook=lambda o: SimpleNamespace(**o)); val = eval('${expr}', {'d': d}); sys.exit(1) if val is None else print(val)"
  fi
}

echo "[1/5] Seeding 1 customer, 1 restaurant, 1 rider via /api/eval/actors ..."
ACTORS=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":17.3850,"lng":78.4867},"rider_capacity":2}')

CUST_TOK=$(echo "$ACTORS" | json_get 'd.customers[0].token')
REST_ID=$(echo "$ACTORS" | json_get 'd.restaurants[0].id')
REST_TOK=$(echo "$ACTORS" | json_get 'd.restaurants[0].token')
RIDER_ID=$(echo "$ACTORS" | json_get 'd.riders[0].id')
RIDER_TOK=$(echo "$ACTORS" | json_get 'd.riders[0].token')

echo "[2/5] Creating and paying order ..."
ORDER_JSON=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" \
  -H "Idempotency-Key: aicheck-$(date +%s)-$RANDOM" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Paneer Tikka\",\"price\":240,\"quantity\":1}],\"delivery\":{\"lat\":17.39,\"lng\":78.49}}")
ORDER_ID=$(echo "$ORDER_JSON" | json_get 'd.id')
ORDER_TOTAL=$(echo "$ORDER_JSON" | json_get 'd.total')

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
  OFFER_ID=$(echo "$OFFERS" | {
    if use_node; then
      node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const m=(d.offers||[]).find(o=>o.order_id==='${ORDER_ID}'); if(m) console.log(m.offer_id);" 2>/dev/null || true
    else
      python3 -c "import sys, json; d=json.load(sys.stdin); m=[o['offer_id'] for o in d.get('offers',[]) if o.get('order_id')=='${ORDER_ID}']; print(m[0] if m else '')" 2>/dev/null || true
    fi
  })
  [ -n "$OFFER_ID" ] && break
  sleep 0.4
done
if [ -z "$OFFER_ID" ]; then
  echo "ERROR: No offer received by rider ${RIDER_ID} for order ${ORDER_ID}" >&2
  exit 1
fi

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
  if use_node; then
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
  else
    echo "$resp" | python3 -c "
import sys, json
r = json.load(sys.stdin)
if r.get('grounded') is not True or r.get('status') != 'DELIVERED' or not r.get('answer'):
    print('FAILED:', r, file=sys.stderr)
    sys.exit(1)
print('--- ' + sys.argv[1] + ' ---')
print('order_id   :', r.get('order_id'))
print('status     :', r.get('status'))
print('source     :', r.get('source'))
print('grounded   :', r.get('grounded'))
print('tools_used :', json.dumps(r.get('tools_used')))
print('answer     :', r.get('answer'))
" "$label"
  fi
}

ask_and_print "where is my order? (with order_id)" "{\"question\":\"where is my order?\",\"order_id\":\"${ORDER_ID}\"}"
ask_and_print "why is it late? (with order_id)" "{\"question\":\"why is it late?\",\"order_id\":\"${ORDER_ID}\"}"
ask_and_print "where is my order? (no order_id)" '{"question":"where is my order?"}'
ask_and_print "why is it late? (no order_id)" '{"question":"why is it late?"}'

if [ -n "$ADMIN_TOKEN" ]; then
  echo "--- /api/admin/metrics llm_status ---"
  if use_node; then
    curl -fsS "${BASE_URL}/api/admin/metrics" -H "Authorization: Bearer ${ADMIN_TOKEN}" \
      | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(JSON.stringify(d.llm_status, null, 2));"
  else
    curl -fsS "${BASE_URL}/api/admin/metrics" -H "Authorization: Bearer ${ADMIN_TOKEN}" \
      | python3 -c "import sys, json; d=json.load(sys.stdin); print(json.dumps(d.get('llm_status'), indent=2))"
  fi
fi

echo "[5/5] LIVE AI CHECK PASS for order ${ORDER_ID}"
