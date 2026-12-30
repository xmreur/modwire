import type { RequestContext } from "../core/context.ts";
import { TooManyRequestsError } from "../core/errors.ts";
import type { Middleware } from "../middleware/middleware.ts";

export type RateLimitAlgorithm = "fixed-window" | "sliding-window";

export type RateLimitHeadersMode = "legacy" | "draft-7" | "both" | false;

export interface RateLimitHit {
  /** Total hits recorded in the active window (including this request). */
  readonly count: number;
  /** Epoch timestamp in milliseconds when the active window resets. */
  readonly resetAt: number;
}

/**
 * Pluggable backing store for `rateLimitMiddleware`.
 * Built-in implementations: `MemoryRateLimitStore` and `CacheRateLimitStore`.
 */
export interface RateLimitStore {
  increment(
    key: string,
    windowMs: number,
    algorithm?: RateLimitAlgorithm,
  ): Promise<RateLimitHit> | RateLimitHit;
  reset?(key: string): Promise<void> | void;
}

/**
 * Minimal cache contract satisfied by `CacheService`, `RedisCacheStore`,
 * and `MemoryCacheStore` from `modwire/cache`.
 */
export interface RateLimitCacheLike {
  get<T = unknown>(key: string): Promise<T | undefined> | T | undefined;
  incr(key: string, by?: number, ttlMs?: number): Promise<number> | number;
  ttl(key: string): Promise<number | undefined> | number | undefined;
  expire?(key: string, ttlMs: number): Promise<boolean> | boolean;
  del?(key: string): Promise<boolean> | boolean;
}

export interface RateLimitOverrideOptions {
  readonly max?: number;
  readonly windowMs?: number;
  readonly algorithm?: RateLimitAlgorithm;
  readonly keyPrefix?: string;
  readonly keyGenerator?: (request: Request, ctx: RequestContext) => string;
  readonly skip?: (
    request: Request,
    ctx: RequestContext,
  ) => boolean | Promise<boolean>;
  readonly message?: string;
}

export interface RateLimitRouteConfig {
  readonly skip?: boolean;
  readonly override?: RateLimitOverrideOptions;
}

export interface MemoryRateLimitStoreOptions {
  /** Maximum number of buckets retained in memory before eviction (default: `10_000`). */
  readonly maxBuckets?: number;
  /** Custom clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

/**
 * Bounded in-memory rate-limit store supporting both `"fixed-window"` and
 * `"sliding-window"` counter algorithms with lazy expiration and zero timers.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, MemoryBucket>();
  private readonly maxBuckets: number;
  private readonly now: () => number;
  private nextSweepAt = 0;

  constructor(options: MemoryRateLimitStoreOptions = {}) {
    const cap = options.maxBuckets ?? 10_000;
    this.maxBuckets =
      Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 10_000;
    this.now = options.now ?? Date.now;
  }

  increment(
    key: string,
    windowMs: number,
    algorithm: RateLimitAlgorithm = "fixed-window",
  ): RateLimitHit {
    const now = this.now();
    if (now >= this.nextSweepAt || this.buckets.size > this.maxBuckets) {
      this.sweepExpired(now, windowMs);
    }

    if (algorithm === "sliding-window") {
      return this.incrementSlidingWindow(key, windowMs, now);
    }
    return this.incrementFixedWindow(key, windowMs, now);
  }

  reset(key: string): void {
    this.buckets.delete(key);
    const swPrefix = `${key}:sw:`;
    for (const k of this.buckets.keys()) {
      if (k.startsWith(swPrefix)) {
        this.buckets.delete(k);
      }
    }
  }

  clear(): void {
    this.buckets.clear();
  }

  private incrementFixedWindow(
    key: string,
    windowMs: number,
    now: number,
  ): RateLimitHit {
    let bucket = this.buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count++;
    return { count: bucket.count, resetAt: bucket.resetAt };
  }

  private incrementSlidingWindow(
    key: string,
    windowMs: number,
    now: number,
  ): RateLimitHit {
    const currentWindowId = Math.floor(now / windowMs);
    const windowStart = currentWindowId * windowMs;
    const resetAt = windowStart + windowMs;
    const currKey = `${key}:sw:${windowMs}:${currentWindowId}`;
    const prevKey = `${key}:sw:${windowMs}:${currentWindowId - 1}`;

    let currBucket = this.buckets.get(currKey);
    if (!currBucket || now >= currBucket.resetAt) {
      currBucket = { count: 0, resetAt: windowStart + windowMs * 2 };
      this.buckets.set(currKey, currBucket);
    }
    currBucket.count++;

    const prevBucket = this.buckets.get(prevKey);
    const previousCount =
      prevBucket && now < prevBucket.resetAt ? prevBucket.count : 0;
    const elapsedMs = now - windowStart;
    const previousWeight = Math.max(0, (windowMs - elapsedMs) / windowMs);
    const count = Math.floor(previousCount * previousWeight) + currBucket.count;

    return { count, resetAt };
  }

  private sweepExpired(now: number, windowMs: number): void {
    for (const [k, b] of this.buckets) {
      if (now >= b.resetAt) {
        this.buckets.delete(k);
      }
    }
    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
    this.nextSweepAt = now + windowMs;
  }
}

export interface CacheRateLimitStoreOptions {
  /** Custom clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number;
}

/**
 * Distributed rate-limit store backed by any `CacheService` or `CacheStore`
 * (such as `RedisCacheStore` for Bun, `ioredis`, `node-redis`, or Upstash,
 * or `MemoryCacheStore` for tests).
 *
 * Supports both `"fixed-window"` (with self-healing TTL) and `"sliding-window"`
 * weighted counter algorithms.
 */
export class CacheRateLimitStore implements RateLimitStore {
  private readonly cache: RateLimitCacheLike;
  private readonly now: () => number;

  constructor(
    cache: RateLimitCacheLike,
    options: CacheRateLimitStoreOptions = {},
  ) {
    this.cache = cache;
    this.now = options.now ?? Date.now;
  }

  async increment(
    key: string,
    windowMs: number,
    algorithm: RateLimitAlgorithm = "fixed-window",
  ): Promise<RateLimitHit> {
    const now = this.now();

    if (algorithm === "sliding-window") {
      const currentWindowId = Math.floor(now / windowMs);
      const windowStart = currentWindowId * windowMs;
      const resetAt = windowStart + windowMs;
      const currKey = `${key}:sw:${windowMs}:${currentWindowId}`;
      const prevKey = `${key}:sw:${windowMs}:${currentWindowId - 1}`;

      const [currentCount, prevRaw] = await Promise.all([
        this.cache.incr(currKey, 1, windowMs * 2),
        this.cache.get<number>(prevKey),
      ]);

      const previousCount =
        typeof prevRaw === "number" && Number.isFinite(prevRaw) ? prevRaw : 0;
      const elapsedMs = now - windowStart;
      const previousWeight = Math.max(0, (windowMs - elapsedMs) / windowMs);
      const count =
        Math.floor(previousCount * previousWeight) + currentCount;

      return { count, resetAt };
    }

    // Fixed-window: atomic INCRBY + self-healing TTL check
    const count = await this.cache.incr(key, 1, windowMs);
    let remainingMs = await this.cache.ttl(key);
    if (remainingMs === undefined || remainingMs < 0) {
      if (typeof this.cache.expire === "function") {
        await this.cache.expire(key, windowMs);
      }
      remainingMs = windowMs;
    }

    return {
      count,
      resetAt: now + remainingMs,
    };
  }

  async reset(key: string): Promise<void> {
    if (typeof this.cache.del === "function") {
      await this.cache.del(key);
    }
  }
}

export type RateLimitStoreOption =
  | RateLimitStore
  | RateLimitCacheLike
  | "cache"
  | { readonly cacheName: string };

export interface RateLimitOptions {
  readonly max: number;
  readonly windowMs: number;
  /**
   * Window counting algorithm:
   * - `"fixed-window"` (default): atomic fixed-window counter.
   * - `"sliding-window"`: weighted sliding-window counter preventing boundary bursts.
   */
  readonly algorithm?: RateLimitAlgorithm;
  /**
   * Backing store:
   * - Omit for the default bounded in-memory `MemoryRateLimitStore`.
   * - Pass a `CacheService`, `RedisCacheStore`, `MemoryCacheStore`, or custom `RateLimitStore`.
   * - Pass `"cache"` or `{ cacheName: "..." }` to resolve `CacheService` from DI automatically.
   */
  readonly store?: RateLimitStoreOption;
  /** Maximum in-memory buckets when using the default `MemoryRateLimitStore` (default: `10_000`). */
  readonly maxBuckets?: number;
  /** Prefix prepended to all rate-limit keys (default: `"rl:"`). */
  readonly keyPrefix?: string;
  /**
   * Bucket scoping strategy:
   * - `"global"` (default): shared per-client bucket across routes without `@RateLimit`,
   *   while routes with `@RateLimit(...)` automatically isolate into their own route bucket.
   * - `"route"`: every matched route gets its own per-client bucket.
   */
  readonly scope?: "global" | "route";
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` headers for client identification.
   * Keep `false` (default) unless running behind a trusted reverse proxy.
   */
  readonly trustProxy?: boolean;
  readonly keyGenerator?: (request: Request, ctx: RequestContext) => string;
  /** Return `true` to bypass rate limiting for a request. */
  readonly skip?: (
    request: Request,
    ctx: RequestContext,
  ) => boolean | Promise<boolean>;
  /** Error message returned in `429 TooManyRequestsError` responses (default: `"Too many requests"`). */
  readonly message?: string;
  /**
   * Rate-limit response headers format:
   * - `"legacy"` (default): `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
   * - `"draft-7"`: IETF `RateLimit` and `RateLimit-Policy`
   * - `"both"`: emit both legacy and draft-7 headers
   * - `false`: omit rate-limit headers (still emits `Retry-After` on 429)
   */
  readonly headers?: RateLimitHeadersMode;
  /**
   * When `true`, allows requests through if the backing store throws an error
   * (e.g. temporary Redis outage). Default: `false`.
   */
  readonly failOpen?: boolean;
  /** Optional hook invoked when the backing store throws an error. */
  readonly onStoreError?: (error: unknown, ctx: RequestContext) => void;
}

function isRateLimitStore(value: unknown): value is RateLimitStore {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RateLimitStore).increment === "function"
  );
}

function isCacheLike(value: unknown): value is RateLimitCacheLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RateLimitCacheLike).incr === "function" &&
    typeof (value as RateLimitCacheLike).ttl === "function" &&
    typeof (value as RateLimitCacheLike).get === "function"
  );
}

function isNamedCacheRef(
  value: unknown,
): value is { readonly cacheName: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { cacheName?: unknown }).cacheName === "string"
  );
}

async function resolveDiCacheStore(
  ctx: RequestContext,
  cacheName?: string,
): Promise<CacheRateLimitStore> {
  if (cacheName) {
    const { getCacheToken } = await import("../cache/tokens.ts");
    const cache = await ctx.resolve(getCacheToken(cacheName));
    return new CacheRateLimitStore(cache);
  }
  const { CacheService } = await import("../cache/cache.service.ts");
  const cache = await ctx.resolve(CacheService);
  return new CacheRateLimitStore(cache);
}

function buildRateLimitHeaders(
  mode: RateLimitHeadersMode,
  max: number,
  remaining: number,
  windowMs: number,
  resetEpochSec: number,
  resetDeltaSec: number,
): Record<string, string> {
  if (mode === false) return {};
  const out: Record<string, string> = {};
  if (mode === "legacy" || mode === "both") {
    out["x-ratelimit-limit"] = String(max);
    out["x-ratelimit-remaining"] = String(remaining);
    out["x-ratelimit-reset"] = String(resetEpochSec);
  }
  if (mode === "draft-7" || mode === "both") {
    out["ratelimit"] = `limit=${max}, remaining=${remaining}, reset=${resetDeltaSec}`;
    out["ratelimit-policy"] = `${max};w=${Math.max(1, Math.ceil(windowMs / 1000))}`;
  }
  return out;
}

export function rateLimitMiddleware(options: RateLimitOptions): Middleware {
  const defaultPrefix = options.keyPrefix ?? "rl:";
  const defaultScope = options.scope ?? "global";
  const defaultAlgorithm: RateLimitAlgorithm =
    options.algorithm ?? "fixed-window";
  const headersMode: RateLimitHeadersMode = options.headers ?? "legacy";
  const failOpen = options.failOpen ?? false;

  let staticStore: RateLimitStore | undefined;
  let diCacheLookup: { readonly cacheName?: string } | undefined;

  if (options.store === "cache") {
    diCacheLookup = {};
  } else if (isNamedCacheRef(options.store)) {
    diCacheLookup = { cacheName: options.store.cacheName };
  } else if (isRateLimitStore(options.store)) {
    staticStore = options.store;
  } else if (isCacheLike(options.store)) {
    staticStore = new CacheRateLimitStore(options.store);
  } else {
    staticStore = new MemoryRateLimitStore({ maxBuckets: options.maxBuckets });
  }

  const defaultKeyFn =
    options.keyGenerator ??
    ((req: Request, ctx: RequestContext) => {
      if (options.trustProxy) {
        const forwarded = req.headers
          .get("x-forwarded-for")
          ?.split(",")[0]
          ?.trim();
        if (forwarded) return forwarded;
        const realIp = req.headers.get("x-real-ip")?.trim();
        if (realIp) return realIp;
      }
      return ctx.ip ?? "global";
    });

  return async (ctx, next) => {
    const routeConfig = ctx.route?.rateLimit;
    if (routeConfig?.skip === true) {
      return next();
    }

    const override = routeConfig?.override;
    const effectiveSkip = override?.skip ?? options.skip;
    if (effectiveSkip && (await effectiveSkip(ctx.request, ctx))) {
      return next();
    }

    const max = override?.max ?? options.max;
    const windowMs = override?.windowMs ?? options.windowMs;
    const algorithm = override?.algorithm ?? defaultAlgorithm;
    const keyPrefix = override?.keyPrefix ?? defaultPrefix;
    const keyFn = override?.keyGenerator ?? defaultKeyFn;
    const message = override?.message ?? options.message ?? "Too many requests";

    const clientKey = keyFn(ctx.request, ctx);
    const shouldScopeToRoute =
      Boolean(ctx.route) && (defaultScope === "route" || override !== undefined);
    const storeKey = shouldScopeToRoute
      ? `${keyPrefix}${ctx.route!.method}:${ctx.route!.path}:${clientKey}`
      : `${keyPrefix}${clientKey}`;

    let hit: RateLimitHit;
    try {
      const store =
        staticStore ??
        (await resolveDiCacheStore(ctx, diCacheLookup?.cacheName));
      hit = await store.increment(storeKey, windowMs, algorithm);
    } catch (err) {
      options.onStoreError?.(err, ctx);
      if (failOpen) {
        return next();
      }
      throw err;
    }

    const now = Date.now();
    const remaining = Math.max(0, max - hit.count);
    const resetEpochSec = Math.ceil(hit.resetAt / 1000);
    const retryAfterSec = Math.max(1, Math.ceil((hit.resetAt - now) / 1000));

    const rlHeaders = buildRateLimitHeaders(
      headersMode,
      max,
      remaining,
      windowMs,
      resetEpochSec,
      retryAfterSec,
    );

    for (const [name, value] of Object.entries(rlHeaders)) {
      ctx.setHeader(name, value);
    }

    if (hit.count > max) {
      const errorHeaders: Record<string, string> = {
        "retry-after": String(retryAfterSec),
        ...buildRateLimitHeaders(
          headersMode,
          max,
          0,
          windowMs,
          resetEpochSec,
          retryAfterSec,
        ),
      };
      throw new TooManyRequestsError(
        message,
        {
          limit: max,
          retryAfterSeconds: retryAfterSec,
        },
        "TOO_MANY_REQUESTS",
        errorHeaders,
      );
    }

    const res = await next();
    if (headersMode === false) {
      return res;
    }

    const headers = new Headers(res.headers);
    for (const [name, value] of Object.entries(rlHeaders)) {
      headers.set(name, value);
    }

    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
