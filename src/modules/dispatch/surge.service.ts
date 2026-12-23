import { encodeGeohash, geohashNeighbors } from '../../common/geoMath';
import { logger } from '../../common/logger';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';

export interface SurgeCellStats {
  geohash: string;
  demand: number;
  supply: number;
  multiplier: number;
  updated_at: string;
}

const SURGE_CELL_PREFIX = 'surge:cell:';
const SURGE_SNAPSHOT_KEY = 'surge:snapshot';
const SURGE_TTL_SEC = 60;

export function computeRawSurgeMultiplier(demand: number, supply: number): number {
  if (demand <= 0) return 1.0;
  if (supply <= 0) return 2.5;
  if (demand <= supply) return 1.0;
  const raw = 1 + 0.25 * (demand / supply - 1);
  return Number(Math.min(2.5, Math.max(1.0, raw)).toFixed(2));
}

export function smoothSurgeMultiplier(prev: number | undefined | null, raw: number): number {
  const clampedRaw = Math.min(2.5, Math.max(1.0, raw));
  if (prev === undefined || prev === null || !Number.isFinite(prev)) {
    return Number(clampedRaw.toFixed(2));
  }
  const smoothed = 0.6 * clampedRaw + 0.4 * prev;
  return Number(Math.min(2.5, Math.max(1.0, smoothed)).toFixed(2));
}

export async function recomputeSurgeCells(): Promise<{
  updated_at: string;
  cells: SurgeCellStats[];
}> {
  const nowIso = new Date().toISOString();
  if (!config.SURGE_ENABLED) {
    return { updated_at: nowIso, cells: [] };
  }

  const [demandRes, ridersRes, prevRaw] = await Promise.all([
    pool.query<{ rest_lat: number; rest_lng: number }>(
      `SELECT u.lat AS rest_lat, u.lng AS rest_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE (o.status = 'READY' AND o.rider_id IS NULL)
          OR (o.status = 'ACCEPTED' AND o.payment_status = 'paid')`
    ),
    pool.query<{
      user_id: string;
      capacity: number;
      reserved_slots: number;
      db_lat: number | null;
      db_lng: number | null;
    }>(
      `SELECT r.user_id, r.capacity, r.reserved_slots, u.lat AS db_lat, u.lng AS db_lng
       FROM riders r
       JOIN users u ON u.id = r.user_id
       WHERE r.is_online = true`
    ),
    redis.get(SURGE_SNAPSHOT_KEY).catch(() => null),
  ]);

  const prevByCell = new Map<string, number>();
  if (prevRaw) {
    try {
      const parsed = JSON.parse(prevRaw) as { cells?: SurgeCellStats[] };
      for (const c of parsed.cells ?? []) {
        prevByCell.set(c.geohash, c.multiplier);
      }
    } catch {
      // ignore corrupt snapshot
    }
  }

  const demandByCell = new Map<string, number>();
  for (const row of demandRes.rows) {
    const hash = encodeGeohash(row.rest_lat, row.rest_lng, 5);
    demandByCell.set(hash, (demandByCell.get(hash) ?? 0) + 1);
  }

  const freeSlotsByCell = new Map<string, number>();
  if (ridersRes.rows.length > 0) {
    const riderPositions = await redis
      .geopos(REDIS_KEYS.ridersGeo, ...ridersRes.rows.map((r) => r.user_id))
      .catch(() => [] as Array<[string, string] | null>);

    for (let i = 0; i < ridersRes.rows.length; i++) {
      const r = ridersRes.rows[i];
      const freeSlots = Math.max(0, r.capacity - r.reserved_slots);
      if (freeSlots <= 0) continue;
      const geo = riderPositions[i];
      const lng = geo ? Number(geo[0]) : r.db_lng;
      const lat = geo ? Number(geo[1]) : r.db_lat;
      if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const hash = encodeGeohash(lat, lng, 5);
      freeSlotsByCell.set(hash, (freeSlotsByCell.get(hash) ?? 0) + freeSlots);
    }
  }

  const activeCells = new Set<string>([
    ...demandByCell.keys(),
    ...freeSlotsByCell.keys(),
    ...prevByCell.keys(),
  ]);

  const cells: SurgeCellStats[] = [];
  const pipe = redis.pipeline();

  for (const hash of activeCells) {
    const demand = demandByCell.get(hash) ?? 0;
    let supply = freeSlotsByCell.get(hash) ?? 0;
    for (const neighbor of geohashNeighbors(hash)) {
      supply += freeSlotsByCell.get(neighbor) ?? 0;
    }

    const raw = computeRawSurgeMultiplier(demand, supply);
    const multiplier = smoothSurgeMultiplier(prevByCell.get(hash), raw);

    // Drop stale cells that cooled back down to baseline with zero active demand/supply
    if (demand === 0 && supply === 0 && multiplier <= 1.0) {
      pipe.del(`${SURGE_CELL_PREFIX}${hash}`);
      continue;
    }

    const entry: SurgeCellStats = {
      geohash: hash,
      demand,
      supply,
      multiplier,
      updated_at: nowIso,
    };
    cells.push(entry);
    pipe.set(`${SURGE_CELL_PREFIX}${hash}`, String(multiplier), 'EX', SURGE_TTL_SEC);
  }

  cells.sort((a, b) => b.multiplier - a.multiplier || b.demand - a.demand);
  const snapshot = { updated_at: nowIso, cells };
  pipe.set(SURGE_SNAPSHOT_KEY, JSON.stringify(snapshot), 'EX', SURGE_TTL_SEC);
  await pipe.exec().catch((err) => {
    logger.warn({ err }, 'Failed to persist surge snapshot in Redis');
  });

  return snapshot;
}

export async function getSurgeMultiplierForPoint(lat: number, lng: number): Promise<number> {
  if (!config.SURGE_ENABLED) return 1.0;

  const hash = encodeGeohash(lat, lng, 5);
  try {
    const cached = await redis.get(`${SURGE_CELL_PREFIX}${hash}`);
    if (cached !== null) {
      const n = Number(cached);
      if (Number.isFinite(n) && n >= 1.0 && n <= 2.5) {
        return Number(n.toFixed(2));
      }
    }
  } catch (err) {
    logger.warn({ err, geohash: hash }, 'Surge cache lookup failed; defaulting to 1.0');
  }
  return 1.0;
}

export async function getAdminSurgeSnapshot(): Promise<{
  enabled: boolean;
  updated_at: string;
  cells: SurgeCellStats[];
}> {
  if (!config.SURGE_ENABLED) {
    return { enabled: false, updated_at: new Date().toISOString(), cells: [] };
  }

  try {
    const raw = await redis.get(SURGE_SNAPSHOT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { updated_at: string; cells: SurgeCellStats[] };
      const ageMs = Date.now() - Date.parse(parsed.updated_at);
      if (Number.isFinite(ageMs) && ageMs <= 10_000) {
        return { enabled: true, updated_at: parsed.updated_at, cells: parsed.cells };
      }
    }
  } catch {
    // Recompute cleanly on cache read failure
  }

  const fresh = await recomputeSurgeCells();
  return { enabled: true, ...fresh };
}

let surgeTimer: NodeJS.Timeout | null = null;

export function startSurgeWorker(): void {
  if (surgeTimer) return;
  const intervalMs = 10_000;
  surgeTimer = setInterval(() => {
    void recomputeSurgeCells().catch((err) =>
      logger.error({ err }, 'Error in surge cell recompute worker')
    );
  }, intervalMs);
  surgeTimer.unref();
}

export async function stopSurgeWorker(): Promise<void> {
  if (surgeTimer) {
    clearInterval(surgeTimer);
    surgeTimer = null;
  }
}
