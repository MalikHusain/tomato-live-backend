import { config } from '../config';
import { redis } from '../db/redis';
import { logger } from './logger';

export const ORDER_CHANNEL_PREFIX = 'order:events:';
export const ORDER_STREAM_PREFIX = 'order:stream:';

export interface RealtimeOrderEvent {
  id?: string;
  type: 'snapshot' | 'status' | 'rider_assigned' | 'location' | 'eta' | 'offer' | 'delivered' | 'cancelled';
  order_id: string;
  at: string;
  data: Record<string, unknown>;
}

let onOrderMutationHook: ((orderId: string) => Promise<void>) | null = null;

export function registerOrderMutationHook(fn: (orderId: string) => Promise<void>): void {
  onOrderMutationHook = fn;
}

export async function appendOrderStreamEvent(
  event: Omit<RealtimeOrderEvent, 'id'>
): Promise<string | null> {
  try {
    const streamKey = `${ORDER_STREAM_PREFIX}${event.order_id}`;
    const serialized = JSON.stringify(event);
    const id = await redis.xadd(
      streamKey,
      'MAXLEN',
      '~',
      String(config.REDIS_STREAM_MAXLEN),
      '*',
      'payload',
      serialized
    );
    await redis.expire(streamKey, config.REDIS_STREAM_TTL_SECONDS);
    return id;
  } catch (err) {
    logger.warn({ err, orderId: event.order_id, type: event.type }, 'Failed to append order stream event');
    return null;
  }
}

export async function publishOrderEvent(event: RealtimeOrderEvent): Promise<void> {
  try {
    if (
      onOrderMutationHook &&
      (event.type === 'status' || event.type === 'rider_assigned')
    ) {
      // Non-blocking so READY -> enqueueDispatch is never delayed by ETA recompute
      void onOrderMutationHook(event.order_id).catch(() => {});
    }
    const streamId = await appendOrderStreamEvent(event);
    const envelope: RealtimeOrderEvent = {
      ...event,
      ...(streamId ? { id: streamId } : {}),
    };
    await redis.publish(`${ORDER_CHANNEL_PREFIX}${event.order_id}`, JSON.stringify(envelope));
  } catch (err) {
    logger.warn({ err, orderId: event.order_id, type: event.type }, 'Failed to publish realtime order event');
  }
}
