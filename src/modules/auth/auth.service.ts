import crypto from 'node:crypto';
import { AppError } from '../../common/errors';
import { hashPassword, signToken, UserRole, verifyPassword } from '../../common/auth';
import { pool, withTx } from '../../db/pool';
import { redis } from '../../db/redis';

export interface RegisterInput {
  role: UserRole;
  name: string;
  email: string;
  password: string;
  lat: number;
  lng: number;
  capacity?: number;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
}

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:lastseen',
  ridersHistoryQueue: 'riders:history_queue',
  riderState: (id: string) => `rider:${id}`,
  riderActiveOrders: (id: string) => `rider:${id}:active_orders`,
};

function jitterCoord(lat: number, lng: number, maxKm: number): { lat: number; lng: number } {
  const r = maxKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(theta)) / 111.32;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const dLng = (r * Math.sin(theta)) / (111.32 * cosLat);
  return {
    lat: Number((lat + dLat).toFixed(6)),
    lng: Number((lng + dLng).toFixed(6)),
  };
}

export async function registerUser(input: RegisterInput) {
  const passwordHash = hashPassword(input.password);
  const capacity = input.capacity ?? 2;

  try {
    const user = await withTx(async (client) => {
      const userRes = await client.query<{
        id: string;
        role: UserRole;
        name: string;
        email: string;
        lat: number;
        lng: number;
        created_at: Date;
      }>(
        `INSERT INTO users (role, name, email, password_hash, lat, lng)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, role, name, email, lat, lng, created_at`,
        [input.role, input.name, input.email.toLowerCase(), passwordHash, input.lat, input.lng]
      );

      const created = userRes.rows[0];
      if (input.role === 'rider') {
        await client.query(
          `INSERT INTO riders (user_id, capacity, reserved_slots, is_online, last_seen_at)
           VALUES ($1, $2, 0, false, now())`,
          [created.id, capacity]
        );
      }

      return created;
    });

    const token = signToken({ id: user.id, role: user.role, name: user.name });
    return {
      user: {
        id: user.id,
        role: user.role,
        name: user.name,
        email: user.email,
        lat: user.lat,
        lng: user.lng,
        ...(user.role === 'rider' ? { capacity } : {}),
      },
      token,
    };
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginInput) {
  const res = await pool.query<{
    id: string;
    role: UserRole;
    name: string;
    email: string;
    password_hash: string | null;
    lat: number;
    lng: number;
  }>(
    `SELECT id, role, name, email, password_hash, lat, lng
     FROM users
     WHERE email = $1`,
    [input.email.toLowerCase()]
  );

  const user = res.rows[0];
  if (!user || !user.password_hash || !verifyPassword(input.password, user.password_hash)) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const token = signToken({ id: user.id, role: user.role, name: user.name });
  return {
    user: {
      id: user.id,
      role: user.role,
      name: user.name,
      email: user.email,
      lat: user.lat,
      lng: user.lng,
    },
    token,
  };
}

export async function getUserProfile(userId: string) {
  const res = await pool.query<{
    id: string;
    role: UserRole;
    name: string;
    email: string | null;
    lat: number;
    lng: number;
    created_at: Date;
    capacity: number | null;
    reserved_slots: number | null;
    is_online: boolean | null;
  }>(
    `SELECT u.id, u.role, u.name, u.email, u.lat, u.lng, u.created_at,
            r.capacity, r.reserved_slots, r.is_online
     FROM users u
     LEFT JOIN riders r ON r.user_id = u.id
     WHERE u.id = $1`,
    [userId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }

  return {
    id: row.id,
    role: row.role,
    name: row.name,
    email: row.email,
    lat: row.lat,
    lng: row.lng,
    created_at: row.created_at.toISOString(),
    ...(row.role === 'rider'
      ? {
          capacity: row.capacity ?? 2,
          reserved_slots: row.reserved_slots ?? 0,
          is_online: row.is_online ?? false,
        }
      : {}),
  };
}

export async function seedEvalActors(input: EvalActorsInput) {
  const { riders, restaurants, customers, near, rider_capacity } = input;
  const nowMs = Date.now();

  const ids: string[] = [];
  const roles: UserRole[] = [];
  const names: string[] = [];
  const lats: number[] = [];
  const lngs: number[] = [];

  const riderList: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
  const restaurantList: Array<{ id: string; token: string; lat: number; lng: number }> = [];
  const customerList: Array<{ id: string; token: string; lat: number; lng: number }> = [];

  const tag = crypto.randomBytes(3).toString('hex');

  for (let i = 0; i < riders; i++) {
    const id = crypto.randomUUID();
    const name = `Eval Rider ${tag}-${i + 1}`;
    const coord = jitterCoord(near.lat, near.lng, 2.5);
    ids.push(id);
    roles.push('rider');
    names.push(name);
    lats.push(coord.lat);
    lngs.push(coord.lng);
    riderList.push({
      id,
      token: signToken({ id, role: 'rider', name }, '30d'),
      capacity: rider_capacity,
      lat: coord.lat,
      lng: coord.lng,
    });
  }

  for (let i = 0; i < restaurants; i++) {
    const id = crypto.randomUUID();
    const name = `Eval Restaurant ${tag}-${i + 1}`;
    const coord = jitterCoord(near.lat, near.lng, 1.5);
    ids.push(id);
    roles.push('restaurant');
    names.push(name);
    lats.push(coord.lat);
    lngs.push(coord.lng);
    restaurantList.push({
      id,
      token: signToken({ id, role: 'restaurant', name }, '30d'),
      lat: coord.lat,
      lng: coord.lng,
    });
  }

  for (let i = 0; i < customers; i++) {
    const id = crypto.randomUUID();
    const name = `Eval Customer ${tag}-${i + 1}`;
    const coord = jitterCoord(near.lat, near.lng, 2.0);
    ids.push(id);
    roles.push('customer');
    names.push(name);
    lats.push(coord.lat);
    lngs.push(coord.lng);
    customerList.push({
      id,
      token: signToken({ id, role: 'customer', name }, '30d'),
      lat: coord.lat,
      lng: coord.lng,
    });
  }

  if (ids.length > 0) {
    // Single Postgres round-trip (atomic CTE) minimizes round-trip latency across DB connections
    await pool.query(
      `WITH ins_users AS (
         INSERT INTO users (id, role, name, lat, lng)
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])
         RETURNING id, role
       )
       INSERT INTO riders (user_id, capacity, reserved_slots, is_online, last_seen_at)
       SELECT id, $6::int, 0, true, now()
       FROM ins_users
       WHERE role = 'rider'`,
      [ids, roles, names, lats, lngs, rider_capacity]
    );
  }

  if (riderList.length > 0) {
    // Variadic GEOADD + ZADD + pipelined HSET in a single Redis round-trip
    const pipe = redis.pipeline();
    const geoArgs: Array<string | number> = [];
    const lastSeenArgs: Array<string | number> = [];
    const nowStr = String(nowMs);
    for (const r of riderList) {
      geoArgs.push(r.lng, r.lat, r.id);
      lastSeenArgs.push(nowMs, r.id);
      pipe.hset(REDIS_KEYS.riderState(r.id), {
        lat: String(r.lat),
        lng: String(r.lng),
        ts: nowStr,
        speed: '0',
        heading: '0',
        online: '1',
        seeded: '1',
      });
      pipe.expire(REDIS_KEYS.riderState(r.id), 7200);
    }
    pipe.geoadd(REDIS_KEYS.ridersGeo, ...(geoArgs as [number, number, string, ...(number | string)[]]));
    pipe.zadd(REDIS_KEYS.ridersLastSeen, ...(lastSeenArgs as [number, string, ...(number | string)[]]));
    await pipe.exec();
  }

  return {
    riders: riderList,
    restaurants: restaurantList,
    customers: customerList,
  };
}
