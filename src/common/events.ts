import { redis } from '../db/redis';
import { logger } from './logger';

export const ORDER_CHANNEL_PREFIX = 'order:events:';

export interface RealtimeOrderEvent {
  type: 'snapshot' | 'status' | 'rider_assigned' | 'location' | 'eta' | 'offer';
  order_id: string;
  at: string;
  data: Record<string, unknown>;
}

export async function publishOrderEvent(event: RealtimeOrderEvent): Promise<void> {
  try {
    await redis.publish(`${ORDER_CHANNEL_PREFIX}${event.order_id}`, JSON.stringify(event));
  } catch (err) {
    logger.warn({ err, orderId: event.order_id, type: event.type }, 'Failed to publish realtime order event');
  }
}
