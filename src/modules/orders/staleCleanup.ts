import { AuthUser } from '../../common/auth';
import { logger } from '../../common/logger';
import { recordSweeperTick } from '../../common/metrics';
import { config } from '../../config';
import { withTx } from '../../db/pool';
import { transitionOrderWithClient } from './stateMachine';

export type StaleReason = 'STALE_UNASSIGNED' | 'PAYMENT_TIMEOUT' | 'RESTAURANT_TIMEOUT';

export interface StaleCleanupThresholds {
  readyMinutes?: number;
  unpaidMinutes?: number;
  acceptedMinutes?: number;
  batchLimit?: number;
}

const SYSTEM_ADMIN_ACTOR: AuthUser = {
  id: 'stale-cleanup',
  role: 'admin',
  name: 'system',
};

let staleCleanupTimer: NodeJS.Timeout | null = null;
let inFlightSweep: Promise<number> | null = null;

/**
 * Cancels up to `batchLimit` (default 100) stale orders across:
 *   - READY unassigned older than STALE_READY_MINUTES -> STALE_UNASSIGNED
 *   - PLACED unpaid older than STALE_UNPAID_MINUTES -> PAYMENT_TIMEOUT
 *   - ACCEPTED without READY older than STALE_ACCEPTED_MINUTES -> RESTAURANT_TIMEOUT
 *
 * Uses FOR UPDATE SKIP LOCKED inside one transaction and runs each order through
 * `transitionOrderWithClient` so offers, rider slots, refunds, and order_events
 * match the regular cancellation path cleanly across multiple instances.
 */
export async function runStaleOrderCleanupOnce(
  thresholds: StaleCleanupThresholds = {}
): Promise<number> {
  const t0 = performance.now();
  const readySec = (thresholds.readyMinutes ?? config.STALE_READY_MINUTES) * 60;
  const unpaidSec = (thresholds.unpaidMinutes ?? config.STALE_UNPAID_MINUTES) * 60;
  const acceptedSec = (thresholds.acceptedMinutes ?? config.STALE_ACCEPTED_MINUTES) * 60;
  const batchLimit = Math.min(100, Math.max(1, thresholds.batchLimit ?? 100));

  const postCommits: Array<() => Promise<void>> = [];
  let examined = 0;

  const cancelledCount = await withTx(async (client) => {
    const candidates = await client.query<{ id: string; stale_reason: StaleReason }>(
      `SELECT id,
              CASE
                WHEN status = 'READY' AND rider_id IS NULL AND ready_at IS NOT NULL
                     AND ready_at <= now() - make_interval(secs => $1)
                  THEN 'STALE_UNASSIGNED'
                WHEN status = 'PLACED' AND payment_status = 'unpaid'
                     AND created_at <= now() - make_interval(secs => $2)
                  THEN 'PAYMENT_TIMEOUT'
                WHEN status = 'ACCEPTED' AND ready_at IS NULL AND accepted_at IS NOT NULL
                     AND accepted_at <= now() - make_interval(secs => $3)
                  THEN 'RESTAURANT_TIMEOUT'
              END AS stale_reason
       FROM orders
       WHERE (status = 'READY' AND rider_id IS NULL AND ready_at IS NOT NULL
              AND ready_at <= now() - make_interval(secs => $1))
          OR (status = 'PLACED' AND payment_status = 'unpaid'
              AND created_at <= now() - make_interval(secs => $2))
          OR (status = 'ACCEPTED' AND ready_at IS NULL AND accepted_at IS NOT NULL
              AND accepted_at <= now() - make_interval(secs => $3))
       ORDER BY created_at ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $4`,
      [readySec, unpaidSec, acceptedSec, batchLimit]
    );
    examined = candidates.rows.length;

    for (const row of candidates.rows) {
      if (!row.stale_reason) continue;
      const { afterCommit } = await transitionOrderWithClient(
        client,
        row.id,
        'CANCELLED',
        SYSTEM_ADMIN_ACTOR,
        {
          reason: row.stale_reason,
          actorLabel: 'system',
          requireUnassigned: true,
        }
      );
      postCommits.push(afterCommit);
    }

    return postCommits.length;
  });

  for (const fn of postCommits) {
    await fn().catch((err) => {
      logger.warn({ err }, 'Post-commit hook error after stale order cleanup');
    });
  }

  recordSweeperTick('stale_cleanup', performance.now() - t0, examined, cancelledCount);

  if (cancelledCount > 0) {
    logger.info({ cancelledCount }, 'Stale order cleanup cancelled expired orders');
  }

  return cancelledCount;
}

export function startStaleOrderCleanupWorker(): void {
  if (staleCleanupTimer) return;
  const intervalMs = config.LOW_RESOURCE_MODE
    ? Math.max(config.STALE_CLEANUP_INTERVAL_MS, 120_000)
    : config.STALE_CLEANUP_INTERVAL_MS;
  staleCleanupTimer = setInterval(() => {
    if (inFlightSweep) return;
    inFlightSweep = runStaleOrderCleanupOnce()
      .catch((err) => {
        logger.error({ err }, 'Error in stale order cleanup sweeper');
        return 0;
      })
      .finally(() => {
        inFlightSweep = null;
      });
  }, intervalMs);
  staleCleanupTimer.unref();
}

export async function stopStaleOrderCleanupWorker(): Promise<void> {
  if (staleCleanupTimer) {
    clearInterval(staleCleanupTimer);
    staleCleanupTimer = null;
  }
  if (inFlightSweep) {
    await inFlightSweep;
  }
}
