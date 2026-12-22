export type SweeperName =
  | 'unassigned_ready'
  | 'expired_offers'
  | 'offline_riders'
  | 'delay_classifier'
  | 'stale_cleanup';

interface SweeperBucket {
  ticks: number;
  last_ms: number;
  max_ms: number;
  last_examined: number;
  last_acted: number;
  total_examined: number;
  total_acted: number;
  recentDurationsMs: number[];
}

const MAX_DURATION_SAMPLES = 500;
const startedAtMs = Date.now();
const dispatchAttemptTimestampsMs: number[] = [];
let totalDispatchAttempts = 0;

const sweeperBuckets: Record<SweeperName, SweeperBucket> = {
  unassigned_ready: createEmptyBucket(),
  expired_offers: createEmptyBucket(),
  offline_riders: createEmptyBucket(),
  delay_classifier: createEmptyBucket(),
  stale_cleanup: createEmptyBucket(),
};

function createEmptyBucket(): SweeperBucket {
  return {
    ticks: 0,
    last_ms: 0,
    max_ms: 0,
    last_examined: 0,
    last_acted: 0,
    total_examined: 0,
    total_acted: 0,
    recentDurationsMs: [],
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function recordSweeperTick(
  name: SweeperName,
  durationMs: number,
  examined: number,
  acted: number
): void {
  const b = sweeperBuckets[name];
  const rounded = Number(durationMs.toFixed(2));
  b.ticks += 1;
  b.last_ms = rounded;
  b.max_ms = Math.max(b.max_ms, rounded);
  b.last_examined = examined;
  b.last_acted = acted;
  b.total_examined += examined;
  b.total_acted += acted;
  b.recentDurationsMs.push(rounded);
  if (b.recentDurationsMs.length > MAX_DURATION_SAMPLES) {
    b.recentDurationsMs.shift();
  }
}

export function recordDispatchAttempt(nowMs: number = Date.now()): void {
  totalDispatchAttempts += 1;
  dispatchAttemptTimestampsMs.push(nowMs);
  const cutoff = nowMs - 60_000;
  while (dispatchAttemptTimestampsMs.length > 0 && dispatchAttemptTimestampsMs[0] < cutoff) {
    dispatchAttemptTimestampsMs.shift();
  }
}

export function getSweeperMetricsSnapshot() {
  const nowMs = Date.now();
  const cutoff = nowMs - 60_000;
  while (dispatchAttemptTimestampsMs.length > 0 && dispatchAttemptTimestampsMs[0] < cutoff) {
    dispatchAttemptTimestampsMs.shift();
  }

  const sweepers = {} as Record<
    SweeperName,
    {
      ticks: number;
      p50_ms: number;
      p95_ms: number;
      max_ms: number;
      last_ms: number;
      last_examined: number;
      last_acted: number;
      total_examined: number;
      total_acted: number;
    }
  >;

  for (const name of Object.keys(sweeperBuckets) as SweeperName[]) {
    const b = sweeperBuckets[name];
    const sorted = [...b.recentDurationsMs].sort((a, c) => a - c);
    sweepers[name] = {
      ticks: b.ticks,
      p50_ms: percentile(sorted, 50),
      p95_ms: percentile(sorted, 95),
      max_ms: b.max_ms,
      last_ms: b.last_ms,
      last_examined: b.last_examined,
      last_acted: b.last_acted,
      total_examined: b.total_examined,
      total_acted: b.total_acted,
    };
  }

  return {
    uptime_seconds: Number(((nowMs - startedAtMs) / 1000).toFixed(1)),
    dispatch_attempts_total: totalDispatchAttempts,
    dispatch_attempts_per_min: dispatchAttemptTimestampsMs.length,
    sweepers,
  };
}
