import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';

export interface NearestRiderQuery {
  lat: number;
  lng: number;
  radiusKm: number;
  count?: number;
  excludeIds?: string[];
}

export interface NearbyRiderResult {
  riderId: string;
  distanceKm: number;
}

/**
 * Queries Redis GEO index for online riders within `radiusKm` of `(lat, lng)` ordered nearest-first.
 */
export async function findNearestRiders(query: NearestRiderQuery): Promise<NearbyRiderResult[]> {
  const count = query.count ?? 50;
  const exclude = new Set(query.excludeIds ?? []);
  const fetchLimit = count + exclude.size;

  const raw = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    query.lng,
    query.lat,
    'BYRADIUS',
    query.radiusKm,
    'km',
    'ASC',
    'COUNT',
    fetchLimit,
    'WITHDIST'
  )) as Array<[string, string]>;

  const results: NearbyRiderResult[] = [];
  for (const [riderId, distStr] of raw) {
    if (exclude.has(riderId)) continue;
    results.push({
      riderId,
      distanceKm: Number(distStr),
    });
    if (results.length >= count) break;
  }

  return results;
}
