import type { FastifyReply, FastifyRequest } from 'fastify';
import type Redis from 'ioredis';
import { AuthUser } from '../../common/auth';
import { AppError } from '../../common/errors';
import {
  appendOrderStreamEvent,
  ORDER_CHANNEL_PREFIX,
  ORDER_STREAM_PREFIX,
  RealtimeOrderEvent,
  registerOrderMutationHook,
} from '../../common/events';
import { logger } from '../../common/logger';
import { createRedisClient, redis } from '../../db/redis';
import { getOrderDetails } from '../orders/orders.service';
import { initEtaCalculator, recomputeAndStoreOrderEta } from './eta.service';

const MAX_CLIENTS_PER_ORDER = 20;
const HEARTBEAT_INTERVAL_MS = 15_000;
const LOCATION_THROTTLE_MS = 1_000;

interface SseClient {
  orderId: string;
  reply: FastifyReply;
  closed: boolean;
  heartbeat: NodeJS.Timeout;
  close: () => void;
}

const subscribersByOrder = new Map<string, Set<SseClient>>();
const lastLocationSentAt = new Map<string, number>();
let subClient: Redis | null = null;
let subInitPromise: Promise<Redis> | null = null;

async function ensureSubClient(): Promise<Redis> {
  if (subClient) return subClient;
  if (!subInitPromise) {
    subInitPromise = (async () => {
      const client = createRedisClient('sse-sub');
      client.on('message', (channel: string, message: string) => {
        void handlePubSubMessage(channel, message);
      });
      client.on('error', (err) => {
        logger.warn({ err }, 'SSE Redis subscriber error');
      });
      subClient = client;
      return client;
    })();
  }
  return subInitPromise;
}

export function getOrderSubscriberCount(orderId: string): number {
  return subscribersByOrder.get(orderId)?.size ?? 0;
}

export function getTotalSubscribedChannels(): number {
  return subscribersByOrder.size;
}

function writeSseFrame(
  reply: FastifyReply,
  eventName: string,
  data: unknown,
  id?: string | null
): void {
  const raw = reply.raw as NodeJS.WritableStream & {
    writableEnded?: boolean;
    destroyed?: boolean;
    flush?: () => void;
  };
  if (raw.writableEnded || raw.destroyed) return;

  let frame = '';
  if (id) frame += `id: ${id}\n`;
  frame += `event: ${eventName}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  raw.write(frame);
  raw.flush?.();
}

function writeSseComment(reply: FastifyReply, comment: string): void {
  const raw = reply.raw as NodeJS.WritableStream & {
    writableEnded?: boolean;
    destroyed?: boolean;
    flush?: () => void;
  };
  if (raw.writableEnded || raw.destroyed) return;
  raw.write(`: ${comment}\n\n`);
  raw.flush?.();
}

async function addSubscriber(orderId: string, client: SseClient): Promise<void> {
  let set = subscribersByOrder.get(orderId);
  const isFirst = !set || set.size === 0;
  if (!set) {
    set = new Set();
    subscribersByOrder.set(orderId, set);
  }
  set.add(client);

  if (isFirst) {
    const sub = await ensureSubClient();
    await sub.subscribe(`${ORDER_CHANNEL_PREFIX}${orderId}`);
  }
}

async function removeSubscriber(orderId: string, client: SseClient): Promise<void> {
  const set = subscribersByOrder.get(orderId);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) {
    subscribersByOrder.delete(orderId);
    lastLocationSentAt.delete(orderId);
    if (subClient) {
      await subClient.unsubscribe(`${ORDER_CHANNEL_PREFIX}${orderId}`).catch(() => {});
    }
  }
}

async function handlePubSubMessage(channel: string, rawMsg: string): Promise<void> {
  if (!channel.startsWith(ORDER_CHANNEL_PREFIX)) return;
  const orderId = channel.slice(ORDER_CHANNEL_PREFIX.length);
  const clients = subscribersByOrder.get(orderId);
  if (!clients || clients.size === 0) return;

  let evt: RealtimeOrderEvent;
  try {
    evt = JSON.parse(rawMsg) as RealtimeOrderEvent;
  } catch {
    return;
  }

  const broadcast = (eventName: string, data: unknown, id?: string | null) => {
    const active = subscribersByOrder.get(orderId);
    if (!active) return;
    for (const client of Array.from(active)) {
      if (!client.closed) {
        writeSseFrame(client.reply, eventName, data, id);
      }
    }
  };

  if (evt.type === 'location') {
    const now = Date.now();
    const prev = lastLocationSentAt.get(orderId) ?? 0;
    if (now - prev < LOCATION_THROTTLE_MS) {
      return;
    }
    lastLocationSentAt.set(orderId, now);

    const locData = {
      order_id: orderId,
      rider_id: evt.data.rider_id,
      lat: evt.data.lat,
      lng: evt.data.lng,
      speed: evt.data.speed ?? null,
      heading: evt.data.heading ?? null,
      at: evt.at,
    };
    const locId = await appendOrderStreamEvent({
      type: 'location',
      order_id: orderId,
      at: evt.at,
      data: locData,
    });
    broadcast('location', locData, locId);

    const eta = await recomputeAndStoreOrderEta(orderId, {
      lat: Number(evt.data.lat),
      lng: Number(evt.data.lng),
      speed: evt.data.speed !== undefined ? Number(evt.data.speed) : undefined,
    });
    if (eta) {
      const etaId = await appendOrderStreamEvent({
        type: 'eta',
        order_id: orderId,
        at: new Date().toISOString(),
        data: eta as unknown as Record<string, unknown>,
      });
      broadcast('eta', eta, etaId);
    }
    return;
  }

  if (evt.type === 'status' || evt.type === 'rider_assigned') {
    broadcast(evt.type, evt.data, evt.id);

    const eta = await recomputeAndStoreOrderEta(orderId);
    if (eta) {
      const etaId = await appendOrderStreamEvent({
        type: 'eta',
        order_id: orderId,
        at: new Date().toISOString(),
        data: eta as unknown as Record<string, unknown>,
      });
      broadcast('eta', eta, etaId);
    }

    if (
      evt.type === 'status' &&
      (evt.data.to_status === 'DELIVERED' || evt.data.to_status === 'CANCELLED')
    ) {
      const termName = evt.data.to_status === 'DELIVERED' ? 'delivered' : 'cancelled';
      const termData = {
        order_id: orderId,
        status: evt.data.to_status,
        at: evt.at,
      };
      const termId = await appendOrderStreamEvent({
        type: termName,
        order_id: orderId,
        at: evt.at,
        data: termData,
      });
      broadcast(termName, termData, termId);

      setTimeout(() => {
        const active = subscribersByOrder.get(orderId);
        if (!active) return;
        for (const client of Array.from(active)) {
          client.close();
        }
      }, 50).unref();
    }
  }
}

export async function openOrderSseStream(
  request: FastifyRequest,
  reply: FastifyReply,
  orderId: string,
  actor: AuthUser
): Promise<void> {
  // Authorization & capacity checks happen BEFORE hijack so 401/403/404/429 return standard JSON errors
  const detail = await getOrderDetails(orderId, actor);

  if (getOrderSubscriberCount(orderId) >= MAX_CLIENTS_PER_ORDER) {
    throw new AppError(
      429,
      'TOO_MANY_SUBSCRIBERS',
      'Maximum concurrent tracking subscribers reached for this order'
    );
  }

  const rawLastId =
    request.headers['last-event-id'] ??
    (request.query as { lastEventId?: string } | undefined)?.lastEventId;
  const lastEventId =
    typeof rawLastId === 'string' && /^\d+-\d+$/.test(rawLastId.trim())
      ? rawLastId.trim()
      : null;

  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  (reply.raw as unknown as { flushHeaders?: () => void }).flushHeaders?.();

  let client!: SseClient;
  const cleanup = () => {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    void removeSubscriber(orderId, client);
    if (!reply.raw.writableEnded && !reply.raw.destroyed) {
      reply.raw.end();
    }
  };

  const heartbeat = setInterval(() => {
    if (!client.closed) {
      writeSseComment(reply, 'ping');
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  client = {
    orderId,
    reply,
    closed: false,
    heartbeat,
    close: cleanup,
  };

  request.raw.on('close', cleanup);
  reply.raw.on('close', cleanup);
  reply.raw.on('error', cleanup);

  await addSubscriber(orderId, client);

  // Replay missed events if Last-Event-ID was supplied
  if (lastEventId) {
    try {
      const missed = await redis.xrange(`${ORDER_STREAM_PREFIX}${orderId}`, `(${lastEventId}`, '+');
      for (const [entryId, fields] of missed) {
        if (client.closed) return;
        const payloadIdx = fields.indexOf('payload');
        if (payloadIdx === -1 || payloadIdx + 1 >= fields.length) continue;
        try {
          const parsed = JSON.parse(fields[payloadIdx + 1]) as RealtimeOrderEvent;
          writeSseFrame(reply, parsed.type, parsed.data, entryId);
        } catch {
          // skip malformed entry
        }
      }
    } catch (err) {
      logger.warn({ err, orderId, lastEventId }, 'Failed Last-Event-ID replay');
    }
  }

  // Send immediate snapshot on connect
  const tailEntries = await redis
    .xrevrange(`${ORDER_STREAM_PREFIX}${orderId}`, '+', '-', 'COUNT', 1)
    .catch(() => [] as Array<[string, string[]]>);
  const latestStreamId = tailEntries[0]?.[0] ?? '0-0';

  writeSseFrame(
    reply,
    'snapshot',
    {
      id: detail.id,
      status: detail.status,
      payment_status: detail.payment_status,
      rider: detail.rider,
      eta_seconds: detail.eta_seconds,
      eta_at: detail.eta_at,
      eta_state: detail.eta_state,
      timeline_tail: detail.timeline.slice(-10),
    },
    latestStreamId
  );

  // If already terminal, emit terminal event and close shortly after
  if (detail.status === 'DELIVERED' || detail.status === 'CANCELLED') {
    const termName = detail.status === 'DELIVERED' ? 'delivered' : 'cancelled';
    writeSseFrame(
      reply,
      termName,
      { order_id: detail.id, status: detail.status, at: new Date().toISOString() },
      latestStreamId
    );
    setTimeout(cleanup, 50).unref();
  }
}

export function initTrackingHooks(): void {
  initEtaCalculator();
  registerOrderMutationHook(async (orderId) => {
    await recomputeAndStoreOrderEta(orderId);
  });
}

export async function closeTrackingSubscribers(): Promise<void> {
  for (const [, clients] of Array.from(subscribersByOrder.entries())) {
    for (const client of Array.from(clients)) {
      client.close();
    }
  }
  subscribersByOrder.clear();
  lastLocationSentAt.clear();

  if (subClient) {
    const c = subClient;
    subClient = null;
    subInitPromise = null;
    await c.quit().catch(() => c.disconnect());
  }
}
