import { haversineKm } from '../../common/geoMath';
import { logger } from '../../common/logger';
import { recordSweeperTick } from '../../common/metrics';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { OrderRow } from '../orders/stateMachine';

export const DELAY_REASONS = [
  'ON_TIME',
  'PAYMENT_DELAY',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDER_AVAILABLE',
  'SLOW_RIDER_ACCEPTANCE',
  'RIDER_OFFLINE',
  'RIDER_TRAVEL_DELAY',
  'UNKNOWN',
] as const;

export type DelayReason = (typeof DELAY_REASONS)[number];

export interface DelayThresholds {
  paymentSec: number;
  prepSec: number;
  noRiderSec: number;
  slowAcceptOffers: number;
  travelBufferSec: number;
}

export interface DelayEventInput {
  type: string;
  at: Date;
  payload?: Record<string, unknown> | null;
}

export interface DelayOfferInput {
  status: string;
  created_at: Date;
  responded_at: Date | null;
  expires_at: Date;
}

export interface DelayClassifierInput {
  order: {
    id: string;
    status: string;
    created_at: Date;
    accepted_at: Date | null;
    ready_at: Date | null;
    assigned_at: Date | null;
    picked_up_at: Date | null;
    delivered_at: Date | null;
    cancelled_at: Date | null;
    promised_eta_at: Date | null;
  };
  events: DelayEventInput[];
  offers: DelayOfferInput[];
  expectedTravelSec?: number;
  nowMs?: number;
  thresholds?: Partial<DelayThresholds>;
}

export interface DelayClassification {
  reason: DelayReason;
  late: boolean;
  minutes_late: number;
  evidence: Record<string, unknown>;
}

function getThresholds(overrides?: Partial<DelayThresholds>): DelayThresholds {
  return {
    paymentSec: overrides?.paymentSec ?? config.DELAY_PAYMENT_THRESHOLD_SEC,
    prepSec: overrides?.prepSec ?? config.DELAY_PREP_THRESHOLD_SEC,
    noRiderSec: overrides?.noRiderSec ?? config.DELAY_NO_RIDER_THRESHOLD_SEC,
    slowAcceptOffers: overrides?.slowAcceptOffers ?? config.DELAY_SLOW_ACCEPT_OFFERS,
    travelBufferSec: overrides?.travelBufferSec ?? config.DELAY_TRAVEL_BUFFER_SEC,
  };
}

/**
 * Pure deterministic delay classifier over order timestamps, order_events, and offers.
 * Picks the dominant contributor by excess time lost against configured thresholds.
 */
export function classifyOrderDelay(input: DelayClassifierInput): DelayClassification {
  const { order, events, offers } = input;
  const nowMs = input.nowMs ?? Date.now();
  const thresholds = getThresholds(input.thresholds);
  const expectedTravelSec = input.expectedTravelSec ?? 600;

  const endMs = order.delivered_at
    ? order.delivered_at.getTime()
    : order.cancelled_at
      ? order.cancelled_at.getTime()
      : nowMs;

  const promisedMs = order.promised_eta_at ? order.promised_eta_at.getTime() : null;
  const lateSec = promisedMs !== null ? Math.max(0, (endMs - promisedMs) / 1000) : 0;
  const isPastPromised = promisedMs !== null && endMs > promisedMs;

  const paymentEvt = events.find((e) => e.type === 'PAYMENT_SUCCEEDED');
  const paidAtMs = paymentEvt ? paymentEvt.at.getTime() : null;
  const createdMs = order.created_at.getTime();
  const acceptedMs = order.accepted_at ? order.accepted_at.getTime() : null;
  const readyMs = order.ready_at ? order.ready_at.getTime() : null;
  const assignedMs = order.assigned_at ? order.assigned_at.getTime() : null;
  const pickedUpMs = order.picked_up_at ? order.picked_up_at.getTime() : null;

  const paymentGapSec =
    paidAtMs !== null ? Math.max(0, (paidAtMs - createdMs) / 1000) : null;

  const prepDurationSec =
    acceptedMs !== null
      ? Math.max(0, ((readyMs ?? endMs) - acceptedMs) / 1000)
      : null;

  const dispatchWaitSec =
    readyMs !== null
      ? Math.max(0, ((assignedMs ?? endMs) - readyMs) / 1000)
      : null;

  const travelStartMs = pickedUpMs ?? assignedMs;
  const travelDurationSec =
    travelStartMs !== null && (order.status === 'PICKED_UP' || order.status === 'DELIVERED')
      ? Math.max(0, (endMs - travelStartMs) / 1000)
      : null;

  const badOffers = offers.filter((o) => o.status === 'expired' || o.status === 'rejected');
  const offlineEvents = events.filter(
    (e) =>
      e.type === 'RIDER_OFFLINE_WARNING' ||
      (e.type === 'OFFER_EXPIRED' && e.payload?.reason === 'rider_offline')
  );

  const evidence: Record<string, unknown> = {
    created_at: order.created_at.toISOString(),
    paid_at: paidAtMs ? new Date(paidAtMs).toISOString() : null,
    accepted_at: order.accepted_at ? order.accepted_at.toISOString() : null,
    ready_at: order.ready_at ? order.ready_at.toISOString() : null,
    assigned_at: order.assigned_at ? order.assigned_at.toISOString() : null,
    picked_up_at: order.picked_up_at ? order.picked_up_at.toISOString() : null,
    delivered_at: order.delivered_at ? order.delivered_at.toISOString() : null,
    promised_eta_at: order.promised_eta_at ? order.promised_eta_at.toISOString() : null,
    payment_gap_sec: paymentGapSec !== null ? Math.round(paymentGapSec) : null,
    prep_duration_sec: prepDurationSec !== null ? Math.round(prepDurationSec) : null,
    dispatch_wait_sec: dispatchWaitSec !== null ? Math.round(dispatchWaitSec) : null,
    travel_duration_sec: travelDurationSec !== null ? Math.round(travelDurationSec) : null,
    expected_travel_sec: Math.round(expectedTravelSec),
    expired_or_rejected_offers: badOffers.length,
    offline_warnings: offlineEvents.length,
  };

  if (promisedMs !== null && !isPastPromised) {
    return {
      reason: 'ON_TIME',
      late: false,
      minutes_late: 0,
      evidence,
    };
  }

  const contributors: Array<{ reason: DelayReason; excessSec: number }> = [];

  if (paymentGapSec !== null && paymentGapSec > thresholds.paymentSec) {
    contributors.push({
      reason: 'PAYMENT_DELAY',
      excessSec: paymentGapSec - thresholds.paymentSec,
    });
  } else if (paidAtMs === null && order.status === 'PLACED') {
    const unpaidWaitSec = Math.max(0, (endMs - createdMs) / 1000);
    if (unpaidWaitSec > thresholds.paymentSec) {
      contributors.push({
        reason: 'PAYMENT_DELAY',
        excessSec: unpaidWaitSec - thresholds.paymentSec,
      });
    }
  }

  if (prepDurationSec !== null && prepDurationSec > thresholds.prepSec) {
    contributors.push({
      reason: 'RESTAURANT_PREP_DELAY',
      excessSec: prepDurationSec - thresholds.prepSec,
    });
  }

  if (offlineEvents.length > 0) {
    const firstOfflineMs = offlineEvents[0].at.getTime();
    const offlineImpactSec = Math.max(
      180,
      ((order.delivered_at ? endMs : nowMs) - firstOfflineMs) / 1000
    );
    contributors.push({
      reason: 'RIDER_OFFLINE',
      excessSec: offlineImpactSec,
    });
  }

  if (badOffers.length >= thresholds.slowAcceptOffers) {
    const waitLost = dispatchWaitSec ?? badOffers.length * 30;
    contributors.push({
      reason: 'SLOW_RIDER_ACCEPTANCE',
      excessSec: Math.max(60, waitLost),
    });
  } else if (dispatchWaitSec !== null && dispatchWaitSec > thresholds.noRiderSec) {
    contributors.push({
      reason: 'NO_RIDER_AVAILABLE',
      excessSec: dispatchWaitSec - thresholds.noRiderSec,
    });
  }

  if (
    travelDurationSec !== null &&
    travelDurationSec > expectedTravelSec + thresholds.travelBufferSec
  ) {
    contributors.push({
      reason: 'RIDER_TRAVEL_DELAY',
      excessSec: travelDurationSec - expectedTravelSec,
    });
  }

  contributors.sort((a, b) => b.excessSec - a.excessSec);

  const minutesLate = Number((lateSec / 60).toFixed(1));
  const late = isPastPromised || contributors.length > 0;

  if (contributors.length > 0) {
    const dominant = contributors[0];
    evidence.dominant_excess_sec = Math.round(dominant.excessSec);
    return {
      reason: dominant.reason,
      late: true,
      minutes_late: minutesLate > 0 ? minutesLate : Number((dominant.excessSec / 60).toFixed(1)),
      evidence,
    };
  }

  if (isPastPromised) {
    return {
      reason: 'UNKNOWN',
      late: true,
      minutes_late: minutesLate,
      evidence,
    };
  }

  return {
    reason: 'ON_TIME',
    late: false,
    minutes_late: 0,
    evidence,
  };
}

export async function classifyAndPersistOrderDelay(
  orderId: string
): Promise<(DelayClassification & { order_id: string }) | null> {
  const [ordRes, evtRes, offRes] = await Promise.all([
    pool.query<OrderRow & { rest_lat: number; rest_lng: number }>(
      `SELECT o.*, u.lat AS rest_lat, u.lng AS rest_lng
       FROM orders o
       JOIN users u ON u.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId]
    ),
    pool.query<{ type: string; at: Date; payload: Record<string, unknown> | null }>(
      `SELECT type, at, payload FROM order_events WHERE order_id = $1 ORDER BY at ASC, id ASC`,
      [orderId]
    ),
    pool.query<DelayOfferInput>(
      `SELECT status, created_at, responded_at, expires_at FROM offers WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId]
    ),
  ]);

  const ord = ordRes.rows[0];
  if (!ord) return null;

  const roadKm = haversineKm(ord.rest_lat, ord.rest_lng, ord.delivery_lat, ord.delivery_lng) * 1.3;
  const expectedTravelSec = Math.max(180, (roadKm / 20) * 3600);

  const result = classifyOrderDelay({
    order: ord,
    events: evtRes.rows,
    offers: offRes.rows,
    expectedTravelSec,
  });

  const shouldLogEvent = ord.delay_reason !== result.reason;

  await pool.query(
    `UPDATE orders SET delay_reason = $2, delay_evidence = $3::jsonb WHERE id = $1`,
    [orderId, result.reason, JSON.stringify({ ...result.evidence, late: result.late, minutes_late: result.minutes_late })]
  );

  if (shouldLogEvent) {
    await pool.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
       VALUES ($1, 'DELAY_CLASSIFIED', $2, $2, 'system:delay_classifier', $3::jsonb)`,
      [
        orderId,
        ord.status,
        JSON.stringify({
          reason: result.reason,
          late: result.late,
          minutes_late: result.minutes_late,
          evidence: result.evidence,
        }),
      ]
    );
  }

  return { order_id: orderId, ...result };
}

export async function sweepLateAndDeliveredOrders(): Promise<number> {
  const t0 = performance.now();
  const res = await pool.query<{ id: string }>(
    `SELECT id
     FROM orders
     WHERE created_at >= now() - interval '24 hours'
       AND (
         (
           status NOT IN ('DELIVERED', 'CANCELLED')
           AND promised_eta_at IS NOT NULL
           AND promised_eta_at < now()
           AND delay_reason IS NULL
         ) OR (
           status = 'DELIVERED'
           AND delay_reason IS NULL
         )
       )
     ORDER BY (status NOT IN ('DELIVERED', 'CANCELLED')) DESC, created_at DESC
     LIMIT 10`
  );

  let count = 0;
  for (let i = 0; i < res.rows.length; i += 5) {
    const chunk = res.rows.slice(i, i + 5);
    const results = await Promise.all(chunk.map((row) => classifyAndPersistOrderDelay(row.id)));
    count += results.filter(Boolean).length;
  }
  recordSweeperTick('delay_classifier', performance.now() - t0, res.rows.length, count);
  return count;
}

export async function getDelayStatsAdmin(sinceIso?: string) {
  const sinceDate = sinceIso
    ? new Date(sinceIso)
    : new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [countsRes, examplesRes] = await Promise.all([
    pool.query<{ delay_reason: string; count: number }>(
      `SELECT delay_reason, count(*)::int AS count
       FROM orders
       WHERE delay_reason IS NOT NULL
         AND created_at >= $1
       GROUP BY delay_reason
       ORDER BY count DESC`,
      [sinceDate]
    ),
    pool.query<{
      id: string;
      status: string;
      delay_reason: string;
      delay_evidence: Record<string, unknown> | null;
      promised_eta_at: Date | null;
      delivered_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, status, delay_reason, delay_evidence, promised_eta_at, delivered_at, created_at
       FROM orders
       WHERE delay_reason IS NOT NULL
         AND delay_reason != 'ON_TIME'
         AND created_at >= $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [sinceDate]
    ),
  ]);

  const counts_by_reason: Record<string, number> = {};
  let total_late = 0;
  for (const row of countsRes.rows) {
    counts_by_reason[row.delay_reason] = row.count;
    if (row.delay_reason !== 'ON_TIME') {
      total_late += row.count;
    }
  }

  return {
    since: sinceDate.toISOString(),
    total_late,
    counts_by_reason,
    recent_examples: examplesRes.rows.map((r) => ({
      order_id: r.id,
      status: r.status,
      delay_reason: r.delay_reason,
      delay_evidence: r.delay_evidence,
      promised_eta_at: r.promised_eta_at ? r.promised_eta_at.toISOString() : null,
      delivered_at: r.delivered_at ? r.delivered_at.toISOString() : null,
      created_at: r.created_at.toISOString(),
    })),
  };
}

let delaySweeperTimer: NodeJS.Timeout | null = null;
let inFlightDelaySweep: Promise<number> | null = null;

export function startDelayClassifierWorker(): void {
  const intervalMs = config.LOW_RESOURCE_MODE ? 120_000 : 30_000;
  if (!delaySweeperTimer) {
    delaySweeperTimer = setInterval(() => {
      if (inFlightDelaySweep) return;
      inFlightDelaySweep = sweepLateAndDeliveredOrders()
        .catch((err) => {
          logger.error({ err }, 'Error in delay classifier sweeper');
          return 0;
        })
        .finally(() => {
          inFlightDelaySweep = null;
        });
    }, intervalMs);
    delaySweeperTimer.unref();
  }
}

export async function stopDelayClassifierWorker(): Promise<void> {
  if (delaySweeperTimer) {
    clearInterval(delaySweeperTimer);
    delaySweeperTimer = null;
  }
}
