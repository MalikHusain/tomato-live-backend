import { redis } from '../db/redis';
import { haversineKm } from './geoMath';

export interface RiderPendingOfferItem {
  offer_id: string;
  order_id: string;
  status: string;
  created_at: string;
  expires_at: string;
  restaurant_id: string;
  restaurant_lat: number;
  restaurant_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  distance_km: number;
}

const OFFERS_CACHE_TTL_SEC = 15;
const OFFERS_VER_TTL_SEC = 3600;

function offersCacheKey(riderId: string): string {
  return `rider:${riderId}:offers_cache`;
}

function offersVerKey(riderId: string): string {
  return `rider:${riderId}:offers_ver`;
}

// Atomic CAS: only populate cache if offers_ver did not advance while Postgres was queried,
// preventing a slow reader from re-seeding stale offers after a concurrent create/accept/expire/cancel.
const SET_IF_VER_UNCHANGED_LUA = `
local cur = redis.call('GET', KEYS[1])
if (not cur and ARGV[1] == '') or cur == ARGV[1] then
  redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
  return 1
end
return 0
`;

export async function invalidateRiderOffersCache(riderId: string): Promise<void> {
  const verKey = offersVerKey(riderId);
  const cacheKey = offersCacheKey(riderId);
  try {
    const pipe = redis.pipeline();
    pipe.incr(verKey);
    pipe.expire(verKey, OFFERS_VER_TTL_SEC);
    pipe.del(cacheKey);
    await pipe.exec();
  } catch {
    // Fail-open: cached entry expires within OFFERS_CACHE_TTL_SEC
  }
}

export async function readCachedRiderOffers(riderId: string): Promise<
  | { hit: true; offers: RiderPendingOfferItem[] }
  | { hit: false; verBefore: string | null; cachedLat?: number; cachedLng?: number }
> {
  try {
    const pipe = redis.pipeline();
    pipe.get(offersVerKey(riderId));
    pipe.get(offersCacheKey(riderId));
    pipe.hgetall(`rider:${riderId}`);
    const results = await pipe.exec();

    const verRaw = results?.[0]?.[1];
    const cacheRaw = results?.[1]?.[1];
    const stateMap = (results?.[2]?.[1] ?? {}) as Record<string, string>;

    const parsedLat = stateMap.lat ? Number(stateMap.lat) : undefined;
    const parsedLng = stateMap.lng ? Number(stateMap.lng) : undefined;
    const cachedLat = parsedLat !== undefined && Number.isFinite(parsedLat) ? parsedLat : undefined;
    const cachedLng = parsedLng !== undefined && Number.isFinite(parsedLng) ? parsedLng : undefined;

    if (typeof cacheRaw === 'string') {
      // Fast path for the ~95% empty-poll case: avoid allocating/parsing rider coords or offers array
      if (cacheRaw === '[]') {
        return { hit: true, offers: [] };
      }
      const parsed = JSON.parse(cacheRaw) as unknown;
      if (Array.isArray(parsed)) {
        const nowMs = Date.now();
        // Enforce expires_at on read so expired offers are never served even before sweeper runs
        const live = (parsed as RiderPendingOfferItem[])
          .filter((item) => Date.parse(item.expires_at) > nowMs)
          .map((item) =>
            cachedLat !== undefined && cachedLng !== undefined
              ? {
                  ...item,
                  distance_km: Number(
                    haversineKm(cachedLat, cachedLng, item.restaurant_lat, item.restaurant_lng).toFixed(3)
                  ),
                }
              : item
          );
        return { hit: true, offers: live };
      }
    }

    return {
      hit: false,
      verBefore: typeof verRaw === 'string' ? verRaw : '',
      cachedLat,
      cachedLng,
    };
  } catch {
    return { hit: false, verBefore: null };
  }
}

export async function writeCachedRiderOffersIfUnchanged(
  riderId: string,
  verBefore: string | null,
  offers: RiderPendingOfferItem[]
): Promise<void> {
  if (verBefore === null) return;
  try {
    await redis.eval(
      SET_IF_VER_UNCHANGED_LUA,
      2,
      offersVerKey(riderId),
      offersCacheKey(riderId),
      verBefore,
      JSON.stringify(offers),
      String(OFFERS_CACHE_TTL_SEC)
    );
  } catch {
    // Fail-open
  }
}
