import { Injectable } from "../container/provider.ts";
import type { OnModuleDestroy, OnModuleInit } from "../core/types.ts";
import type {
  CacheEntryInput,
  CacheHealthStatus,
  CacheRetryOptions,
  CacheStore,
  CacheWrapOptions,
} from "./types.ts";

export interface CacheServiceOptions {
  /** Default TTL in milliseconds applied when `set()` / `wrap()` does not specify `ttlMs`. */
  readonly ttlMs?: number;
  /** Optional namespace prefix prepended to all keys (e.g. `"notes:"`). */
  readonly keyPrefix?: string;
  /** Connect the underlying store on `app.init()` (default: `true`). */
  readonly connectOnInit?: boolean;
  /** Close the underlying store on `app.close()` (default: `true`). */
  readonly closeOnDestroy?: boolean;
  /** Startup connection retry policy with exponential backoff. */
  readonly retry?: CacheRetryOptions;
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
      reject(new Error(`Cache health check timed out after ${timeoutMs}ms`));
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
 * Injectable cache handle providing key-value operations, batch helpers,
 * stampede-safe `wrap()`, timed `ping()`, and automatic module lifecycle hooks.
 */
@Injectable()
export class CacheService<TStore extends CacheStore = CacheStore>
  implements OnModuleInit, OnModuleDestroy
{
  readonly store: TStore;
  private readonly defaultTtlMs: number | undefined;
  private readonly keyPrefix: string;
  private readonly connectOnInit: boolean;
  private readonly closeOnDestroy: boolean;
  private readonly retry: CacheRetryOptions | undefined;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private connected = false;

  constructor(store: TStore, options: CacheServiceOptions = {}) {
    this.store = store;
    this.defaultTtlMs = options.ttlMs;
    this.keyPrefix = options.keyPrefix ?? "";
    this.connectOnInit = options.connectOnInit ?? true;
    this.closeOnDestroy = options.closeOnDestroy ?? true;
    this.retry = options.retry;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  private resolveKey(key: string): string {
    return this.keyPrefix ? `${this.keyPrefix}${key}` : key;
  }

  private resolveTtl(ttlMs?: number): number | undefined {
    return ttlMs !== undefined ? ttlMs : this.defaultTtlMs;
  }

  async onModuleInit(): Promise<void> {
    if (!this.connectOnInit || typeof this.store.connect !== "function") {
      this.connected = true;
      return;
    }

    const maxAttempts = Math.max(1, Math.floor(this.retry?.attempts ?? 1));
    const baseDelayMs = Math.max(0, this.retry?.delayMs ?? 500);
    const multiplier = Math.max(1, this.retry?.backoffMultiplier ?? 2);

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.store.connect();
        this.connected = true;
        return;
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
    throw lastError;
  }

  async onModuleDestroy(): Promise<void> {
    this.inFlight.clear();
    if (!this.closeOnDestroy || typeof this.store.close !== "function") {
      this.connected = false;
      return;
    }
    try {
      await this.store.close();
    } finally {
      this.connected = false;
    }
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return await this.store.get<T>(this.resolveKey(key));
  }

  async set<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<void> {
    await this.store.set(this.resolveKey(key), value, this.resolveTtl(ttlMs));
  }

  async del(key: string): Promise<boolean> {
    return await this.store.del(this.resolveKey(key));
  }

  async has(key: string): Promise<boolean> {
    return await this.store.has(this.resolveKey(key));
  }

  async mget<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]> {
    if (keys.length === 0) return [];
    const resolved = keys.map((k) => this.resolveKey(k));
    if (typeof this.store.mget === "function") {
      return await this.store.mget<T>(resolved);
    }
    return Promise.all(resolved.map((k) => Promise.resolve(this.store.get<T>(k))));
  }

  async mset<T = unknown>(
    entries: readonly CacheEntryInput<T>[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const resolved = entries.map((e) => ({
      key: this.resolveKey(e.key),
      value: e.value,
      ttlMs: this.resolveTtl(e.ttlMs),
    }));
    if (typeof this.store.mset === "function") {
      await this.store.mset(resolved);
      return;
    }
    await Promise.all(
      resolved.map((e) =>
        Promise.resolve(this.store.set(e.key, e.value, e.ttlMs)),
      ),
    );
  }

  async mdel(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const resolved = keys.map((k) => this.resolveKey(k));
    if (typeof this.store.mdel === "function") {
      return await this.store.mdel(resolved);
    }
    const results = await Promise.all(
      resolved.map((k) => Promise.resolve(this.store.del(k))),
    );
    return results.filter(Boolean).length;
  }

  /**
   * Atomically increments a numeric counter key by `by` (default: `1`) and returns
   * the new value. Initializes missing keys from `0`.
   *
   * When `ttlMs` is provided (or a module default `ttlMs` is configured), it is
   * applied on key creation without resetting an existing expiration (fixed-window
   * friendly). Use `expire()` to update an existing key's TTL.
   */
  async incr(key: string, by = 1, ttlMs?: number): Promise<number> {
    if (typeof this.store.incr !== "function") {
      throw new Error("Configured CacheStore does not support incr()");
    }
    return await this.store.incr(this.resolveKey(key), by, this.resolveTtl(ttlMs));
  }

  /**
   * Atomically decrements a numeric counter key by `by` (default: `1`) and returns
   * the new value. Initializes missing keys from `0`.
   *
   * When `ttlMs` is provided (or a module default `ttlMs` is configured), it is
   * applied on key creation without resetting an existing expiration.
   */
  async decr(key: string, by = 1, ttlMs?: number): Promise<number> {
    if (typeof this.store.decr !== "function") {
      throw new Error("Configured CacheStore does not support decr()");
    }
    return await this.store.decr(this.resolveKey(key), by, this.resolveTtl(ttlMs));
  }

  /**
   * Returns the remaining time-to-live for `key` in milliseconds, `-1` if the key
   * exists without an expiration, or `undefined` if the key does not exist.
   */
  async ttl(key: string): Promise<number | undefined> {
    if (typeof this.store.ttl !== "function") {
      throw new Error("Configured CacheStore does not support ttl()");
    }
    return await this.store.ttl(this.resolveKey(key));
  }

  /**
   * Updates the expiration of an existing key in milliseconds.
   * Returns `true` if the key exists and its timeout was updated, or `false` if missing.
   */
  async expire(key: string, ttlMs: number): Promise<boolean> {
    if (typeof this.store.expire !== "function") {
      throw new Error("Configured CacheStore does not support expire()");
    }
    return await this.store.expire(this.resolveKey(key), ttlMs);
  }

  /**
   * Atomically sets `key` only if it does not already exist (`SET ... NX`).
   * Returns `true` if the key was created, or `false` if it already existed.
   */
  async setIfAbsent<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<boolean> {
    if (typeof this.store.setIfAbsent !== "function") {
      throw new Error("Configured CacheStore does not support setIfAbsent()");
    }
    return await this.store.setIfAbsent(
      this.resolveKey(key),
      value,
      this.resolveTtl(ttlMs),
    );
  }

  /**
   * Atomically reads and deletes `key`, returning its previous value or `undefined`.
   */
  async getDel<T = unknown>(key: string): Promise<T | undefined> {
    const resolved = this.resolveKey(key);
    if (typeof this.store.getDel === "function") {
      return await this.store.getDel<T>(resolved);
    }
    const value = await this.store.get<T>(resolved);
    if (value !== undefined) {
      await this.store.del(resolved);
    }
    return value;
  }

  async clear(prefix?: string): Promise<void> {
    if (typeof this.store.clear !== "function") return;
    const fullPrefix =
      this.keyPrefix || prefix
        ? `${this.keyPrefix}${prefix ?? ""}`
        : undefined;
    await this.store.clear(fullPrefix);
  }

  /**
   * Cache-aside helper with in-flight single-flight deduplication.
   * Concurrent misses for the same key share one factory execution to prevent
   * cache stampedes.
   */
  async wrap<T>(
    key: string,
    factory: () => T | Promise<T>,
    options: CacheWrapOptions = {},
  ): Promise<T> {
    const fullKey = this.resolveKey(key);

    if (!options.skipCache) {
      const cached = await this.store.get<T>(fullKey);
      if (cached !== undefined) {
        return cached;
      }

      const pending = this.inFlight.get(fullKey);
      if (pending) {
        return (await pending) as T;
      }
    }

    const ttl = this.resolveTtl(options.ttlMs);
    const cacheNullish = options.cacheNullish ?? false;

    const task = (async () => {
      const value = await factory();
      if (cacheNullish || (value !== undefined && value !== null)) {
        await this.store.set(fullKey, value, ttl);
      }
      return value;
    })();

    if (!options.skipCache) {
      this.inFlight.set(fullKey, task);
    }

    try {
      return await task;
    } finally {
      if (!options.skipCache && this.inFlight.get(fullKey) === task) {
        this.inFlight.delete(fullKey);
      }
    }
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<CacheHealthStatus> {
    const start = performance.now();
    try {
      const ok = await raceWithTimeout(
        Promise.resolve(
          typeof this.store.ping === "function"
            ? this.store.ping()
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
}
