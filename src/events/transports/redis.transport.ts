import type { EventEnvelope, EventTransport } from "../types.ts";

/**
 * Duck-typed Redis Pub/Sub client contract compatible with `ioredis`,
 * `node-redis` v4+, and `Bun.RedisClient`.
 */
export interface RedisPubSubClientLike {
  publish?(channel: string, message: string): Promise<unknown> | unknown;
  // ioredis: psubscribe(pattern), on("pmessage", (pattern, channel, message) => ...)
  // node-redis v4: pSubscribe(pattern, (message, channel) => ...)
  psubscribe?(pattern: string): Promise<unknown> | unknown;
  pSubscribe?(
    pattern: string,
    listener: (message: string, channel: string) => void,
  ): Promise<unknown> | unknown;
  punsubscribe?(pattern?: string): Promise<unknown> | unknown;
  pUnsubscribe?(pattern?: string): Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on?(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off?(event: string, listener: (...args: any[]) => void): unknown;
  send?(command: string, args: readonly string[]): Promise<unknown> | unknown;
  ping?(): Promise<unknown> | unknown;
  connect?(): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  close?(): Promise<unknown> | unknown;
  disconnect?(): Promise<unknown> | unknown;
  readonly isOpen?: boolean;
  readonly status?: string;
}

export interface RedisEventTransportOptions {
  /** Dedicated Redis client used for `PUBLISH`. */
  readonly publisher: RedisPubSubClientLike;
  /** Dedicated Redis client used for `PSUBSCRIBE` (Redis requires separate pub/sub connections). */
  readonly subscriber: RedisPubSubClientLike;
  /** Channel prefix prepended to event names (default: `"modwire:events:"`). */
  readonly channelPrefix?: string;
  /**
   * When `true`, also delivers remote messages originating from this same process
   * (default: `false` so local `EventBus.emit()` never double-fires listeners).
   */
  readonly receiveOwnEvents?: boolean;
  /** Optional custom node/origin ID for loop avoidance (auto-generated if omitted). */
  readonly originId?: string;
}

const DEFAULT_CHANNEL_PREFIX = "modwire:events:";

function generateOriginId(): string {
  return `node_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function connectClient(client: RedisPubSubClientLike): Promise<void> {
  if (typeof client.connect !== "function") return;
  if (client.isOpen === true) return;
  if (
    client.status === "ready" ||
    client.status === "connecting" ||
    client.status === "connect"
  ) {
    return;
  }
  await client.connect();
}

async function closeClient(client: RedisPubSubClientLike): Promise<void> {
  if (typeof client.quit === "function") {
    await client.quit();
  } else if (typeof client.close === "function") {
    await client.close();
  } else if (typeof client.disconnect === "function") {
    await client.disconnect();
  }
}

/**
 * Zero-dependency distributed Redis Pub/Sub `EventTransport` compatible with
 * `ioredis`, `node-redis` v4+, and `Bun.RedisClient`.
 */
export class RedisEventTransport implements EventTransport {
  readonly publisher: RedisPubSubClientLike;
  readonly subscriber: RedisPubSubClientLike;
  readonly originId: string;
  private readonly channelPrefix: string;
  private readonly receiveOwnEvents: boolean;
  private ioMessageListener:
    | ((pattern: string, channel: string, message: string) => void)
    | undefined;

  constructor(options: RedisEventTransportOptions) {
    this.publisher = options.publisher;
    this.subscriber = options.subscriber;
    this.channelPrefix = options.channelPrefix ?? DEFAULT_CHANNEL_PREFIX;
    this.receiveOwnEvents = options.receiveOwnEvents ?? false;
    this.originId = options.originId ?? generateOriginId();
  }

  async connect(): Promise<void> {
    await Promise.all([
      connectClient(this.publisher),
      connectClient(this.subscriber),
    ]);
  }

  async publish(envelope: EventEnvelope): Promise<void> {
    const channel = `${this.channelPrefix}${envelope.event}`;
    const stamped: EventEnvelope = {
      ...envelope,
      originId: this.originId,
    };
    const raw = JSON.stringify(stamped);

    if (typeof this.publisher.publish === "function") {
      await this.publisher.publish(channel, raw);
    } else if (typeof this.publisher.send === "function") {
      await this.publisher.send("PUBLISH", [channel, raw]);
    }
  }

  async subscribe(
    onMessage: (envelope: EventEnvelope) => void | Promise<void>,
  ): Promise<void> {
    const pattern = `${this.channelPrefix}*`;

    const handleRaw = (raw: string) => {
      let parsed: EventEnvelope;
      try {
        parsed = JSON.parse(raw) as EventEnvelope;
      } catch {
        return;
      }
      if (!parsed || typeof parsed.event !== "string") return;
      if (!this.receiveOwnEvents && parsed.originId === this.originId) {
        return;
      }
      void onMessage(parsed);
    };

    // node-redis v4 style: pSubscribe(pattern, (message, channel) => ...)
    if (typeof this.subscriber.pSubscribe === "function") {
      await this.subscriber.pSubscribe(pattern, (message) => {
        handleRaw(message);
      });
      return;
    }

    // ioredis style: on("pmessage", ...) + psubscribe(pattern)
    if (
      typeof this.subscriber.psubscribe === "function" &&
      typeof this.subscriber.on === "function"
    ) {
      this.ioMessageListener = (_pattern, _channel, message) => {
        handleRaw(message);
      };
      this.subscriber.on("pmessage", this.ioMessageListener);
      await this.subscriber.psubscribe(pattern);
    }
  }

  async close(): Promise<void> {
    const pattern = `${this.channelPrefix}*`;
    try {
      if (typeof this.subscriber.pUnsubscribe === "function") {
        await this.subscriber.pUnsubscribe(pattern);
      } else if (typeof this.subscriber.punsubscribe === "function") {
        await this.subscriber.punsubscribe(pattern);
      }
      if (this.ioMessageListener && typeof this.subscriber.off === "function") {
        this.subscriber.off("pmessage", this.ioMessageListener);
        this.ioMessageListener = undefined;
      }
    } finally {
      await Promise.all([
        closeClient(this.subscriber),
        closeClient(this.publisher),
      ]);
    }
  }

  async ping(): Promise<boolean> {
    if (typeof this.publisher.ping === "function") {
      const res = await this.publisher.ping();
      return res === "PONG" || res === true || res === "OK";
    }
    if (typeof this.publisher.send === "function") {
      const res = await this.publisher.send("PING", []);
      return res === "PONG" || res === true;
    }
    return true;
  }
}
