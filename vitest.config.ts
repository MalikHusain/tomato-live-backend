import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      OVERLOAD_LAG_THRESHOLD_MS: '0',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5433/tomato_live',
      REDIS_URL: 'redis://localhost:6380',
    },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
