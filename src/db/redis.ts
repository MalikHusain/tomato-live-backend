import Redis, { RedisOptions } from 'ioredis';
import { logger } from '../common/logger';
import { config } from '../config';

export function buildRedisOptions(redisUrl: string = config.REDIS_URL, name = 'main'): RedisOptions {
  const isTls = redisUrl.trim().toLowerCase().startsWith('rediss://');
  return {
    connectionName: `tomato-${name}`,
    // BullMQ requires maxRetriesPerRequest: null for blocking commands
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
  };
}

export function createRedisClient(name = 'main', redisUrl: string = config.REDIS_URL): Redis {
  const client = new Redis(redisUrl, buildRedisOptions(redisUrl, name));
  client.on('error', (err) => {
    logger.warn({ err, connectionName: `tomato-${name}` }, 'Redis client error');
  });
  return client;
}

export async function checkRedisEvictionPolicy(
  client: Pick<Redis, 'config'> = redis
): Promise<string | null> {
  try {
    const res = (await client.config('GET', 'maxmemory-policy')) as unknown;
    let policy: string | null = null;
    if (Array.isArray(res) && res.length >= 2) {
      policy = String(res[1]);
    } else if (res && typeof res === 'object' && 'maxmemory-policy' in res) {
      policy = String((res as Record<string, unknown>)['maxmemory-policy']);
    }

    if (!policy) {
      logger.info('Redis maxmemory-policy could not be determined');
      return null;
    }

    if (policy !== 'noeviction') {
      logger.warn(
        { maxmemoryPolicy: policy },
        'Redis maxmemory-policy is not "noeviction"; keys may evict under 25 MB memory pressure (Postgres + sweepers will self-heal)'
      );
    } else {
      logger.info({ maxmemoryPolicy: policy }, 'Redis maxmemory-policy verified');
    }
    return policy;
  } catch (err) {
    logger.warn({ err }, 'Unable to query Redis maxmemory-policy (CONFIG may be restricted)');
    return null;
  }
}

export const redis = createRedisClient('main');
