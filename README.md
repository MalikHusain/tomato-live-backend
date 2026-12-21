# Tomato Live

> **3-line summary**:
> Tomato Live backend: Fastify/TypeScript + Postgres + Redis with a strict order state machine, idempotent order creation, and HMAC-verified idempotent payment webhooks.
> An async BullMQ dispatch worker offers READY orders to the nearest rider (Redis GEO) with 30 s offers, made race-safe by row locks, a partial unique index and atomic capacity reservation.
> SSE live tracking with a continuously updated ETA, a tool-calling AI support agent grounded in real order data, tests, a 100-rider simulator, rate limiting and batching/surge bonuses.

---

## Live SSE Tracking Contract (`GET /api/orders/:id/track`)

- **Auth**: `Authorization: Bearer <JWT>` header **or** `?token=<JWT>` query parameter (for browser `EventSource`). Allowed for the order's customer, restaurant, assigned rider, or admin. Auth/ownership errors (`401`/`403`/`404`/`429`) return the standard JSON error envelope before streaming starts.
- **Reconnect Replay**: Supports the standard `Last-Event-ID` header (or `?lastEventId=`) backed by a per-order Redis Stream (`MAXLEN ~100`, 24 h TTL).
- **Keepalive**: Sends `: ping` SSE comment every 15 s.
- **Throttling & Terminal Close**: `location` events are throttled to at most 1/sec per order. On `DELIVERED` or `CANCELLED`, a terminal event (`delivered` or `cancelled`) is emitted and the server closes the stream.

### Example `curl -N`
```bash
curl -N -H "Authorization: Bearer $TOKEN" https://HOST/api/orders/$ORDER_ID/track
```

### Sample SSE Frames
```text
id: 1734770000000-0
event: snapshot
data: {"id":"...","status":"READY","payment_status":"paid","rider":{"id":"...","lat":12.9716,"lng":77.5946},"eta_seconds":702,"eta_at":"2026-12-21T10:30:00.000Z","eta_state":"en_route_to_restaurant","timeline_tail":[...]}

id: 1734770002000-0
event: rider_assigned
data: {"rider_id":"...","offer_id":"...","status":"READY"}

id: 1734770008000-0
event: location
data: {"order_id":"...","rider_id":"...","lat":12.975,"lng":77.595,"speed":22,"heading":0,"at":"2026-12-21T10:20:08.000Z"}

id: 1734770008001-0
event: eta
data: {"eta_seconds":580,"eta_at":"2026-12-21T10:29:48.000Z","eta_state":"en_route_to_customer"}

id: 1734770600000-0
event: delivered
data: {"order_id":"...","status":"DELIVERED","at":"2026-12-21T10:30:00.000Z"}
```
