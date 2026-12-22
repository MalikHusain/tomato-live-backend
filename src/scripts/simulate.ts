import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

interface CliArgs {
  base: string;
  riders: number;
  orders: number;
  minutes: number;
  adminToken?: string;
  webhookSecret: string;
  reportOut?: string;
  bonusCheck: boolean;
  shape: 'default' | 'grader';
  pollMs: number;
}

function parseArgs(argv: string[]): CliArgs {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--')) {
      const key = k.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith('--')) {
        args[key] = val;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }

  return {
    base: (args.base ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    riders: Number(args.riders ?? 100),
    orders: Number(args.orders ?? 200),
    minutes: Number(args.minutes ?? 2),
    adminToken: args['admin-token'],
    webhookSecret: args['webhook-secret'] ?? process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    reportOut: args['report-out'],
    bonusCheck: args['bonus-check'] === 'true',
    shape: args.shape === 'grader' ? 'grader' : 'default',
    pollMs: Math.max(50, Number(args['poll-ms'] ?? 900)),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function signWebhook(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

async function httpJson<T>(
  url: string,
  init: RequestInit = {}
): Promise<{ status: number; headers: Headers; body: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = {} as T;
  try {
    body = text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    body = { raw: text } as unknown as T;
  }
  return { status: res.status, headers: res.headers, body };
}

function moveToward(
  lat: number,
  lng: number,
  targetLat: number,
  targetLng: number,
  stepDeg = 0.0012
): { lat: number; lng: number } {
  const dLat = targetLat - lat;
  const dLng = targetLng - lng;
  const dist = Math.hypot(dLat, dLng);
  if (dist <= stepDeg || dist === 0) {
    return { lat: targetLat, lng: targetLng };
  }
  return {
    lat: Number((lat + (dLat / dist) * stepDeg).toFixed(6)),
    lng: Number((lng + (dLng / dist) * stepDeg).toFixed(6)),
  };
}

interface SeededRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
}

interface SeededActor {
  id: string;
  token: string;
  lat: number;
  lng: number;
}

interface TrackedOrder {
  id: string;
  customerToken: string;
  restaurantToken: string;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  readyAtMs?: number;
  assignedAtMs?: number;
  deliveredAtMs?: number;
  status?: string;
  riderId?: string | null;
}

interface SseSampleStats {
  orderId: string;
  events: string[];
  etas: number[];
  monotoneOrNonNegative: boolean;
  error?: string;
}

async function runSseSample(
  baseUrl: string,
  orderId: string,
  customerToken: string,
  signal: AbortSignal
): Promise<SseSampleStats> {
  const stats: SseSampleStats = {
    orderId,
    events: [],
    etas: [],
    monotoneOrNonNegative: true,
  };
  try {
    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: {
        authorization: `Bearer ${customerToken}`,
        accept: 'text/event-stream',
      },
      signal,
    });
    if (!res.ok || !res.body) {
      stats.error = `HTTP ${res.status}`;
      return stats;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (!block.trim() || block.trim().startsWith(':')) continue;
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        stats.events.push(eventName);
        if (dataLines.length > 0) {
          try {
            const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
            if (typeof parsed.eta_seconds === 'number') {
              if (parsed.eta_seconds < 0) stats.monotoneOrNonNegative = false;
              stats.etas.push(parsed.eta_seconds);
            }
          } catch {
            // ignore
          }
        }
        if (eventName === 'delivered' || eventName === 'cancelled') {
          return stats;
        }
      }
    }
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string };
    if (e.name !== 'AbortError') {
      stats.error = e.message ?? 'SSE error';
    }
  }
  return stats;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const runId = crypto.randomBytes(4).toString('hex');
  const startMs = Date.now();

  console.log(
    `[Simulator] Starting run ${runId} against ${opts.base} (shape=${opts.shape}, riders=${opts.riders}, orders=${opts.orders}, minutes=${opts.minutes})`
  );

  // 1. Seed actors via public eval endpoint
  const numRestaurants =
    opts.shape === 'grader' ? 1 : Math.max(5, Math.min(20, Math.ceil(opts.riders / 10)));
  const numCustomers =
    opts.shape === 'grader' ? 2 : Math.max(20, Math.min(100, Math.ceil(opts.orders / 3)));

  const seedRes = await httpJson<{
    riders: SeededRider[];
    restaurants: SeededActor[];
    customers: SeededActor[];
  }>(`${opts.base}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: opts.riders,
      restaurants: numRestaurants,
      customers: numCustomers,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });

  if (seedRes.status !== 200 || !seedRes.body.riders?.length) {
    console.error('Failed to seed eval actors:', seedRes.status, seedRes.body);
    process.exit(1);
  }

  const { riders, restaurants, customers } = seedRes.body;
  const riderState = new Map(
    riders.map((r) => ({
      id: r.id,
      token: r.token,
      capacity: r.capacity,
      lat: r.lat,
      lng: r.lng,
      lastTs: Date.now(),
      heldOrders: new Set<string>(),
      activeTargets: new Map<string, { lat: number; lng: number }>(),
    })).map((s) => [s.id, s])
  );

  // External invariant trackers
  const seenRiderByOrder = new Map<string, string>();
  const doubleAssignments: Array<{ orderId: string; firstRider: string; secondRider: string }> = [];
  const capacityBreaches: Array<{ riderId: string; held: number; capacity: number }> = [];
  let idempotencyChecks = 0;
  let idempotencyFailures = 0;
  let forgedWebhooksSent = 0;
  let forgedWebhooksRejected = 0;
  let replayedWebhooksSent = 0;
  let replayedWebhooksDeduped = 0;
  let offersIgnoredCount = 0;
  let lateAcceptAttempted = 0;
  let lateAcceptRejected409 = 0;
  let lateAcceptUnexpectedSuccess = 0;
  let unexpected429s = 0;
  let maxSurgeSeen = 1.0;
  let surgedOrdersCount = 0;
  const ignoredOfferKeys = new Set<string>();
  const ignoredOrderIds = new Set<string>();
  const handledOfferKeys = new Set<string>();
  const lateAcceptPromises: Promise<void>[] = [];
  const deliveryTasks: Promise<void>[] = [];

  function recordRiderObservation(orderId: string, riderId: string): void {
    const prev = seenRiderByOrder.get(orderId);
    if (prev && prev !== riderId) {
      doubleAssignments.push({ orderId, firstRider: prev, secondRider: riderId });
    } else if (!prev) {
      seenRiderByOrder.set(orderId, riderId);
    }
  }

  // Track active simulation lifecycle
  let stopRiders = false;
  const ordersById = new Map<string, TrackedOrder>();
  const sseAbort = new AbortController();
  const sseSamplePromises: Promise<SseSampleStats>[] = [];
  const sseSampleInterval = Math.max(1, Math.floor(opts.orders / 20));

  // 2. Rider location pingers (every 5s, staggered)
  const pingLoops = riders.map(async (r, idx) => {
    await sleep((idx * 50) % 5000);
    while (!stopRiders) {
      const st = riderState.get(r.id)!;
      const firstTarget = st.activeTargets.values().next().value as
        | { lat: number; lng: number }
        | undefined;
      if (firstTarget) {
        const next = moveToward(st.lat, st.lng, firstTarget.lat, firstTarget.lng, 0.0015);
        st.lat = next.lat;
        st.lng = next.lng;
      } else {
        st.lat = Number((st.lat + (Math.random() - 0.5) * 0.0003).toFixed(6));
        st.lng = Number((st.lng + (Math.random() - 0.5) * 0.0003).toFixed(6));
      }
      st.lastTs = Math.max(st.lastTs + 1000, Date.now());
      await httpJson(`${opts.base}/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${r.token}`,
        },
        body: JSON.stringify({
          lat: st.lat,
          lng: st.lng,
          ts: st.lastTs,
          speed: 22,
        }),
      }).catch(() => {});
      await sleep(5000);
    }
  });

  // 3. Rider offer pollers (every ~1s, staggered)
  const offerLoops = riders.map(async (r, idx) => {
    await sleep((idx * 10) % 1000);
    while (!stopRiders) {
      const offersRes = await httpJson<{
        offers?: Array<{
          offer_id: string;
          order_id: string;
          expires_at: string;
          restaurant_lat: number;
          restaurant_lng: number;
          delivery_lat: number;
          delivery_lng: number;
        }>;
      }>(`${opts.base}/api/riders/${r.id}/offers`, {
        headers: { authorization: `Bearer ${r.token}` },
      }).catch(() => null);

      if (offersRes?.status === 200 && Array.isArray(offersRes.body.offers)) {
        const st = riderState.get(r.id)!;
        for (const off of offersRes.body.offers) {
          if (handledOfferKeys.has(off.offer_id) || ignoredOfferKeys.has(off.offer_id)) {
            continue;
          }

          // Deliberately ignore ~10% of offers to exercise TTL expiry & late-accept rejection
          const shouldIgnore = Math.random() < 0.1;
          if (shouldIgnore) {
            ignoredOfferKeys.add(off.offer_id);
            ignoredOrderIds.add(off.order_id);
            offersIgnoredCount++;
            const expiresMs = Date.parse(off.expires_at);
            const waitMs = Math.max(500, expiresMs - Date.now() + 1200);
            lateAcceptPromises.push(
              (async () => {
                await sleep(waitMs);
                lateAcceptAttempted++;
                const lateRes = await httpJson<{ error?: { code?: string } }>(
                  `${opts.base}/api/riders/${r.id}/offers/${off.offer_id}/accept`,
                  {
                    method: 'POST',
                    headers: { authorization: `Bearer ${r.token}` },
                  }
                ).catch(() => null);
                if (lateRes?.status === 409) {
                  lateAcceptRejected409++;
                } else if (lateRes?.status === 200) {
                  lateAcceptUnexpectedSuccess++;
                }
              })()
            );
            continue;
          }

          handledOfferKeys.add(off.offer_id);
          const accRes = await httpJson<{ ok?: boolean; order?: { rider_id?: string } }>(
            `${opts.base}/api/riders/${r.id}/offers/${off.offer_id}/accept`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${r.token}` },
            }
          ).catch(() => null);

          if (accRes?.status === 200) {
            recordRiderObservation(off.order_id, r.id);
            st.heldOrders.add(off.order_id);
            if (st.heldOrders.size > st.capacity) {
              capacityBreaches.push({
                riderId: r.id,
                held: st.heldOrders.size,
                capacity: st.capacity,
              });
            }
            st.activeTargets.set(off.order_id, {
              lat: off.restaurant_lat,
              lng: off.restaurant_lng,
            });

            const tracked = ordersById.get(off.order_id);
            if (tracked) {
              tracked.assignedAtMs = Date.now();
              tracked.riderId = r.id;
            }

            deliveryTasks.push(
              (async () => {
                await sleep(800 + Math.random() * 1000);
                await httpJson(`${opts.base}/api/orders/${off.order_id}/status`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${r.token}`,
                  },
                  body: JSON.stringify({ status: 'PICKED_UP' }),
                });
                st.activeTargets.set(off.order_id, {
                  lat: off.delivery_lat,
                  lng: off.delivery_lng,
                });

                await sleep(1200 + Math.random() * 1500);
                const delRes = await httpJson(`${opts.base}/api/orders/${off.order_id}/status`, {
                  method: 'POST',
                  headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${r.token}`,
                  },
                  body: JSON.stringify({ status: 'DELIVERED' }),
                });
                if (delRes.status === 200) {
                  st.heldOrders.delete(off.order_id);
                  st.activeTargets.delete(off.order_id);
                  if (tracked) {
                    tracked.deliveredAtMs = Date.now();
                    tracked.status = 'DELIVERED';
                  }
                }
              })()
            );
          }
        }
      }
      await sleep(opts.pollMs);
    }
  });

  // 4. Customers + Restaurants order flow spread across creation window
  const totalWindowMs = opts.minutes * 60_000;
  const creationWindowMs = Math.max(5_000, Math.floor(totalWindowMs * 0.55));
  const orderIntervalMs = creationWindowMs / Math.max(1, opts.orders);
  const orderPipelines: Promise<void>[] = [];

  for (let i = 0; i < opts.orders; i++) {
    const targetOffsetMs = Math.floor(i * orderIntervalMs);
    orderPipelines.push(
      (async () => {
        const delay = startMs + targetOffsetMs - Date.now();
        if (delay > 0) await sleep(delay);

        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const idempKey = `sim-${runId}-${i}`;
        const orderBody = {
          restaurant_id: rest.id,
          items: [{ name: `Dish ${i % 10}`, price: 200, quantity: 1 }],
          delivery: {
            lat: Number((rest.lat + (Math.random() - 0.5) * 0.025).toFixed(6)),
            lng: Number((rest.lng + (Math.random() - 0.5) * 0.025).toFixed(6)),
          },
        };

        const createRes = await httpJson<{
          id: string;
          total: number;
          surge_multiplier?: number;
          delivery_fee?: number;
        }>(`${opts.base}/api/orders`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': idempKey,
          },
          body: JSON.stringify(orderBody),
        });

        if (createRes.status === 429) unexpected429s++;
        if (createRes.status !== 201 || !createRes.body.id) {
          throw new Error(`Order create failed at #${i}: HTTP ${createRes.status}`);
        }
        if (typeof createRes.body.surge_multiplier === 'number') {
          maxSurgeSeen = Math.max(maxSurgeSeen, createRes.body.surge_multiplier);
          if (createRes.body.surge_multiplier > 1.0) surgedOrdersCount++;
        }

        const orderId = createRes.body.id;
        const tracked: TrackedOrder = {
          id: orderId,
          customerToken: cust.token,
          restaurantToken: rest.token,
          restaurantLat: rest.lat,
          restaurantLng: rest.lng,
          deliveryLat: orderBody.delivery.lat,
          deliveryLng: orderBody.delivery.lng,
        };
        ordersById.set(orderId, tracked);

        // 5% duplicate Idempotency-Key check
        if (i % 20 === 0) {
          idempotencyChecks++;
          const replayRes = await httpJson<{ id: string }>(`${opts.base}/api/orders`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${cust.token}`,
              'idempotency-key': idempKey,
            },
            body: JSON.stringify(orderBody),
          });
          if (
            replayRes.status !== 200 ||
            replayRes.headers.get('idempotent-replay') !== 'true' ||
            replayRes.body.id !== orderId
          ) {
            idempotencyFailures++;
          }
        }

        // Send valid signed payment webhook
        const evtId = `evt_sim_${runId}_${i}`;
        const webhookRaw = JSON.stringify({
          id: evtId,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: createRes.body.total },
        });
        const sig = signWebhook(webhookRaw, opts.webhookSecret);

        // 5% forged webhook check
        if (i % 20 === 1) {
          forgedWebhooksSent++;
          const forgedRes = await httpJson(`${opts.base}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
            },
            body: webhookRaw,
          });
          if (forgedRes.status === 401) forgedWebhooksRejected++;
        }

        const payRes = await httpJson(`${opts.base}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': sig,
          },
          body: webhookRaw,
        });
        if (payRes.status !== 200) {
          throw new Error(`Payment webhook failed for ${orderId}: HTTP ${payRes.status}`);
        }

        // 5% replayed webhook check
        if (i % 20 === 2) {
          replayedWebhooksSent++;
          const repPayRes = await httpJson<{ duplicate?: boolean }>(
            `${opts.base}/api/payments/webhook`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-signature': signWebhook(webhookRaw, opts.webhookSecret),
              },
              body: webhookRaw,
            }
          );
          if (repPayRes.status === 200 && repPayRes.body.duplicate === true) {
            replayedWebhooksDeduped++;
          }
        }

        // Restaurant ACCEPT -> random prep -> READY
        await httpJson(`${opts.base}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        });

        // Sample 20 orders with live SSE listener
        if (i % sseSampleInterval === 0 && sseSamplePromises.length < 20) {
          sseSamplePromises.push(runSseSample(opts.base, orderId, cust.token, sseAbort.signal));
        }

        await sleep(300 + Math.random() * 700);
        const readyRes = await httpJson(`${opts.base}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        });
        if (readyRes.status === 200) {
          tracked.readyAtMs = Date.now();
        }
      })()
    );
  }

  await Promise.all(orderPipelines);
  console.log(`[Simulator] All ${opts.orders} orders placed & readied. Draining deliveries...`);

  // Drain until all orders are DELIVERED or deadline (totalWindowMs + 45s grace for 30s TTL expiries)
  const drainDeadline = startMs + Math.max(totalWindowMs + 45_000, 90_000);
  while (Date.now() < drainDeadline) {
    const allTracked = Array.from(ordersById.values());
    const notDelivered = allTracked.filter((o) => o.status !== 'DELIVERED');
    if (notDelivered.length === 0 && lateAcceptPromises.length === lateAcceptAttempted) {
      break;
    }
    await sleep(1000);
  }

  await Promise.allSettled(deliveryTasks);
  await Promise.allSettled(lateAcceptPromises);
  stopRiders = true;
  sseAbort.abort();
  await Promise.allSettled([...pingLoops, ...offerLoops, ...sseSamplePromises]);

  // Cleanly mark seeded riders offline so back-to-back simulator runs don't hit stale riders
  await Promise.allSettled(
    riders.map((r) =>
      httpJson(`${opts.base}/api/riders/${r.id}/offline`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}` },
      })
    )
  );

  // 5. External verification across all orders via GET /api/orders/:id
  const allOrders = Array.from(ordersById.values());
  const readyToAssignedLatenciesMs: number[] = [];
  const firstTryLatenciesMs: number[] = [];
  let deliveredCount = 0;
  let batchedOrdersCount = 0;
  const stragglers: Array<{ id: string; status: string }> = [];

  for (let i = 0; i < allOrders.length; i += 25) {
    const batch = allOrders.slice(i, i + 25);
    await Promise.all(
      batch.map(async (ord) => {
        const res = await httpJson<{
          id: string;
          status: string;
          rider_id: string | null;
          batched_with: string | null;
          surge_multiplier?: number;
          ready_at: string | null;
          assigned_at: string | null;
        }>(`${opts.base}/api/orders/${ord.id}`, {
          headers: { authorization: `Bearer ${ord.customerToken}` },
        });
        if (res.status === 200) {
          ord.status = res.body.status;
          if (res.body.batched_with) {
            batchedOrdersCount++;
          }
          if (res.body.rider_id) {
            recordRiderObservation(ord.id, res.body.rider_id);
          }
          if (res.body.status === 'DELIVERED') {
            deliveredCount++;
          } else {
            stragglers.push({ id: ord.id, status: res.body.status });
          }
          if (res.body.ready_at && res.body.assigned_at) {
            const latMs = Date.parse(res.body.assigned_at) - Date.parse(res.body.ready_at);
            if (Number.isFinite(latMs) && latMs >= 0) {
              readyToAssignedLatenciesMs.push(latMs);
              if (!ignoredOrderIds.has(ord.id)) {
                firstTryLatenciesMs.push(latMs);
              }
            }
          }
        }
      })
    );
  }

  readyToAssignedLatenciesMs.sort((a, b) => a - b);
  firstTryLatenciesMs.sort((a, b) => a - b);
  const p50Ms = percentile(readyToAssignedLatenciesMs, 50);
  const p95Ms = percentile(readyToAssignedLatenciesMs, 95);
  const firstTryP50Ms = percentile(firstTryLatenciesMs, 50);
  const firstTryP95Ms = percentile(firstTryLatenciesMs, 95);
  const elapsedSec = (Date.now() - startMs) / 1000;
  const throughputPerMin = Number(((deliveredCount / elapsedSec) * 60).toFixed(1));

  const sseResults = await Promise.all(sseSamplePromises);
  const sseWithEvents = sseResults.filter((s) => s.events.includes('snapshot') && s.events.length >= 2);
  const sseNonNegative = sseResults.every((s) => s.monotoneOrNonNegative);

  let adminInvariants: Record<string, unknown> | null = null;
  let adminViolations = 0;
  let adminSurgeCells = 0;
  if (opts.adminToken) {
    const invRes = await httpJson<Record<string, unknown> & { total_violations?: number }>(
      `${opts.base}/api/admin/invariants`,
      { headers: { authorization: `Bearer ${opts.adminToken}` } }
    );
    if (invRes.status === 200) {
      adminInvariants = invRes.body;
      adminViolations = Number(invRes.body.total_violations ?? 0);
    }
    const surgeRes = await httpJson<{ cells?: unknown[] }>(
      `${opts.base}/api/admin/surge`,
      { headers: { authorization: `Bearer ${opts.adminToken}` } }
    );
    if (surgeRes.status === 200 && Array.isArray(surgeRes.body.cells)) {
      adminSurgeCells = surgeRes.body.cells.length;
    }
  }

  let bonusRateLimitCheckOk = true;
  let bonusRateLimitHeadersSeen = false;
  let bonusRateLimit429Seen = false;
  let bonusSurgeCheckOk = true;
  let bonusSurgeMultiplierSeen = maxSurgeSeen;
  if (opts.bonusCheck) {
    // 1. Throwaway customer rate-limit probe: check X-RateLimit-* headers on /api/orders,
    // then burst /api/support/ask (20/min default limit) to confirm 429 RATE_LIMITED + Retry-After
    const throwaway = await httpJson<{
      restaurants: SeededActor[];
      customers: SeededActor[];
    }>(`${opts.base}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riders: 0, restaurants: 1, customers: 1 }),
    });
    if (throwaway.status === 200 && throwaway.body.customers?.[0] && throwaway.body.restaurants?.[0]) {
      const bcust = throwaway.body.customers[0];
      const brest = throwaway.body.restaurants[0];
      const hdrProbe = await httpJson(`${opts.base}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bcust.token}`,
          'idempotency-key': `bonus-rl-hdr-${runId}`,
        },
        body: JSON.stringify({
          restaurant_id: brest.id,
          items: [{ name: 'RL Header Probe', price: 100, quantity: 1 }],
        }),
      });
      if (hdrProbe.headers.get('x-ratelimit-limit') && hdrProbe.headers.get('x-ratelimit-remaining') !== null) {
        bonusRateLimitHeadersSeen = true;
      }

      for (let b = 0; b < 28; b++) {
        const bRes = await httpJson<{ error?: { code?: string } }>(`${opts.base}/api/support/ask`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bcust.token}`,
          },
          body: JSON.stringify({ question: 'Where is my order?' }),
        });
        if (bRes.headers.get('x-ratelimit-limit') && bRes.headers.get('x-ratelimit-remaining') !== null) {
          bonusRateLimitHeadersSeen = true;
        }
        if (bRes.status === 429 && bRes.body.error?.code === 'RATE_LIMITED' && bRes.headers.get('retry-after')) {
          bonusRateLimit429Seen = true;
          break;
        }
      }
      bonusRateLimitCheckOk = bonusRateLimitHeadersSeen && bonusRateLimit429Seen;
    } else {
      bonusRateLimitCheckOk = false;
    }

    // 2. Surge-under-load probe (external HTTP): if main balanced run had supply > demand,
    // verify an isolated high-demand cell produces surge_multiplier > 1.0 and scaled delivery_fee
    if (maxSurgeSeen > 1.0) {
      bonusSurgeCheckOk = true;
    } else {
      const surgeActors = await httpJson<{
        restaurants: SeededActor[];
        customers: SeededActor[];
      }>(`${opts.base}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          riders: 0,
          restaurants: 1,
          customers: 1,
          near: { lat: 11.0168, lng: 76.9558 },
        }),
      });
      if (surgeActors.status === 200 && surgeActors.body.customers?.[0] && surgeActors.body.restaurants?.[0]) {
        const sCust = surgeActors.body.customers[0];
        const sRest = surgeActors.body.restaurants[0];
        const createdIds: string[] = [];
        for (let k = 0; k < 4; k++) {
          const cRes = await httpJson<{ id: string; total: number }>(`${opts.base}/api/orders`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${sCust.token}`,
              'idempotency-key': `bonus-surge-seed-${runId}-${k}`,
            },
            body: JSON.stringify({
              restaurant_id: sRest.id,
              items: [{ name: 'Surge Seed', price: 200, quantity: 1 }],
            }),
          });
          if (cRes.status === 201 && cRes.body.id) {
            createdIds.push(cRes.body.id);
            const rawWh = JSON.stringify({
              id: `evt_bonus_surge_${runId}_${k}`,
              type: 'payment.succeeded',
              data: { order_id: cRes.body.id, amount: cRes.body.total },
            });
            await httpJson(`${opts.base}/api/payments/webhook`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-signature': signWebhook(rawWh, opts.webhookSecret),
              },
              body: rawWh,
            });
            await httpJson(`${opts.base}/api/orders/${cRes.body.id}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${sRest.token}`,
              },
              body: JSON.stringify({ status: 'ACCEPTED' }),
            });
          }
        }
        // Wait for the 10s surge-worker tick to compute demand>supply for the isolated cell
        await sleep(11_000);
        const sCheck = await httpJson<{
          id: string;
          total: number;
          delivery_fee: number;
          surge_multiplier: number;
        }>(`${opts.base}/api/orders`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${sCust.token}`,
            'idempotency-key': `bonus-surge-check-${runId}`,
          },
          body: JSON.stringify({
            restaurant_id: sRest.id,
            items: [{ name: 'Surge Probe', price: 200, quantity: 1 }],
          }),
        });
        if (sCheck.status === 201) {
          createdIds.push(sCheck.body.id);
          bonusSurgeMultiplierSeen = Number(sCheck.body.surge_multiplier ?? 1.0);
          bonusSurgeCheckOk =
            sCheck.body.surge_multiplier > 1.0 &&
            sCheck.body.delivery_fee > 25 &&
            sCheck.body.total === 200;
        } else {
          bonusSurgeCheckOk = false;
        }
        // Cleanly cancel throwaway orders so system invariants remain zero
        for (const oid of createdIds) {
          await httpJson(`${opts.base}/api/orders/${oid}/cancel`, {
            method: 'POST',
            headers: { authorization: `Bearer ${sCust.token}` },
          });
        }
      } else {
        bonusSurgeCheckOk = false;
      }
    }
  }

  const passed =
    doubleAssignments.length === 0 &&
    capacityBreaches.length === 0 &&
    idempotencyFailures === 0 &&
    forgedWebhooksRejected === forgedWebhooksSent &&
    replayedWebhooksDeduped === replayedWebhooksSent &&
    lateAcceptUnexpectedSuccess === 0 &&
    unexpected429s === 0 &&
    stragglers.length === 0 &&
    sseNonNegative &&
    adminViolations === 0 &&
    (!opts.bonusCheck || (bonusRateLimitCheckOk && bonusSurgeCheckOk && batchedOrdersCount > 0));

  const reportLines = [
    `# Tomato Live Simulator Report`,
    ``,
    `- **Run ID**: \`${runId}\``,
    `- **Target**: \`${opts.base}\``,
    `- **Config**: shape=${opts.shape}, ${opts.riders} riders (capacity 2), ${numRestaurants} restaurants, ${numCustomers} customers, ${opts.orders} orders, ${opts.minutes} min target window (bonusCheck=${opts.bonusCheck})`,
    `- **Elapsed**: ${elapsedSec.toFixed(1)} s`,
    `- **Result**: **${passed ? 'PASS' : 'FAIL'}**`,
    ``,
    `## Metrics`,
    `| Metric | Value |`,
    `|---|---|`,
    `| Orders placed & delivered | ${deliveredCount} / ${opts.orders} |`,
    `| Throughput | ${throughputPerMin} orders/min |`,
    `| READY → assigned latency (p50) | ${p50Ms.toFixed(0)} ms |`,
    `| READY → assigned latency (p95) | ${p95Ms.toFixed(0)} ms |`,
    `| READY → assigned, non-ignored orders (p50 / p95) | ${firstTryP50Ms.toFixed(0)} ms / ${firstTryP95Ms.toFixed(0)} ms (n=${firstTryLatenciesMs.length}) |`,
    `| Offers deliberately ignored (expired) | ${offersIgnoredCount} |`,
    `| Late accept attempts (rejected 409 / total) | ${lateAcceptRejected409} / ${lateAcceptAttempted} (unexpected 200: ${lateAcceptUnexpectedSuccess}) |`,
    `| Double assignments observed | ${doubleAssignments.length} |`,
    `| Capacity breaches observed | ${capacityBreaches.length} |`,
    `| Unexpected 429s during main run | ${unexpected429s} |`,
    `| Idempotency duplicate checks passed | ${idempotencyChecks - idempotencyFailures} / ${idempotencyChecks} |`,
    `| Forged webhooks rejected (401) | ${forgedWebhooksRejected} / ${forgedWebhooksSent} |`,
    `| Replayed webhooks deduped | ${replayedWebhooksDeduped} / ${replayedWebhooksSent} |`,
    `| SSE sampled streams with live events | ${sseWithEvents.length} / ${sseResults.length} (non-negative ETA: ${sseNonNegative}) |`,
    `| Batched orders (batched_with set) | ${batchedOrdersCount} / ${opts.orders} |`,
    `| Surged orders (>1.0x) / max multiplier | ${surgedOrdersCount} / ${maxSurgeSeen.toFixed(2)}x |`,
    ...(opts.bonusCheck
      ? [
          `| Bonus rate-limit probe (headers + 429 burst) | ${bonusRateLimitCheckOk ? 'PASS' : 'FAIL'} (headers=${bonusRateLimitHeadersSeen}, 429=${bonusRateLimit429Seen}) |`,
          `| Bonus surge probe (>1.0x under demand) | ${bonusSurgeCheckOk ? 'PASS' : 'FAIL'} (multiplier=${bonusSurgeMultiplierSeen.toFixed(2)}x) |`,
        ]
      : []),
    ...(adminInvariants
      ? [
          `| Admin /api/admin/invariants violations | ${adminViolations} |`,
          `| Admin /api/admin/surge tracked cells | ${adminSurgeCells} |`,
        ]
      : []),
  ];

  if (stragglers.length > 0) {
    reportLines.push('', `## Stragglers (${stragglers.length})`, '```json', JSON.stringify(stragglers.slice(0, 10), null, 2), '```');
  }

  const reportText = reportLines.join('\n');
  console.log('\n' + reportText + '\n');

  if (opts.reportOut) {
    const outPath = path.resolve(process.cwd(), opts.reportOut);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, reportText + '\n', 'utf8');
  }

  if (!passed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[Simulator] Fatal error:', err);
  process.exit(1);
});
