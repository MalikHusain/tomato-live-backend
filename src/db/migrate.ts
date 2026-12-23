import fs from 'node:fs/promises';
import path from 'node:path';
import { connectWithRetry } from './pool';
import { logger } from '../common/logger';

const MIGRATION_LOCK_ID = 48291042;

async function resolveMigrationsDir(): Promise<string> {
  const localDir = path.resolve(__dirname, 'migrations');
  try {
    await fs.access(localDir);
    return localDir;
  } catch {
    // Fallback for non-asset-copied builds if source tree is present
    return path.resolve(process.cwd(), 'src/db/migrations');
  }
}

export async function runMigrations(): Promise<void> {
  const migrationsDir = await resolveMigrationsDir();
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = await connectWithRetry();
  try {
    // Advisory lock serializes migrations across concurrent API/worker replicas booting together
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const appliedRes = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations'
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      logger.info({ migration: file }, 'Applying database migration');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    } catch {
      // ignore unlock error if connection dropped
    }
    client.release();
  }
}
