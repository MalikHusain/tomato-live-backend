#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${1:-}"
if [ -z "$BASE_URL" ]; then
  echo "Usage: scripts/smoke.sh <BASE_URL>" >&2
  exit 1
fi
BASE_URL="${BASE_URL%/}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"

json_get() {
  local expr="$1"
  if [ "${FORCE_PYTHON:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
    node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); const val = (${expr}); if (val === undefined || val === null) process.exit(1); console.log(typeof val === 'object' ? JSON.stringify(val) : val);"
  else
    python3 -c "import sys, json; from types import SimpleNamespace; d = json.load(sys.stdin, object_hook=lambda o: SimpleNamespace(**o)); print(eval('${expr}', {'d': d}))"
  fi
}

echo "[1/10] Checking GET ${BASE_URL}/health ..."
HEALTH=$(curl -fsS "${BASE_URL}/health")
echo "$HEALTH" | grep -q '"status":"ok"'

echo "[2/10] Checking GET ${BASE_URL}/docs & /docs/json ..."
curl -fsS "${BASE_URL}/docs" >/dev/null
DOCS_JSON=$(curl -fsS "${BASE_URL}/docs/json")
echo "$DOCS_JSON" | grep -q '/api/orders'

echo "[3/10] Creating eval actors ..."
# Isolated coordinates so concurrent eval/simulator runs in Bangalore never steal this rider
ACTORS=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":13.0827,"lng":80.2707},"rider_capacity":2}')

RIDER_ID=$(echo "$ACTORS" | json_get 'd.riders[0].id')
RIDER_TOK=$(echo "$ACTORS" | json_get 'd.riders[0].token')
REST_ID=$(echo "$ACTORS" | json_get 'd.restaurants[0].id')
REST_TOK=$(echo "$ACTORS" | json_get 'd.restaurants[0].token')
CUST_TOK=$(echo "$ACTORS" | json_get 'd.customers[0].token')

echo "[4/10] Placing order with Idempotency-Key ..."
IDEMP_KEY="smoke-$(date +%s)-$RANDOM"
ORDER_JSON=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" \
  -H "Idempotency-Key: ${IDEMP_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Masala Dosa\",\"price\":180,\"quantity\":2}],\"delivery\":{\"lat\":12.98,\"lng\":77.60}}")
ORDER_ID=$(echo "$ORDER_JSON" | json_get 'd.id')
ORDER_TOTAL=$(echo "$ORDER_JSON" | json_get 'd.total')

REPLAY_JSON=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" \
  -H "Idempotency-Key: ${IDEMP_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Masala Dosa\",\"price\":180,\"quantity\":2}],\"delivery\":{\"lat\":12.98,\"lng\":77.60}}")
REPLAY_ID=$(echo "$REPLAY_JSON" | json_get 'd.id')
[ "$ORDER_ID" = "$REPLAY_ID" ]

echo "[5/10] Sending HMAC-signed payment webhook ..."
EVT_ID="evt_smoke_$(date +%s)_$RANDOM"
RAW_WEBHOOK="{\"id\":\"${EVT_ID}\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"${ORDER_ID}\",\"amount\":${ORDER_TOTAL}}}"
TS=$(date +%s)
SIG=$(printf '%s' "${TS}.${RAW_WEBHOOK}" | openssl dgst -sha256 -hmac "${WEBHOOK_SECRET}" -hex | sed 's/^.* //')
curl -fsS -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "${RAW_WEBHOOK}" | grep -q '"received":true'

echo "[6/10] Transitioning order ACCEPTED -> READY ..."
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" \
  -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}' >/dev/null
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" \
  -H "Content-Type: application/json" \
  -d '{"status":"READY"}' >/dev/null

echo "[7/10] Polling offers and accepting ..."
OFFER_ID=""
for _ in $(seq 1 20); do
  OFFERS_JSON=$(curl -fsS "${BASE_URL}/api/riders/${RIDER_ID}/offers" -H "Authorization: Bearer ${RIDER_TOK}")
  OFFER_ID=$(echo "$OFFERS_JSON" | {
    if [ "${FORCE_PYTHON:-0}" != "1" ] && command -v node >/dev/null 2>&1; then
      node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); const m = (d.offers || []).find(o => o.order_id === '${ORDER_ID}'); if (m) console.log(m.offer_id);" 2>/dev/null || true
    else
      python3 -c "import sys, json; d=json.load(sys.stdin); m=[o['offer_id'] for o in d.get('offers',[]) if o.get('order_id')=='${ORDER_ID}']; print(m[0] if m else '')" 2>/dev/null || true
    fi
  })
  if [ -n "$OFFER_ID" ]; then
    break
  fi
  sleep 0.5
done
if [ -z "$OFFER_ID" ]; then
  echo "ERROR: No offer for order ${ORDER_ID} reached rider ${RIDER_ID} within 10s. Last offers: ${OFFERS_JSON:-<empty>}" >&2
  exit 1
fi

curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offers/${OFFER_ID}/accept" \
  -H "Authorization: Bearer ${RIDER_TOK}" | grep -q '"status":"accepted"'

echo "[8/10] Pinging rider location -> PICKED_UP -> DELIVERED ..."
curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/location" \
  -H "Authorization: Bearer ${RIDER_TOK}" \
  -H "Content-Type: application/json" \
  -d '{"lat":12.974,"lng":77.596,"speed":22}' >/dev/null

curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" \
  -H "Content-Type: application/json" \
  -d '{"status":"PICKED_UP"}' >/dev/null

curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" \
  -H "Content-Type: application/json" \
  -d '{"status":"DELIVERED"}' >/dev/null

echo "[9/10] Asking AI support (/api/support/ask) ..."
SUPPORT_JSON=$(curl -fsS -X POST "${BASE_URL}/api/support/ask" \
  -H "Authorization: Bearer ${CUST_TOK}" \
  -H "Content-Type: application/json" \
  -d "{\"question\":\"Where is my order?\",\"order_id\":\"${ORDER_ID}\"}")
echo "$SUPPORT_JSON" | grep -q '"status":"DELIVERED"'
echo "$SUPPORT_JSON" | grep -q '"grounded":true'

echo "[10/10] Opening SSE stream for up to 5s (/api/orders/${ORDER_ID}/track) ..."
SSE_OUT=$(curl -sS -N --max-time 5 \
  -H "Authorization: Bearer ${CUST_TOK}" \
  "${BASE_URL}/api/orders/${ORDER_ID}/track" || true)
echo "$SSE_OUT" | grep -q 'event: snapshot'
echo "$SSE_OUT" | grep -q 'event: delivered'

curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offline" \
  -H "Authorization: Bearer ${RIDER_TOK}" >/dev/null

echo "SMOKE PASS: order ${ORDER_ID} completed full lifecycle against ${BASE_URL}"
