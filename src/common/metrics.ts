import { monitorEventLoopDelay } from 'node:perf_hooks';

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

// LLM diagnostics state
let llmCalls = 0;
let llmFailures = 0;
let llmLastOkAt: string | null = null;
let llmLastErrorKind: string | null = null;
let llmLastErrorDetail: string | null = null;

// Event-loop lag monitoring (resolution 20ms + 250ms ticker for instant current lag)
const elMonitor = monitorEventLoopDelay({ resolution: 20 });
let elStarted = false;
let elTicker: NodeJS.Timeout | null = null;
let lastTickExpectedAt = 0;
let currentLagMs = 0;
let smoothedLagMs = 0;

export function startEventLoopMonitor(): void {
  if (!elStarted) {
    elMonitor.enable();
    elStarted = true;
  }
  if (!elTicker) {
    lastTickExpectedAt = performance.now() + 250;
    elTicker = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTickExpectedAt);
      currentLagMs = Number(lag.toFixed(2));
      smoothedLagMs = Number((0.4 * currentLagMs + 0.6 * smoothedLagMs).toFixed(2));
      lastTickExpectedAt = now + 250;
    }, 250);
    elTicker.unref();
  }
}

export function stopEventLoopMonitor(): void {
  if (elTicker) {
    clearInterval(elTicker);
    elTicker = null;
  }
  if (elStarted) {
    elMonitor.disable();
    elStarted = false;
  }
  currentLagMs = 0;
  smoothedLagMs = 0;
}

let lagOverrideForTestMs: number | null = null;

export function setEventLoopLagOverrideForTest(lagMs: number | null): void {
  lagOverrideForTestMs = lagMs;
}

export function getCurrentEventLoopLagMs(): number {
  if (lagOverrideForTestMs !== null) {
    return lagOverrideForTestMs;
  }
  return Math.max(currentLagMs, smoothedLagMs);
}

export function getEventLoopLagSnapshot() {
  const nsToMs = (ns: number) => Number((Math.max(0, ns) / 1e6).toFixed(2));
  return {
    current_ms: currentLagMs,
    smoothed_ms: smoothedLagMs,
    p50_ms: elStarted ? nsToMs(elMonitor.percentile(50)) : 0,
    p95_ms: elStarted ? nsToMs(elMonitor.percentile(95)) : 0,
    max_ms: elStarted ? nsToMs(elMonitor.max) : 0,
  };
}

export function recordLlmOutcome(
  outcome: 'ok' | 'skipped_no_key' | { kind: string; detail?: string }
): void {
  if (outcome === 'skipped_no_key') {
    llmLastErrorKind = 'no_api_key';
    llmLastErrorDetail = null;
    return;
  }
  llmCalls += 1;
  if (outcome === 'ok') {
    llmLastOkAt = new Date().toISOString();
    llmLastErrorKind = null;
    llmLastErrorDetail = null;
    return;
  }
  llmFailures += 1;
  llmLastErrorKind = outcome.kind;
  llmLastErrorDetail = outcome.detail ? outcome.detail.slice(0, 200) : null;
}

export function getLlmStatusSnapshot(configured: boolean, model: string) {
  return {
    configured,
    model,
    calls: llmCalls,
    failures: llmFailures,
    last_ok_at: llmLastOkAt,
    last_error_kind: llmLastErrorKind,
    last_error_detail: llmLastErrorDetail,
  };
}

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
