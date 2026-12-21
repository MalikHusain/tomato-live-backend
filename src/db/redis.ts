import Redis from 'ioredis';
import { config } from '../config';

export function createRedisClient(name = 'main'): Redis {
  return new Redis(config.REDIS_URL, {
    connectionName: `tomato-${name}`,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

export const redis = createRedisClient('main');
