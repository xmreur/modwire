// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventMap = Record<string, any>;

export interface EventMeta {
  readonly id: string;
  readonly event: string;
  readonly timestamp: number;
  readonly source: "local" | "remote";
  readonly originId?: string;
}

export interface EventEnvelope<TPayload = unknown> {
  readonly id: string;
  readonly event: string;
  readonly payload: TPayload;
  readonly timestamp: number;
  readonly originId: string;
}

export type EventHandler<TPayload = unknown> = (
  payload: TPayload,
  meta: EventMeta,
) => void | Promise<void>;

export type EventErrorStrategy = "throw" | "ignore";

export interface EventHealthStatus {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface EventRetryOptions {
  /** Total transport connection attempts before failing startup (default: `1`). */
  readonly attempts?: number;
  /** Initial delay between retry attempts in milliseconds (default: `500`). */
  readonly delayMs?: number;
  /** Exponential backoff multiplier (default: `2`). */
  readonly backoffMultiplier?: number;
}

export interface EventWaitForOptions<TPayload = unknown> {
  /** Reject after `timeoutMs` if no matching event arrives. */
  readonly timeoutMs?: number;
  /** Optional predicate to filter incoming payloads. */
  readonly filter?: (payload: TPayload, meta: EventMeta) => boolean;
}

export interface EventListenerMetadata {
  readonly methodName: string | symbol;
  readonly pattern: string;
  readonly once: boolean;
}

/**
 * Pluggable event transport contract implemented by `MemoryEventTransport`,
 * `RedisEventTransport`, or any custom distributed broker.
 */
export interface EventTransport {
  publish(envelope: EventEnvelope): Promise<void> | void;
  subscribe(
    onMessage: (envelope: EventEnvelope) => void | Promise<void>,
  ): Promise<void> | void;
  connect?(): Promise<void> | void;
  close?(): Promise<void> | void;
  ping?(): Promise<boolean> | boolean;
}
