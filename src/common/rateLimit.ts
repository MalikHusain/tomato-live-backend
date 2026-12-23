import { FastifyReply, FastifyRequest } from 'fastify';
import { verifyToken } from './auth';
import { AppError } from './errors';
import { logger } from './logger';
import { config } from '../config';
import { redis } from '../db/redis';

export interface RateLimitPolicy {
  name: string;
  capacity: number;
  refillPerMs: number;
  ttlMs: number;
  keyScope: 'principal' | 'ip';
}

const TOKEN_BUCKET_LUA = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local last_ts = tonumber(data[2])
if tokens == nil or last_ts == nil then
  tokens = cap
  last_ts = now
else
  local elapsed = math.max(0, now - last_ts)
  tokens = math.min(cap, tokens + elapsed * rate)
  last_ts = now
end
local allowed = 0
local retry_ms = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry_ms = math.ceil((1 - tokens) / rate)
end
redis.call('HSET', KEYS[1], 'tokens', string.format('%.6f', tokens), 'ts', tostring(last_ts))
redis.call('PEXPIRE', KEYS[1], ttl)
local remaining = math.max(0, math.floor(tokens))
local full_ms = math.ceil(math.max(0, cap - tokens) / rate)
return {allowed, remaining, retry_ms, full_ms}
`;

export function resolveRateLimitPolicy(method: string, routeUrl: string): RateLimitPolicy | null {
  const path = routeUrl.split('?')[0];

  if (method === 'OPTIONS') return null;

  // Exempt infrastructure, external webhooks, eval seeding, and SSE tracking
  if (
    path === '/health' ||
    path === '/docs' ||
    path.startsWith('/docs/') ||
    path === '/api/payments/webhook' ||
    path === '/api/eval/actors' ||
    /^\/api\/orders\/[^/]+\/track$/.test(path)
  ) {
    return null;
  }

  if (method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(path)) {
    const rps = config.RATE_LIMIT_LOCATION_RPS;
    const cap = config.RATE_LIMIT_LOCATION_BURST;
    return {
      name: 'rider_location',
      capacity: cap,
      refillPerMs: rps / 1000,
      ttlMs: Math.max(5_000, Math.ceil((cap / rps) * 2000)),
      keyScope: 'principal',
    };
  }

  if (
    (method === 'GET' && /^\/api\/riders\/[^/]+\/offers$/.test(path)) ||
    (method === 'POST' && /^\/api\/riders\/[^/]+\/offers\/[^/]+\/(accept|reject)$/.test(path))
  ) {
    const rps = config.RATE_LIMIT_OFFERS_RPS;
    return {
      name: 'rider_offers',
      capacity: Math.ceil(rps),
      refillPerMs: rps / 1000,
      ttlMs: 10_000,
      keyScope: 'principal',
    };
  }

  if (method === 'POST' && path === '/api/orders') {
    const rpm = config.RATE_LIMIT_ORDERS_RPM;
    return {
      name: 'orders_create',
      capacity: Math.ceil(rpm),
      refillPerMs: rpm / 60_000,
      ttlMs: 120_000,
      keyScope: 'principal',
    };
  }

  if (method === 'POST' && /^\/api\/orders\/[^/]+\/(status|cancel)$/.test(path)) {
    const rpm = config.RATE_LIMIT_STATUS_RPM;
    return {
      name: 'orders_transition',
      capacity: Math.ceil(rpm),
      refillPerMs: rpm / 60_000,
      ttlMs: 120_000,
      keyScope: 'principal',
    };
  }

  if (method === 'POST' && path === '/api/support/ask') {
    const rpm = config.RATE_LIMIT_SUPPORT_RPM;
    return {
      name: 'support_ask',
      capacity: Math.ceil(rpm),
      refillPerMs: rpm / 60_000,
      ttlMs: 120_000,
      keyScope: 'principal',
    };
  }

  if (method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/register')) {
    const rpm = config.RATE_LIMIT_AUTH_RPM;
    return {
      name: 'auth',
      capacity: Math.ceil(rpm),
      refillPerMs: rpm / 60_000,
      ttlMs: 120_000,
      keyScope: 'ip',
    };
  }

  const rpm = config.RATE_LIMIT_DEFAULT_RPM;
  return {
    name: 'default',
    capacity: Math.ceil(rpm),
    refillPerMs: rpm / 60_000,
    ttlMs: 120_000,
    keyScope: 'principal',
  };
}

function extractPrincipalKey(request: FastifyRequest, scope: 'principal' | 'ip'): string {
  if (scope === 'ip') {
    return `ip:${request.ip || 'unknown'}`;
  }

  if (request.user?.id) {
    return `u:${request.user.id}`;
  }

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const user = verifyToken(token);
        // Share verified identity with downstream `authenticate` preHandler to avoid double verify
        request.user = user;
        return `u:${user.id}`;
      } catch {
        // Invalid tokens still fall back to IP bucket and will be rejected 401 in preHandler
      }
    }
  }

  return `ip:${request.ip || 'unknown'}`;
}

// Single-process token bucket used in LOW_RESOURCE_MODE to eliminate per-request Redis EVAL RTT/CPU
const LOCAL_BUCKET_MAX_ENTRIES = 4096;
const localBuckets = new Map<string, { tokens: number; lastTs: number; expiresAt: number }>();

function consumeLocalTokenBucket(
  key: string,
  policy: RateLimitPolicy,
  nowMs: number
): [number, number, number, number] {
  let b = localBuckets.get(key);
  if (!b || b.expiresAt <= nowMs) {
    if (!b && localBuckets.size >= LOCAL_BUCKET_MAX_ENTRIES) {
      const oldestKey = localBuckets.keys().next().value;
      if (oldestKey !== undefined) localBuckets.delete(oldestKey);
    }
    b = { tokens: policy.capacity, lastTs: nowMs, expiresAt: nowMs + policy.ttlMs };
    localBuckets.set(key, b);
  } else {
    const elapsed = Math.max(0, nowMs - b.lastTs);
    b.tokens = Math.min(policy.capacity, b.tokens + elapsed * policy.refillPerMs);
    b.lastTs = nowMs;
    b.expiresAt = nowMs + policy.ttlMs;
  }

  let allowed = 0;
  let retryMs = 0;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    allowed = 1;
  } else {
    retryMs = Math.ceil((1 - b.tokens) / policy.refillPerMs);
  }
  const remaining = Math.max(0, Math.floor(b.tokens));
  const fullMs = Math.ceil(Math.max(0, policy.capacity - b.tokens) / policy.refillPerMs);
  return [allowed, remaining, retryMs, fullMs];
}

export async function applyRateLimit(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  if (!config.RATE_LIMIT_ENABLED) return;

  const routeUrl = request.routeOptions?.url ?? request.url;
  const policy = resolveRateLimitPolicy(request.method, routeUrl);
  if (!policy) return;

  const principal = extractPrincipalKey(request, policy.keyScope);
  const redisKey = `rl:${policy.name}:${principal}`;
  const nowMs = Date.now();

  let tuple: [number, number, number, number];
  if (config.LOW_RESOURCE_MODE) {
    tuple = consumeLocalTokenBucket(redisKey, policy, nowMs);
  } else {
    let result: unknown;
    try {
      // Atomic single-round-trip Lua token bucket; fail-open if Redis is unavailable
      result = await redis.eval(
        TOKEN_BUCKET_LUA,
        1,
        redisKey,
        String(policy.capacity),
        String(policy.refillPerMs),
        String(nowMs),
        String(policy.ttlMs)
      );
    } catch (err) {
      logger.warn({ err, bucket: policy.name }, 'Rate limiter Redis unavailable; failing open');
      return;
    }

    const raw = Array.isArray(result) ? result : [1, policy.capacity - 1, 0, 0];
    tuple = [
      Number(raw[0]),
      Number(raw[1]) || 0,
      Number(raw[2]) || 0,
      Number(raw[3]) || 0,
    ];
  }

  const allowed = tuple[0] === 1;
  const remaining = Math.max(0, tuple[1]);
  const retryMs = Math.max(0, tuple[2]);
  const fullMs = Math.max(0, tuple[3]);
  const resetEpochSec = Math.ceil((nowMs + (allowed ? fullMs : retryMs)) / 1000);

  reply.header('X-RateLimit-Limit', String(policy.capacity));
  reply.header('X-RateLimit-Remaining', String(remaining));
  reply.header('X-RateLimit-Reset', String(resetEpochSec));

  if (!allowed) {
    const retryAfterSec = Math.max(1, Math.ceil(retryMs / 1000));
    reply.header('Retry-After', String(retryAfterSec));
    throw new AppError(429, 'RATE_LIMITED', 'Rate limit exceeded. Please retry later.', {
      retry_after_seconds: retryAfterSec,
      limit: policy.capacity,
      bucket: policy.name,
    });
  }
}
