import { Pool, PoolClient, PoolConfig } from 'pg';
import { logger } from '../common/logger';
import { config } from '../config';

const TRANSIENT_PG_CODES = new Set(['57P01', '57P02', '57P03', '08001', '08003', '08006']);
const TRANSIENT_MSG_RE =
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|Connection terminated|timeout exceeded|starting up|endpoint is disabled/i;

export function parseDatabaseSslConfig(
  databaseUrl: string
): { rejectUnauthorized: boolean } | undefined {
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslMode === 'disable') return undefined;
    if (sslMode === 'verify-ca' || sslMode === 'verify-full') {
      return { rejectUnauthorized: true };
    }
    if (
      sslMode === 'require' ||
      sslMode === 'prefer' ||
      sslMode === 'allow' ||
      sslMode === 'no-verify'
    ) {
      return { rejectUnauthorized: false };
    }
    if (parsed.hostname.endsWith('.neon.tech')) {
      return { rejectUnauthorized: false };
    }
  } catch {
    // Malformed URL falls through to standard pg connection string handling
  }
  return undefined;
}

export function buildPoolConfig(
  databaseUrl: string = config.DATABASE_URL,
  poolMax: number = config.PG_POOL_MAX
): PoolConfig {
  const ssl = parseDatabaseSslConfig(databaseUrl);
  return {
    connectionString: databaseUrl,
    max: poolMax,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 20_000,
    keepAlive: true,
    ...(ssl ? { ssl } : {}),
  };
}

export const pool = new Pool(buildPoolConfig());

// Prevent unhandled 'error' events from crashing Node when cloud DB computes (e.g. Neon) scale to zero
pool.on('error', (err) => {
  logger.warn({ err }, 'PostgreSQL pool idle client error');
});

export function isTransientPgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const pgErr = err as { code?: string; message?: string };
  if (pgErr.code && TRANSIENT_PG_CODES.has(pgErr.code)) return true;
  if (pgErr.message && TRANSIENT_MSG_RE.test(pgErr.message)) return true;
  return false;
}

export interface ConnectRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  connectFn?: () => Promise<PoolClient>;
}

/**
 * Retries pool.connect() with exponential backoff so Neon scale-to-zero cold starts
 * succeed gracefully instead of failing startup.
 */
export async function connectWithRetry(options: ConnectRetryOptions = {}): Promise<PoolClient> {
  const maxAttempts = options.maxAttempts ?? 6;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const connectFn = options.connectFn ?? (() => pool.connect());

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await connectFn();
    } catch (err) {
      lastErr = err;
      if (!isTransientPgError(err) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(8_000, baseDelayMs * Math.pow(2, attempt - 1));
      logger.warn(
        { err, attempt, maxAttempts, delayMs },
        'Transient PostgreSQL connection failure (cold start); retrying'
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

/**
 * Runs a callback inside a single PostgreSQL transaction (BEGIN ... COMMIT/ROLLBACK).
 * Ensures the client is always released back to the pool.
 */
export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already dropped
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
