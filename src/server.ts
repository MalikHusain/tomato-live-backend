import { buildApp } from './app';
import { logger } from './common/logger';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { closePool } from './db/pool';
import { checkRedisEvictionPolicy, redis } from './db/redis';
import {
  registerAllDispatchHooks,
  startDispatchWorkers,
  stopDispatchWorkers,
} from './modules/dispatch/dispatch.service';
import {
  startRiderPresenceWorkers,
  stopRiderPresenceWorkers,
} from './modules/riders/riders.service';
import {
  startDelayClassifierWorker,
  stopDelayClassifierWorker,
} from './modules/support/delay';
import {
  startStaleOrderCleanupWorker,
  stopStaleOrderCleanupWorker,
} from './modules/orders/staleCleanup';
import { initTrackingHooks } from './modules/tracking/tracking.service';

async function main(): Promise<void> {
  await runMigrations();
  logger.info('Database migrations up to date');
  await checkRedisEvictionPolicy();

  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  const startedComponents: string[] = [];

  if (config.ROLE === 'all' || config.ROLE === 'api') {
    app = await buildApp();
    await app.listen({ port: config.PORT, host: config.HOST });
    startedComponents.push('http-api', 'sse-gateway');
    logger.info({ port: config.PORT, host: config.HOST }, 'HTTP API server listening');
  }

  if (config.ROLE === 'api') {
    registerAllDispatchHooks();
    initTrackingHooks();
  }

  if (config.ROLE === 'all' || config.ROLE === 'worker') {
    initTrackingHooks();
    startRiderPresenceWorkers();
    startDispatchWorkers();
    startDelayClassifierWorker();
    startStaleOrderCleanupWorker();
    startedComponents.push(
      'dispatch-worker',
      'expiry-worker',
      'ready-sweeper',
      'expiry-sweeper',
      'surge-worker',
      'offline-sweeper',
      'location-history-batcher',
      'delay-classifier',
      'stale-order-cleanup'
    );
  }

  logger.info(
    {
      nodeEnv: config.NODE_ENV,
      role: config.ROLE,
      evalEnabled: config.EVAL_ENABLED,
      rateLimitEnabled: config.RATE_LIMIT_ENABLED,
      surgeEnabled: config.SURGE_ENABLED,
      batchingEnabled: config.BATCHING_ENABLED,
      llmConfigured: config.LLM_API_KEY.trim().length > 0,
      bullmqPrefix: config.BULLMQ_PREFIX,
      components: startedComponents,
    },
    'Boot self-check complete'
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down gracefully');
    try {
      // 1. Stop accepting new HTTP traffic and close live SSE streams (via Fastify preClose)
      if (app) await app.close();
      // 2. Drain BullMQ dispatch/expiry workers and stop background sweepers
      await stopStaleOrderCleanupWorker();
      await stopDelayClassifierWorker();
      await stopDispatchWorkers();
      // 3. Flush remaining buffered rider location history to PostgreSQL
      await stopRiderPresenceWorkers();
      // 4. Close infrastructure pools last
      await redis.quit();
      await closePool();
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err }, 'Fatal startup error');
  process.exit(1);
});
