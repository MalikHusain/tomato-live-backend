import { haversineKm } from '../../common/geoMath';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';
import { findNearestRiders } from '../riders/geo';

export interface BatchCandidateInput {
  orderId: string;
  restaurantId: string;
  restLat: number;
  restLng: number;
  deliveryLat: number;
  deliveryLng: number;
  excludeIds: Set<string>;
}

export interface BatchCandidate {
  riderId: string;
  distanceKm: number;
  existingOrderId: string;
}

/**
 * Finds conservative 2-order batching candidates:
 * - Rider online, reserved_slots < capacity (cap-1 riders naturally excluded), no pending offer,
 *   and holding exactly 1 live non-batched order (READY or PICKED_UP).
 * - Pickup proximity: if existing order is READY, new restaurant is same or <=150m of existing restaurant;
 *   if existing order is PICKED_UP, new restaurant is <=150m of rider's current position.
 * - Drop proximity: new drop <=1.0km from existing order's drop.
 * - Detour fairness: rider's distance to new restaurant <= nearestFreeRiderDist + 150m.
 */
export async function findBatchCandidates(input: BatchCandidateInput): Promise<BatchCandidate[]> {
  if (!config.BATCHING_ENABLED) return [];

  // Query active unbatched single-order riders who have spare capacity and no pending offers
  const rowsRes = await pool.query<{
    rider_id: string;
    reserved_slots: number;
    capacity: number;
    rider_db_lat: number | null;
    rider_db_lng: number | null;
    existing_order_id: string;
    existing_status: 'READY' | 'PICKED_UP';
    existing_rest_id: string;
    existing_rest_lat: number;
    existing_rest_lng: number;
    existing_drop_lat: number;
    existing_drop_lng: number;
  }>(
    `SELECT r.user_id AS rider_id,
            r.reserved_slots,
            r.capacity,
            ru.lat AS rider_db_lat,
            ru.lng AS rider_db_lng,
            o.id AS existing_order_id,
            o.status AS existing_status,
            o.restaurant_id AS existing_rest_id,
            rest.lat AS existing_rest_lat,
            rest.lng AS existing_rest_lng,
            o.delivery_lat AS existing_drop_lat,
            o.delivery_lng AS existing_drop_lng
     FROM riders r
     JOIN users ru ON ru.id = r.user_id
     JOIN orders o ON o.rider_id = r.user_id
     JOIN users rest ON rest.id = o.restaurant_id
     WHERE r.is_online = true
       AND r.reserved_slots < r.capacity
       AND o.id <> $1
       AND o.status IN ('READY', 'PICKED_UP')
       AND o.batched_with IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f WHERE f.rider_id = r.user_id AND f.status = 'pending'
       )
       AND (
         SELECT count(*) FROM orders o2
         WHERE o2.rider_id = r.user_id AND o2.status IN ('READY', 'PICKED_UP')
       ) = 1`,
    [input.orderId]
  );

  const prefiltered: Array<{ row: (typeof rowsRes.rows)[number]; dropGapKm: number }> = [];
  for (const row of rowsRes.rows) {
    if (input.excludeIds.has(row.rider_id)) continue;
    const dropGapKm = haversineKm(
      input.deliveryLat,
      input.deliveryLng,
      row.existing_drop_lat,
      row.existing_drop_lng
    );
    if (dropGapKm > 1.0) continue;
    if (row.existing_status === 'READY') {
      const sameRestaurant = row.existing_rest_id === input.restaurantId;
      const restDistKm = sameRestaurant
        ? 0
        : haversineKm(input.restLat, input.restLng, row.existing_rest_lat, row.existing_rest_lng);
      if (!sameRestaurant && restDistKm > 0.15) continue;
    }
    prefiltered.push({ row, dropGapKm });
  }
  if (prefiltered.length === 0) return [];

  // Determine nearest free rider distance for the +150m detour cap only when geometry matched
  let nearestFreeDistKm = Infinity;
  const nearRiders = await findNearestRiders({
    lat: input.restLat,
    lng: input.restLng,
    radiusKm: 10,
    count: 25,
    excludeIds: Array.from(input.excludeIds),
  });
  if (nearRiders.length > 0) {
    const freeRes = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM riders
       WHERE user_id = ANY($1::uuid[]) AND is_online = true AND reserved_slots < capacity`,
      [nearRiders.map((n) => n.riderId)]
    );
    const freeSet = new Set(freeRes.rows.map((r) => r.user_id));
    const nearestFree = nearRiders.find((n) => freeSet.has(n.riderId));
    if (nearestFree) {
      nearestFreeDistKm = nearestFree.distanceKm;
    }
  }

  // Batch lookup current rider coordinates from Redis GEO
  const geoPositions = await redis
    .geopos(REDIS_KEYS.ridersGeo, ...prefiltered.map((p) => p.row.rider_id))
    .catch(() => [] as Array<[string, string] | null>);

  const candidates: Array<BatchCandidate & { scoreKm: number }> = [];

  for (let i = 0; i < prefiltered.length; i++) {
    const { row, dropGapKm } = prefiltered[i];

    const geo = geoPositions[i];
    const riderLat = geo ? Number(geo[1]) : row.rider_db_lat;
    const riderLng = geo ? Number(geo[0]) : row.rider_db_lng;
    if (
      riderLat === null ||
      riderLng === null ||
      !Number.isFinite(riderLat) ||
      !Number.isFinite(riderLng)
    ) {
      continue;
    }
    const riderToNewRestKm = haversineKm(riderLat, riderLng, input.restLat, input.restLng);

    // Detour bound <= nearestFreeDist + 150 m
    if (Number.isFinite(nearestFreeDistKm) && riderToNewRestKm > nearestFreeDistKm + 0.15) {
      continue;
    }

    if (row.existing_status === 'PICKED_UP') {
      // Already carrying existing order (PICKED_UP): new restaurant must be <= 150 m from rider
      if (riderToNewRestKm > 0.15) continue;
    }

    candidates.push({
      riderId: row.rider_id,
      distanceKm: Number(riderToNewRestKm.toFixed(3)),
      existingOrderId: row.existing_order_id,
      scoreKm: riderToNewRestKm + dropGapKm,
    });
  }

  candidates.sort((a, b) => a.scoreKm - b.scoreKm);
  return candidates.map(({ riderId, distanceKm, existingOrderId }) => ({
    riderId,
    distanceKm,
    existingOrderId,
  }));
}
