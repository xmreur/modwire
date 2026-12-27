import { Injectable } from "../container/provider.ts";
import type { OnModuleDestroy, OnModuleInit } from "../core/types.ts";
import { MemoryEventTransport } from "./transports/memory.transport.ts";
import type {
  EventEnvelope,
  EventErrorStrategy,
  EventHandler,
  EventHealthStatus,
  EventMap,
  EventMeta,
  EventRetryOptions,
  EventTransport,
  EventWaitForOptions,
} from "./types.ts";

export interface EventBusOptions {
  /** Custom `EventTransport` (defaults to in-process `MemoryEventTransport`). */
  readonly transport?: EventTransport;
  /** Enable dot-separated wildcard matching like `"user.*"` and `"*"` (default: `true`). */
  readonly wildcard?: boolean;
  /**
   * Controls error behavior during `await emit()`:
   * - `"throw"` (default): rethrows single error or `AggregateError` when multiple listeners fail.
   * - `"ignore"`: isolates listener errors (still calls `onError` if provided).
   */
  readonly errorStrategy?: EventErrorStrategy;
  /** Optional error hook invoked whenever a listener throws (used by both `emit()` and `emitSync()`). */
  readonly onError?: (error: Error, meta: EventMeta) => void;
  /** Connect transport on `app.init()` (default: `true`). */
  readonly connectOnInit?: boolean;
  /** Close transport on `app.close()` (default: `true`). */
  readonly closeOnDestroy?: boolean;
  /** Startup transport connection retry policy. */
  readonly retry?: EventRetryOptions;
}

interface RegisteredSubscription {
  readonly pattern: string;
  readonly handler: EventHandler<unknown>;
  readonly once: boolean;
}

const DEFAULT_PING_TIMEOUT_MS = 5000;

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Event transport health check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Matches dot-separated event names against wildcard patterns:
 * - `"*"` or `"**"` matches any event
 * - `"user.*"` matches `"user.created"` and `"user.deleted"` (single segment)
 * - `"order.**"` matches `"order.item.added"` (multi-segment)
 */
export function matchEventPattern(
  pattern: string,
  event: string,
  wildcardEnabled: boolean,
): boolean {
  if (pattern === event) return true;
  if (!wildcardEnabled) return false;
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*")) return false;

  const pSegs = pattern.split(".");
  const eSegs = event.split(".");

  let pi = 0;
  let ei = 0;
  while (pi < pSegs.length && ei < eSegs.length) {
    const p = pSegs[pi]!;
    if (p === "**") {
      if (pi === pSegs.length - 1) return true;
      for (let skip = ei; skip <= eSegs.length; skip++) {
        if (
          matchEventPattern(
            pSegs.slice(pi + 1).join("."),
            eSegs.slice(skip).join("."),
            true,
          )
        ) {
          return true;
        }
      }
      return false;
    }
    if (p !== "*" && p !== eSegs[ei]) {
      return false;
    }
    pi++;
    ei++;
  }

  return pi === pSegs.length && ei === eSegs.length;
}

/**
 * Typed in-process & distributed event bus with wildcard matching,
 * `emit()` / `emitSync()`, `waitFor()`, error isolation, and lifecycle hooks.
 */
@Injectable()
export class EventBus<TEvents extends EventMap = EventMap>
  implements OnModuleInit, OnModuleDestroy
{
  readonly transport: EventTransport;
  private readonly wildcard: boolean;
  private readonly errorStrategy: EventErrorStrategy;
  private readonly onError: ((error: Error, meta: EventMeta) => void) | undefined;
  private readonly connectOnInit: boolean;
  private readonly closeOnDestroy: boolean;
  private readonly retry: EventRetryOptions | undefined;
  private readonly subscriptions: RegisteredSubscription[] = [];
  private readonly originId = `bus_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  private seq = 0;
  private connected = false;

  constructor(options: EventBusOptions = {}) {
    this.transport = options.transport ?? new MemoryEventTransport();
    this.wildcard = options.wildcard ?? true;
    this.errorStrategy = options.errorStrategy ?? "throw";
    this.onError = options.onError;
    this.connectOnInit = options.connectOnInit ?? true;
    this.closeOnDestroy = options.closeOnDestroy ?? true;
    this.retry = options.retry;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async onModuleInit(): Promise<void> {
    if (this.connectOnInit && typeof this.transport.connect === "function") {
      const maxAttempts = Math.max(1, Math.floor(this.retry?.attempts ?? 1));
      const baseDelayMs = Math.max(0, this.retry?.delayMs ?? 500);
      const multiplier = Math.max(1, this.retry?.backoffMultiplier ?? 2);

      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await this.transport.connect();
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err;
          if (attempt < maxAttempts) {
            const delay = Math.round(baseDelayMs * multiplier ** (attempt - 1));
            if (delay > 0) {
              await new Promise<void>((resolve) => setTimeout(resolve, delay));
            }
          }
        }
      }
      if (lastError !== undefined) {
        throw lastError;
      }
    }

    await this.transport.subscribe(async (envelope) => {
      await this.dispatchLocal(envelope, "remote", "ignore");
    });

    this.connected = true;
  }

  async onModuleDestroy(): Promise<void> {
    this.subscriptions.length = 0;
    if (!this.closeOnDestroy || typeof this.transport.close !== "function") {
      this.connected = false;
      return;
    }
    try {
      await this.transport.close();
    } finally {
      this.connected = false;
    }
  }

  on<K extends keyof TEvents & string>(
    event: K,
    handler: EventHandler<TEvents[K]>,
  ): () => void;
  on(pattern: string, handler: EventHandler<unknown>): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(pattern: string, handler: EventHandler<any>): () => void {
    const sub: RegisteredSubscription = {
      pattern,
      handler: handler as EventHandler<unknown>,
      once: false,
    };
    this.subscriptions.push(sub);
    return () => {
      const idx = this.subscriptions.indexOf(sub);
      if (idx !== -1) this.subscriptions.splice(idx, 1);
    };
  }

  once<K extends keyof TEvents & string>(
    event: K,
    handler: EventHandler<TEvents[K]>,
  ): () => void;
  once(pattern: string, handler: EventHandler<unknown>): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  once(pattern: string, handler: EventHandler<any>): () => void {
    const sub: RegisteredSubscription = {
      pattern,
      handler: handler as EventHandler<unknown>,
      once: true,
    };
    this.subscriptions.push(sub);
    return () => {
      const idx = this.subscriptions.indexOf(sub);
      if (idx !== -1) this.subscriptions.splice(idx, 1);
    };
  }

  off(pattern: string, handler?: EventHandler<unknown>): void {
    for (let i = this.subscriptions.length - 1; i >= 0; i--) {
      const sub = this.subscriptions[i]!;
      if (sub.pattern === pattern && (!handler || sub.handler === handler)) {
        this.subscriptions.splice(i, 1);
      }
    }
  }

  listenerCount(pattern?: string): number {
    if (pattern === undefined) return this.subscriptions.length;
    return this.subscriptions.filter((s) => s.pattern === pattern).length;
  }

  /**
   * Emits an event to all matching local listeners and publishes to the configured
   * distributed transport, awaiting all listeners.
   */
  async emit<K extends keyof TEvents & string>(
    event: K,
    payload: TEvents[K],
  ): Promise<void> {
    const envelope: EventEnvelope<TEvents[K]> = {
      id: `evt_${++this.seq}`,
      event,
      payload,
      timestamp: Date.now(),
      originId: this.originId,
    };

    await this.transport.publish(envelope);
    await this.dispatchLocal(envelope, "local", this.errorStrategy);
  }

  /**
   * Fire-and-forget dispatch: publishes and invokes listeners without awaiting
   * completion, isolating errors via `onError` (never causing unhandled rejections).
   */
  emitSync<K extends keyof TEvents & string>(
    event: K,
    payload: TEvents[K],
  ): void {
    const envelope: EventEnvelope<TEvents[K]> = {
      id: `evt_${++this.seq}`,
      event,
      payload,
      timestamp: Date.now(),
      originId: this.originId,
    };

    const meta: EventMeta = {
      id: envelope.id,
      event: envelope.event,
      timestamp: envelope.timestamp,
      source: "local",
      originId: envelope.originId,
    };

    void Promise.resolve()
      .then(() => this.transport.publish(envelope))
      .then(() => this.dispatchLocal(envelope, "local", "ignore"))
      .catch((err) => {
        this.onError?.(
          err instanceof Error ? err : new Error(String(err)),
          meta,
        );
      });
  }

  /**
   * Returns a Promise that resolves with the next matching event payload.
   */
  waitFor<K extends keyof TEvents & string>(
    event: K,
    options?: EventWaitForOptions<TEvents[K]>,
  ): Promise<TEvents[K]> {
    return new Promise<TEvents[K]>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const unsubscribe = this.on(event, (payload, meta) => {
        if (options?.filter && !options.filter(payload, meta)) {
          return;
        }
        if (timer) clearTimeout(timer);
        unsubscribe();
        resolve(payload);
      });

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          unsubscribe();
          reject(
            new Error(
              `Timed out waiting for event "${event}" after ${options.timeoutMs}ms`,
            ),
          );
        }, options.timeoutMs);
      }
    });
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<EventHealthStatus> {
    const start = performance.now();
    try {
      const ok = await raceWithTimeout(
        Promise.resolve(
          typeof this.transport.ping === "function"
            ? this.transport.ping()
            : this.connected,
        ),
        timeoutMs,
      );
      return {
        ok,
        latencyMs: Number((performance.now() - start).toFixed(2)),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async dispatchLocal(
    envelope: EventEnvelope,
    source: "local" | "remote",
    strategy: EventErrorStrategy,
  ): Promise<void> {
    const meta: EventMeta = {
      id: envelope.id,
      event: envelope.event,
      timestamp: envelope.timestamp,
      source,
      originId: envelope.originId,
    };

    const matched = this.subscriptions.filter((sub) =>
      matchEventPattern(sub.pattern, envelope.event, this.wildcard),
    );
    if (matched.length === 0) return;

    for (const sub of matched) {
      if (sub.once) {
        const idx = this.subscriptions.indexOf(sub);
        if (idx !== -1) this.subscriptions.splice(idx, 1);
      }
    }

    const errors: Error[] = [];
    const results = await Promise.allSettled(
      matched.map((sub) =>
        Promise.resolve().then(() => sub.handler(envelope.payload, meta)),
      ),
    );

    for (const r of results) {
      if (r.status === "rejected") {
        const err =
          r.reason instanceof Error ? r.reason : new Error(String(r.reason));
        this.onError?.(err, meta);
        errors.push(err);
      }
    }

    if (strategy === "throw" && errors.length > 0) {
      if (errors.length === 1) {
        throw errors[0];
      }
      throw new AggregateError(
        errors,
        `${errors.length} listeners failed for event "${envelope.event}"`,
      );
    }
  }
}
