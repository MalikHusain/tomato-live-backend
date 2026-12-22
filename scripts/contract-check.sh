#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${1:-}"
if [ -z "$BASE_URL" ]; then
  echo "Usage: scripts/contract-check.sh <BASE_URL>" >&2
  exit 1
fi
BASE_URL="${BASE_URL%/}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

sign_wh() {
  local ts="$1"
  local body="$2"
  printf '%s' "${ts}.${body}" | openssl dgst -sha256 -hmac "${WEBHOOK_SECRET}" -hex | sed 's/^.* //'
}

assert_err_envelope() {
  local json="$1"
  local expected_code="$2"
  echo "$json" | node -e "
    const d = JSON.parse(require('fs').readFileSync(0,'utf8'));
    if (!d.error || typeof d.error.code !== 'string' || typeof d.error.message !== 'string' ||
        typeof d.error.details !== 'object' || typeof d.error.request_id !== 'string' || !d.error.request_id) {
      console.error('Invalid error envelope:', d);
      process.exit(1);
    }
    if ('${expected_code}' && d.error.code !== '${expected_code}') {
      console.error('Expected error code ${expected_code}, got', d.error.code);
      process.exit(1);
    }
  "
}

echo "[1/8] Checking /api/eval/actors edge cases (omitted, n=0, keys, n=500 under 5s) ..."
OMITTED=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" -H "Content-Type: application/json" -d '{}')
echo "$OMITTED" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(!Array.isArray(d.riders)||d.riders.length!==0||d.restaurants.length!==0||d.customers.length!==0) process.exit(1);"

ZERO=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" -H "Content-Type: application/json" -d '{"riders":0,"restaurants":0,"customers":0}')
echo "$ZERO" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(d.riders.length!==0||d.restaurants.length!==0||d.customers.length!==0) process.exit(1);"

T0=$(node -e "console.log(Date.now())")
LARGE=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" -H "Content-Type: application/json" -d '{"riders":500,"restaurants":1,"customers":2,"near":{"lat":23.0225,"lng":72.5714},"rider_capacity":2}')
T1=$(node -e "console.log(Date.now())")
ELAPSED_MS=$((T1 - T0))
echo "  500-rider seed completed in ${ELAPSED_MS} ms"
[ "$ELAPSED_MS" -lt 5000 ]
echo "$LARGE" | node -e "
  const d=JSON.parse(require('fs').readFileSync(0,'utf8'));
  if(d.riders.length!==500||!d.riders[0].id||!d.riders[0].token||typeof d.riders[0].capacity!=='number') process.exit(1);
  if(!d.restaurants[0].id||!d.restaurants[0].token||!d.customers[0].id||!d.customers[0].token) process.exit(1);
"

# Seed clean small isolated cohort away from 500-rider crowd for deterministic flow assertions
ACTORS=$(curl -fsS -X POST "${BASE_URL}/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{"riders":1,"restaurants":1,"customers":2,"near":{"lat":22.5726,"lng":88.3639},"rider_capacity":2}')
RIDER_ID=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.riders[0].id);")
RIDER_TOK=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.riders[0].token);")
REST_ID=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.restaurants[0].id);")
REST_TOK=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.restaurants[0].token);")
CUST_TOK=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.customers[0].token);")
CUST2_TOK=$(echo "$ACTORS" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.customers[1].token);")

echo "[2/8] Checking lenient POST /api/orders shapes + idempotency + 400/422 errors ..."
RUN_NONCE=$(date +%s)-$RANDOM
SHAPES=(
  "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"price\":120,\"qty\":2}],\"delivery\":{\"lat\":22.58,\"lng\":88.37}}"
  "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Thali\",\"price\":150,\"quantity\":1}],\"delivery_location\":{\"lat\":22.58,\"lng\":88.37}}"
  "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"unit_price\":200}],\"drop\":{\"lat\":22.58,\"lng\":88.37}}"
  "{\"restaurant_id\":\"${REST_ID}\",\"total\":333,\"delivery_lat\":22.58,\"delivery_lng\":88.37}"
  "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"price\":99,\"qty\":1}]}"
)
IDX=0
SHAPE_IDS=()
for BODY in "${SHAPES[@]}"; do
  RES=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
    -H "Authorization: Bearer ${CUST_TOK}" \
    -H "Idempotency-Key: cc-${RUN_NONCE}-${IDX}" \
    -H "Content-Type: application/json" \
    -d "$BODY")
  SID=$(echo "$RES" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(!d.id||d.status!=='PLACED'||typeof d.total!=='number') process.exit(1); console.log(d.id);")
  SHAPE_IDS+=("$SID")
  IDX=$((IDX + 1))
done

# Missing Idempotency-Key -> 400
NO_KEY_CODE=$(curl -sS -o "${TMP_DIR}/cc_nokey.json" -w "%{http_code}" -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"total\":100}")
[ "$NO_KEY_CODE" = "400" ]
assert_err_envelope "$(cat "${TMP_DIR}/cc_nokey.json")" "MISSING_IDEMPOTENCY_KEY"

# Replay + key reuse conflict
MAIN_KEY="cc-main-${RUN_NONCE}"
O_JSON=$(curl -fsS -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" -H "Idempotency-Key: ${MAIN_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Roll\",\"price\":180,\"quantity\":2}],\"delivery\":{\"lat\":22.58,\"lng\":88.37}}")
ORDER_ID=$(echo "$O_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")
ORDER_TOTAL=$(echo "$O_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).total)")

REP_CODE=$(curl -sS -o "${TMP_DIR}/cc_rep.json" -w "%{http_code}" -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" -H "Idempotency-Key: ${MAIN_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Roll\",\"price\":180,\"quantity\":2}],\"delivery\":{\"lat\":22.58,\"lng\":88.37}}")
[ "$REP_CODE" = "200" ]
[ "$(cat "${TMP_DIR}/cc_rep.json" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).id)")" = "$ORDER_ID" ]

REUSE_CODE=$(curl -sS -o "${TMP_DIR}/cc_reuse.json" -w "%{http_code}" -X POST "${BASE_URL}/api/orders" \
  -H "Authorization: Bearer ${CUST_TOK}" -H "Idempotency-Key: ${MAIN_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"restaurant_id\":\"${REST_ID}\",\"items\":[{\"name\":\"Roll\",\"price\":999,\"quantity\":2}]}")
[ "$REUSE_CODE" = "422" ]
assert_err_envelope "$(cat "${TMP_DIR}/cc_reuse.json")" "IDEMPOTENCY_KEY_REUSED"

echo "[3/8] Checking unpaid accept 409 + raw-body whitespace/forged/stale/replay webhooks ..."
UNPAID_CODE=$(curl -sS -o "${TMP_DIR}/cc_unpaid.json" -w "%{http_code}" -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" -H "Content-Type: application/json" -d '{"status":"ACCEPTED"}')
[ "$UNPAID_CODE" = "409" ]
assert_err_envelope "$(cat "${TMP_DIR}/cc_unpaid.json")" "PAYMENT_REQUIRED"

TS=$(date +%s)
PRETTY_WH=$(printf '{\n  "id": "evt_cc_%s",\n  "type": "payment.succeeded",\n  "data": {\n    "order_id": "%s",\n    "amount": %s\n  }\n}' "${RUN_NONCE}" "${ORDER_ID}" "${ORDER_TOTAL}")
SIG=$(sign_wh "$TS" "$PRETTY_WH")

FORGED_CODE=$(curl -sS -o "${TMP_DIR}/cc_forged.json" -w "%{http_code}" -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" -H "X-Signature: t=${TS},v1=$(printf '0%.0s' {1..64})" -d "$PRETTY_WH")
[ "$FORGED_CODE" = "401" ]
assert_err_envelope "$(cat "${TMP_DIR}/cc_forged.json")" "INVALID_SIGNATURE"

STALE_TS=$((TS - 600))
STALE_SIG=$(sign_wh "$STALE_TS" "$PRETTY_WH")
STALE_CODE=$(curl -sS -o "${TMP_DIR}/cc_stale.json" -w "%{http_code}" -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" -H "X-Signature: t=${STALE_TS},v1=${STALE_SIG}" -d "$PRETTY_WH")
[ "$STALE_CODE" = "400" ]
assert_err_envelope "$(cat "${TMP_DIR}/cc_stale.json")" "STALE_SIGNATURE"

curl -fsS -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" -H "X-Signature: t=${TS},v1=${SIG}" -d "$PRETTY_WH" | grep -q '"received":true'

REPLAY_WH=$(curl -fsS -X POST "${BASE_URL}/api/payments/webhook" \
  -H "Content-Type: application/json" -H "X-Signature: t=${TS},v1=${SIG}" -d "$PRETTY_WH")
echo "$REPLAY_WH" | grep -q '"duplicate":true'

echo "[4/8] Checking lowercase/alias status transitions -> offers -> accept -> PICKED_UP -> DELIVERED ..."
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" -H "Content-Type: application/json" \
  -d '{"status":"accepted"}' | grep -q '"status":"ACCEPTED"'
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${REST_TOK}" -H "Content-Type: application/json" \
  -d '{"to_status":"ready"}' | grep -q '"status":"READY"'

OFFER_ID=""
for _ in $(seq 1 20); do
  OFFERS_JSON=$(curl -fsS "${BASE_URL}/api/riders/${RIDER_ID}/offers" -H "Authorization: Bearer ${RIDER_TOK}")
  OFFER_ID=$(echo "$OFFERS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const m=(d.offers||[]).find(o=>o.order_id==='${ORDER_ID}'); if(m) console.log(m.offer_id);" 2>/dev/null || true)
  [ -n "$OFFER_ID" ] && break
  sleep 0.4
done
[ -n "$OFFER_ID" ]

curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offers/${OFFER_ID}/accept" \
  -H "Authorization: Bearer ${RIDER_TOK}" | grep -q '"status":"accepted"'

curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" -H "Content-Type: application/json" \
  -d '{"status":"picked-up"}' | grep -q '"status":"PICKED_UP"'
curl -fsS -X POST "${BASE_URL}/api/orders/${ORDER_ID}/status" \
  -H "Authorization: Bearer ${RIDER_TOK}" -H "Content-Type: application/json" \
  -d '{"status":"DELIVERED"}' | grep -q '"status":"DELIVERED"'

echo "[5/8] Checking /docs & /docs/json coverage + 401/403/404 error envelope shapes ..."
curl -fsS "${BASE_URL}/docs" >/dev/null
DOCS=$(curl -fsS "${BASE_URL}/docs/json")
echo "$DOCS" | node -e "
  const spec = JSON.parse(require('fs').readFileSync(0,'utf8'));
  const paths = Object.keys(spec.paths || {});
  const required = ['/health','/api/auth/register','/api/auth/login','/api/orders','/api/orders/{id}/status','/api/orders/{id}/track','/api/payments/webhook','/api/riders/{id}/location','/api/riders/{id}/offers','/api/support/ask','/api/admin/invariants','/api/admin/surge'];
  for (const r of required) { if (!paths.includes(r)) { console.error('Missing OpenAPI path:', r); process.exit(1); } }
"

C401=$(curl -sS -o "${TMP_DIR}/cc_401.json" -w "%{http_code}" "${BASE_URL}/api/auth/me")
[ "$C401" = "401" ] && assert_err_envelope "$(cat "${TMP_DIR}/cc_401.json")" "UNAUTHORIZED"

C403=$(curl -sS -o "${TMP_DIR}/cc_403.json" -w "%{http_code}" "${BASE_URL}/api/orders/${ORDER_ID}" -H "Authorization: Bearer ${CUST2_TOK}")
[ "$C403" = "403" ] && assert_err_envelope "$(cat "${TMP_DIR}/cc_403.json")" "FORBIDDEN"

C404=$(curl -sS -o "${TMP_DIR}/cc_404.json" -w "%{http_code}" "${BASE_URL}/api/does-not-exist")
[ "$C404" = "404" ] && assert_err_envelope "$(cat "${TMP_DIR}/cc_404.json")" "NOT_FOUND"

echo "[6/8] Checking SSE with Bearer header AND ?token= query param ..."
SSE_HDR=$(curl -sS -N --max-time 4 -H "Authorization: Bearer ${CUST_TOK}" "${BASE_URL}/api/orders/${ORDER_ID}/track" || true)
echo "$SSE_HDR" | grep -q 'event: snapshot'

SSE_Q=$(curl -sS -N --max-time 4 "${BASE_URL}/api/orders/${ORDER_ID}/track?token=${CUST_TOK}" || true)
echo "$SSE_Q" | grep -q 'event: snapshot'

echo "[7/8] Checking AI support ask (with and without order_id, tracking + delay questions) ..."
for Q_BODY in \
  "{\"question\":\"Where is my order?\",\"order_id\":\"${ORDER_ID}\"}" \
  "{\"question\":\"Why is my order late?\",\"order_id\":\"${ORDER_ID}\"}"; do
  S_RES=$(curl -fsS -X POST "${BASE_URL}/api/support/ask" \
    -H "Authorization: Bearer ${CUST_TOK}" -H "Content-Type: application/json" -d "$Q_BODY")
  echo "$S_RES" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(d.grounded!==true||d.status!=='DELIVERED'||d.order_id!=='${ORDER_ID}'||!d.answer) process.exit(1);"
done
for Q_BODY in \
  '{"question":"Where is my order?"}' \
  '{"question":"Why is my order late?"}'; do
  S_RES=$(curl -fsS -X POST "${BASE_URL}/api/support/ask" \
    -H "Authorization: Bearer ${CUST_TOK}" -H "Content-Type: application/json" -d "$Q_BODY")
  echo "$S_RES" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); if(d.grounded!==true||d.status!=='PLACED'||!d.order_id||!d.answer) process.exit(1);"
done

echo "[8/8] Checking 429 rate-limit error envelope on /api/support/ask burst ..."
BURST_429=$(node -e "
  (async () => {
    const resps = await Promise.all(Array.from({ length: 26 }, () =>
      fetch('${BASE_URL}/api/support/ask', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ${CUST2_TOK}',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ question: 'Where is my order?' })
      })
    ));
    const hit = resps.find((r) => r.status === 429);
    if (!hit) {
      console.error('No 429 returned across 26 parallel support/ask calls; statuses:', resps.map((r) => r.status).join(','));
      process.exit(1);
    }
    console.log(await hit.text());
  })().catch((e) => { console.error(e); process.exit(1); });
")
assert_err_envelope "$BURST_429" "RATE_LIMITED"

# Clean up all leftover test orders from step [2/8] and mark rider offline
for SID in "${SHAPE_IDS[@]}"; do
  curl -fsS -X POST "${BASE_URL}/api/orders/${SID}/cancel" \
    -H "Authorization: Bearer ${CUST_TOK}" \
    -H "Content-Type: application/json" \
    -d '{"reason":"contract_check_cleanup"}' | grep -q '"status":"CANCELLED"'
done
curl -fsS -X POST "${BASE_URL}/api/riders/${RIDER_ID}/offline" -H "Authorization: Bearer ${RIDER_TOK}" >/dev/null

echo "CONTRACT CHECK PASS: all compatibility assertions verified against ${BASE_URL}"
