import { haversineKm } from '../../common/geoMath';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';
import { registerEtaCalculator } from '../orders/orders.service';
import { OrderRow, OrderStatus } from '../orders/stateMachine';

const ROAD_FACTOR = 1.3;
const DEFAULT_SPEED_KMH = 20;
const MIN_SPEED_KMH = 8;
const MAX_SPEED_KMH = 35;
const ASSUMED_SEARCHING_ARRIVAL_SEC = 300;
const PLACED_PREP_BUFFER_SEC = 600;
const ACCEPTED_PREP_BUFFER_SEC = 480;

export type EtaState =
  | 'searching'
  | 'en_route_to_restaurant'
  | 'en_route_to_customer'
  | 'delivered'
  | 'cancelled';

export interface EtaInput {
  status: OrderStatus;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  riderLat?: number | null;
  riderLng?: number | null;
  speedKmh?: number | null;
  prevEtaSeconds?: number | null;
  acceptedAtMs?: number | null;
  nowMs?: number;
}

export interface EtaResult {
  eta_seconds: number;
  eta_at: string | null;
  eta_state: EtaState;
}

export function roadDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  return haversineKm(lat1, lng1, lat2, lng2) * ROAD_FACTOR;
}

export function clampSpeedKmh(speedKmh?: number | null): number {
  if (speedKmh === undefined || speedKmh === null || !Number.isFinite(speedKmh) || speedKmh <= 0) {
    return DEFAULT_SPEED_KMH;
  }
  return Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, speedKmh));
}

export function updateSmoothedSpeedKmh(
  prevSpeedKmh: number | undefined | null,
  rawSpeedKmh: number | undefined | null
): number {
  if (
    rawSpeedKmh === undefined ||
    rawSpeedKmh === null ||
    !Number.isFinite(rawSpeedKmh) ||
    rawSpeedKmh <= 0
  ) {
    return clampSpeedKmh(prevSpeedKmh);
  }
  const clampedRaw = clampSpeedKmh(rawSpeedKmh);
  if (prevSpeedKmh === undefined || prevSpeedKmh === null || !Number.isFinite(prevSpeedKmh)) {
    return Number(clampedRaw.toFixed(2));
  }
  const ema = 0.4 * clampedRaw + 0.6 * clampSpeedKmh(prevSpeedKmh);
  return Number(clampSpeedKmh(ema).toFixed(2));
}

function travelSeconds(distKm: number, speedKmh: number): number {
  return (distKm / speedKmh) * 3600;
}

/**
 * Pure ETA calculation:
 * - Before rider assignment: assumed 5-min arrival + prep buffer + restaurant->customer travel ("searching").
 * - Assigned before pickup: rider->restaurant + remaining prep buffer + restaurant->customer ("en_route_to_restaurant").
 * - After pickup: rider->customer ("en_route_to_customer"), clamped to 0..60s within 100m.
 * - EMA-smoothed against previous ETA to prevent jitter; never negative.
 */
export function computeEta(input: EtaInput): EtaResult {
  const nowMs = input.nowMs ?? Date.now();

  if (input.status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_at: new Date(nowMs).toISOString(),
      eta_state: 'delivered',
    };
  }
  if (input.status === 'CANCELLED') {
    return {
      eta_seconds: 0,
      eta_at: null,
      eta_state: 'cancelled',
    };
  }

  let prepBufferSec = 0;
  if (input.status === 'PLACED') {
    prepBufferSec = PLACED_PREP_BUFFER_SEC;
  } else if (input.status === 'ACCEPTED') {
    const elapsedSec = input.acceptedAtMs ? Math.max(0, (nowMs - input.acceptedAtMs) / 1000) : 0;
    prepBufferSec = Math.max(0, ACCEPTED_PREP_BUFFER_SEC - elapsedSec);
  }

  const speed = clampSpeedKmh(input.speedKmh);
  const restToCustKm = roadDistanceKm(
    input.restaurantLat,
    input.restaurantLng,
    input.deliveryLat,
    input.deliveryLng
  );

  let rawEtaSec: number;
  let etaState: EtaState;
  let within100mAfterPickup = false;

  const hasRiderCoords =
    input.riderLat !== undefined &&
    input.riderLat !== null &&
    input.riderLng !== undefined &&
    input.riderLng !== null;

  if (!hasRiderCoords) {
    etaState = 'searching';
    rawEtaSec = ASSUMED_SEARCHING_ARRIVAL_SEC + prepBufferSec + travelSeconds(restToCustKm, DEFAULT_SPEED_KMH);
  } else if (input.status === 'PICKED_UP') {
    etaState = 'en_route_to_customer';
    const riderToCustStraightM =
      haversineKm(input.riderLat!, input.riderLng!, input.deliveryLat, input.deliveryLng) * 1000;
    const riderToCustRoadKm = roadDistanceKm(
      input.riderLat!,
      input.riderLng!,
      input.deliveryLat,
      input.deliveryLng
    );
    rawEtaSec = travelSeconds(riderToCustRoadKm, speed);
    if (riderToCustStraightM <= 100) {
      within100mAfterPickup = true;
      rawEtaSec = Math.min(60, rawEtaSec);
    }
  } else {
    etaState = 'en_route_to_restaurant';
    const riderToRestKm = roadDistanceKm(
      input.riderLat!,
      input.riderLng!,
      input.restaurantLat,
      input.restaurantLng
    );
    rawEtaSec =
      travelSeconds(riderToRestKm, speed) + prepBufferSec + travelSeconds(restToCustKm, speed);
  }

  let smoothedEta = rawEtaSec;
  if (
    input.prevEtaSeconds !== undefined &&
    input.prevEtaSeconds !== null &&
    Number.isFinite(input.prevEtaSeconds) &&
    hasRiderCoords
  ) {
    smoothedEta = 0.5 * rawEtaSec + 0.5 * input.prevEtaSeconds;
  }

  let etaSeconds = Math.max(0, Math.round(smoothedEta));
  if (within100mAfterPickup) {
    etaSeconds = Math.min(60, etaSeconds);
  }

  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    eta_state: etaState,
  };
}

export interface BatchedEtaInput {
  target: {
    status: OrderStatus;
    restaurantId: string;
    restaurantLat: number;
    restaurantLng: number;
    deliveryLat: number;
    deliveryLng: number;
    acceptedAtMs?: number | null;
  };
  peer: {
    status: OrderStatus;
    restaurantId: string;
    restaurantLat: number;
    restaurantLng: number;
    deliveryLat: number;
    deliveryLng: number;
  };
  riderLat: number | null;
  riderLng: number | null;
  speedKmh?: number | null;
  prevEtaSeconds?: number | null;
  nowMs?: number;
}

/**
 * Simple multi-stop ETA for a 2-order batch:
 * 1. Visit any unpicked restaurant(s) (same restaurant once; otherwise nearest pickup first).
 * 2. Visit active customer drop(s) nearer-first from the last stop.
 * Accumulates legs up to the target order's drop, applies prep buffer & EMA smoothing.
 */
export function computeBatchedEta(input: BatchedEtaInput): EtaResult {
  const nowMs = input.nowMs ?? Date.now();
  const { target, peer } = input;

  if (target.status === 'DELIVERED' || target.status === 'CANCELLED' || input.riderLat === null || input.riderLng === null) {
    return computeEta({
      status: target.status,
      restaurantLat: target.restaurantLat,
      restaurantLng: target.restaurantLng,
      deliveryLat: target.deliveryLat,
      deliveryLng: target.deliveryLng,
      riderLat: input.riderLat,
      riderLng: input.riderLng,
      speedKmh: input.speedKmh,
      prevEtaSeconds: input.prevEtaSeconds,
      acceptedAtMs: target.acceptedAtMs,
      nowMs,
    });
  }

  let curLat = input.riderLat;
  let curLng = input.riderLng;
  let routeKm = 0;

  const targetNeedsPickup = target.status === 'PLACED' || target.status === 'ACCEPTED' || target.status === 'READY';
  const peerNeedsPickup = peer.status === 'PLACED' || peer.status === 'ACCEPTED' || peer.status === 'READY';
  const peerNeedsDrop = peer.status !== 'DELIVERED' && peer.status !== 'CANCELLED';

  const pickups: Array<{ lat: number; lng: number }> = [];
  if (targetNeedsPickup) pickups.push({ lat: target.restaurantLat, lng: target.restaurantLng });
  if (peerNeedsPickup) {
    const sameSpot =
      targetNeedsPickup &&
      (target.restaurantId === peer.restaurantId ||
        haversineKm(target.restaurantLat, target.restaurantLng, peer.restaurantLat, peer.restaurantLng) <= 0.05);
    if (!sameSpot) {
      pickups.push({ lat: peer.restaurantLat, lng: peer.restaurantLng });
    }
  }

  // Visit nearer pending restaurant pickup first
  if (pickups.length === 2) {
    const d0 = haversineKm(curLat, curLng, pickups[0].lat, pickups[0].lng);
    const d1 = haversineKm(curLat, curLng, pickups[1].lat, pickups[1].lng);
    if (d1 < d0) pickups.reverse();
  }

  for (const p of pickups) {
    routeKm += roadDistanceKm(curLat, curLng, p.lat, p.lng);
    curLat = p.lat;
    curLng = p.lng;
  }

  // Visit nearer drop first after pickup(s)
  const targetDrop = { lat: target.deliveryLat, lng: target.deliveryLng, isTarget: true };
  const drops: Array<{ lat: number; lng: number; isTarget: boolean }> = [targetDrop];
  if (peerNeedsDrop) {
    drops.push({ lat: peer.deliveryLat, lng: peer.deliveryLng, isTarget: false });
  }

  if (drops.length === 2) {
    const dTarget = haversineKm(curLat, curLng, drops[0].lat, drops[0].lng);
    const dPeer = haversineKm(curLat, curLng, drops[1].lat, drops[1].lng);
    if (dPeer < dTarget) drops.reverse();
  }

  for (const d of drops) {
    routeKm += roadDistanceKm(curLat, curLng, d.lat, d.lng);
    curLat = d.lat;
    curLng = d.lng;
    if (d.isTarget) break;
  }

  let prepBufferSec = 0;
  if (target.status === 'ACCEPTED') {
    const elapsedSec = target.acceptedAtMs ? Math.max(0, (nowMs - target.acceptedAtMs) / 1000) : 0;
    prepBufferSec = Math.max(0, ACCEPTED_PREP_BUFFER_SEC - elapsedSec);
  }

  const speed = clampSpeedKmh(input.speedKmh);
  let rawEtaSec = travelSeconds(routeKm, speed) + prepBufferSec;
  const targetOnlyStraightM = haversineKm(input.riderLat, input.riderLng, target.deliveryLat, target.deliveryLng) * 1000;
  const within100m = target.status === 'PICKED_UP' && drops[0]?.isTarget && targetOnlyStraightM <= 100;
  if (within100m) rawEtaSec = Math.min(60, rawEtaSec);

  const smoothed =
    input.prevEtaSeconds !== undefined && input.prevEtaSeconds !== null && Number.isFinite(input.prevEtaSeconds)
      ? 0.5 * rawEtaSec + 0.5 * input.prevEtaSeconds
      : rawEtaSec;

  let etaSeconds = Math.max(0, Math.round(smoothed));
  if (within100m) etaSeconds = Math.min(60, etaSeconds);

  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    eta_state: targetNeedsPickup ? 'en_route_to_restaurant' : 'en_route_to_customer',
  };
}

export function orderEtaRedisKey(orderId: string): string {
  return `order:${orderId}:eta`;
}

export async function recomputeAndStoreOrderEta(
  orderId: string,
  riderOverride?: { lat: number; lng: number; speed?: number }
): Promise<EtaResult | null> {
  const res = await pool.query<
    OrderRow & { rest_lat: number; rest_lng: number; rider_db_lat: number | null; rider_db_lng: number | null }
  >(
    `SELECT o.*, rest.lat AS rest_lat, rest.lng AS rest_lng,
            ru.lat AS rider_db_lat, ru.lng AS rider_db_lng
     FROM orders o
     JOIN users rest ON rest.id = o.restaurant_id
     LEFT JOIN users ru ON ru.id = o.rider_id
     WHERE o.id = $1`,
    [orderId]
  );

  const ord = res.rows[0];
  if (!ord) return null;

  const etaKey = orderEtaRedisKey(orderId);
  const prevEtaHash = await redis.hgetall(etaKey);
  const prevEtaSeconds =
    prevEtaHash.eta_seconds !== undefined ? Number(prevEtaHash.eta_seconds) : undefined;
  const prevSpeedKmh =
    prevEtaHash.smoothed_speed_kmh !== undefined
      ? Number(prevEtaHash.smoothed_speed_kmh)
      : undefined;

  let riderLat: number | null = riderOverride?.lat ?? null;
  let riderLng: number | null = riderOverride?.lng ?? null;
  let rawSpeed = riderOverride?.speed;

  if (ord.rider_id && (riderLat === null || riderLng === null)) {
    const riderHash = await redis.hgetall(REDIS_KEYS.riderState(ord.rider_id));
    riderLat = riderHash.lat !== undefined ? Number(riderHash.lat) : ord.rider_db_lat;
    riderLng = riderHash.lng !== undefined ? Number(riderHash.lng) : ord.rider_db_lng;
    if (rawSpeed === undefined && riderHash.speed !== undefined) {
      rawSpeed = Number(riderHash.speed);
    }
  }

  const smoothedSpeed = updateSmoothedSpeedKmh(prevSpeedKmh, rawSpeed);

  let computed: EtaResult | null = null;
  if (config.BATCHING_ENABLED && ord.batched_with) {
    const peerRes = await pool.query<
      OrderRow & { rest_lat: number; rest_lng: number }
    >(
      `SELECT o.*, u.lat AS rest_lat, u.lng AS rest_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.id = $1`,
      [ord.batched_with]
    );
    const peer = peerRes.rows[0];
    if (peer) {
      computed = computeBatchedEta({
        target: {
          status: ord.status,
          restaurantId: ord.restaurant_id,
          restaurantLat: ord.rest_lat,
          restaurantLng: ord.rest_lng,
          deliveryLat: ord.delivery_lat,
          deliveryLng: ord.delivery_lng,
          acceptedAtMs: ord.accepted_at ? ord.accepted_at.getTime() : null,
        },
        peer: {
          status: peer.status,
          restaurantId: peer.restaurant_id,
          restaurantLat: peer.rest_lat,
          restaurantLng: peer.rest_lng,
          deliveryLat: peer.delivery_lat,
          deliveryLng: peer.delivery_lng,
        },
        riderLat,
        riderLng,
        speedKmh: smoothedSpeed,
        prevEtaSeconds,
      });
    }
  }

  if (!computed) {
    computed = computeEta({
      status: ord.status,
      restaurantLat: ord.rest_lat,
      restaurantLng: ord.rest_lng,
      deliveryLat: ord.delivery_lat,
      deliveryLng: ord.delivery_lng,
      riderLat,
      riderLng,
      speedKmh: smoothedSpeed,
      prevEtaSeconds,
      acceptedAtMs: ord.accepted_at ? ord.accepted_at.getTime() : null,
    });
  }

  await redis.hset(etaKey, {
    eta_seconds: String(computed.eta_seconds),
    eta_at: computed.eta_at ?? '',
    eta_state: computed.eta_state,
    smoothed_speed_kmh: String(smoothedSpeed),
    updated_at: new Date().toISOString(),
  });
  await redis.expire(etaKey, 86_400);

  return computed;
}

const ETA_CACHE_TTL_MS = 10_000;

export async function getOrderEta(
  order: OrderRow
): Promise<{ eta_seconds: number | null; eta_at: string | null; eta_state: string | null }> {
  const cached = await redis.hgetall(orderEtaRedisKey(order.id));
  const isTerminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';

  if (cached.eta_seconds !== undefined && cached.eta_state !== undefined) {
    if (isTerminal) {
      const expectedState = order.status === 'DELIVERED' ? 'delivered' : 'cancelled';
      if (cached.eta_state === expectedState) {
        return {
          eta_seconds: Number(cached.eta_seconds),
          eta_at: cached.eta_at ? cached.eta_at : null,
          eta_state: cached.eta_state,
        };
      }
    } else if (cached.updated_at) {
      const ageMs = Date.now() - Date.parse(cached.updated_at);
      if (Number.isFinite(ageMs) && ageMs <= ETA_CACHE_TTL_MS) {
        return {
          eta_seconds: Number(cached.eta_seconds),
          eta_at: cached.eta_at ? cached.eta_at : null,
          eta_state: cached.eta_state,
        };
      }
    }
  }

  const computed = await recomputeAndStoreOrderEta(order.id);
  if (!computed) {
    return { eta_seconds: null, eta_at: null, eta_state: null };
  }
  return computed;
}

export function initEtaCalculator(): void {
  registerEtaCalculator(getOrderEta);
}
