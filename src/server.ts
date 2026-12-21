import { buildApp } from './app';
import { logger } from './common/logger';
import { config } from './config';
import { runMigrations } from './db/migrate';
import { closePool } from './db/pool';
import { redis } from './db/redis';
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
import { initTrackingHooks } from './modules/tracking/tracking.service';

async function main(): Promise<void> {
  await runMigrations();
  logger.info('Database migrations up to date');

  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  if (config.ROLE === 'all' || config.ROLE === 'api') {
    app = await buildApp();
    await app.listen({ port: config.PORT, host: config.HOST });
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
    logger.info({ role: config.ROLE }, 'Worker runtime initialized');
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down gracefully');
    try {
      await stopDelayClassifierWorker();
      await stopDispatchWorkers();
      await stopRiderPresenceWorkers();
      if (app) await app.close();
      await redis.quit();
      await closePool();
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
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
