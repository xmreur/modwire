export interface CacheSerializer {
  serialize(value: unknown): string;
  deserialize<T = unknown>(raw: string): T;
}

export const defaultJsonSerializer: CacheSerializer = {
  serialize: (value: unknown) => JSON.stringify(value),
  deserialize: <T = unknown>(raw: string) => JSON.parse(raw) as T,
};

export interface CacheEntryInput<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly ttlMs?: number;
}

export interface CacheHealthStatus {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface CacheWrapOptions {
  /** Override the default TTL in milliseconds for this entry. */
  readonly ttlMs?: number;
  /** When `true`, bypasses cache lookup and invokes the factory directly (still writes back unless `write` is disabled). */
  readonly skipCache?: boolean;
  /** When `true`, caches `null` / `undefined` values returned by the factory (default: `false`). */
  readonly cacheNullish?: boolean;
}

export interface CacheRetryOptions {
  /** Total connection attempts before failing startup (default: `1`, no retries). */
  readonly attempts?: number;
  /** Initial delay between retry attempts in milliseconds (default: `500`). */
  readonly delayMs?: number;
  /** Exponential backoff multiplier applied after each failed attempt (default: `2`). */
  readonly backoffMultiplier?: number;
}

/**
 * Pluggable cache backend contract implemented by `MemoryCacheStore`,
 * `RedisCacheStore`, or any custom store.
 */
export interface CacheStore {
  get<T = unknown>(key: string): Promise<T | undefined> | T | undefined;
  set<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<void> | void;
  del(key: string): Promise<boolean> | boolean;
  has(key: string): Promise<boolean> | boolean;

  mget?<T = unknown>(
    keys: readonly string[],
  ): Promise<(T | undefined)[]> | (T | undefined)[];
  mset?<T = unknown>(
    entries: readonly CacheEntryInput<T>[],
  ): Promise<void> | void;
  mdel?(keys: readonly string[]): Promise<number> | number;
  clear?(prefix?: string): Promise<void> | void;

  incr?(key: string, by?: number, ttlMs?: number): Promise<number> | number;
  decr?(key: string, by?: number, ttlMs?: number): Promise<number> | number;
  ttl?(key: string): Promise<number | undefined> | number | undefined;
  expire?(key: string, ttlMs: number): Promise<boolean> | boolean;
  setIfAbsent?<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<boolean> | boolean;
  getDel?<T = unknown>(key: string): Promise<T | undefined> | T | undefined;

  connect?(): Promise<void> | void;
  close?(): Promise<void> | void;
  ping?(): Promise<boolean> | boolean;
}
