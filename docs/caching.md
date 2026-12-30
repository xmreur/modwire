# Caching Module (`modwire/cache`)

`modwire/cache` provides a zero-dependency, runtime-portable caching module with a built-in bounded **in-memory LRU store**, a multi-client **Redis store** (Bun native `Bun.RedisClient`, `ioredis`, `node-redis`, `@upstash/redis`), **HTTP response caching middleware**, **stampede-safe `cache.wrap()`**, named caches, and timed health checks.

## When to Use `cacheMiddleware` vs `CacheService`

You **do not** need both on the same endpoint — register `CacheModule.forRoot({ global: true })` once in `AppModule`, then pick whichever layer fits:

| Approach | Best For | Service Boilerplate |
| --- | --- | --- |
| **`@UseMiddleware(cacheMiddleware(...))`** | Caching entire `GET`/`HEAD` endpoint responses (`X-Cache: HIT/MISS`) | **None** — controller/service is skipped completely on cache hit |
| **`CacheService` (`cache.wrap` / `del`)** | Caching shared/computed data inside a service, or **invalidating** cached keys on `POST`/`PATCH`/`DELETE` | Inject `CacheService` only where needed |

---

## Quick Start: HTTP Response Caching (`cacheMiddleware`)

Register `CacheModule.forRoot({ global: true })` once in `AppModule` (defaults to a bounded O(1) in-memory LRU `MemoryCacheStore` with lazy per-key TTL and zero background timers), then attach `cacheMiddleware(...)` to any route or controller:

```ts
import { Controller, Get, Module, UseMiddleware } from "modwire";
import { CacheModule, cacheMiddleware } from "modwire/cache";

@Controller("/posts")
export class PostsController {
  constructor(private readonly posts: PostsService) {}

  // Caches the entire HTTP response for 30s (returns X-Cache: MISS, then X-Cache: HIT)
  @Get("/")
  @UseMiddleware(cacheMiddleware({ ttlMs: 30_000 }))
  list() {
    return this.posts.findAll();
  }
}

@Module({
  imports: [
    CacheModule.forRoot({
      global: true,      // available to all modules without re-importing
      ttlMs: 60_000,     // default TTL (60s)
      maxEntries: 5_000, // bounded LRU cap (default: 1000)
    }),
  ],
  controllers: [PostsController],
  providers: [PostsService],
})
export class AppModule {}
```

`MemoryCacheStore` stores values by reference by default for maximum speed. Pass `clone: true` if you want `structuredClone` isolation on every `set()` / `get()`.

---

## Service-Level Caching & Invalidation (`CacheService`)

When you want to cache data inside a service (shared across routes, expensive DB queries, or third-party API calls) or invalidate cached HTTP responses on writes, inject `CacheService` directly (no decorator needed for the default cache):

```ts
import { Injectable } from "modwire";
import { CacheService } from "modwire/cache";

@Injectable()
export class NotesService {
  constructor(private readonly cache: CacheService) {}

  async findById(id: string) {
    return this.cache.wrap(`note:${id}`, () => this.loadFromDb(id), {
      ttlMs: 30_000,
    });
  }

  async update(id: string, title: string) {
    const updated = await this.saveToDb(id, title);
    await this.cache.del(`note:${id}`);
    // Or invalidate HTTP cacheMiddleware entries by prefix:
    // await this.cache.clear("http:GET:/notes");
    return updated;
  }
}
```

---

## Using Redis (`RedisCacheStore`)

`RedisCacheStore` has **zero third-party runtime dependencies** — pass any compatible Redis client and Modwire automatically detects its calling convention (`bun`, `ioredis`, `node-redis`, or `upstash`):

### Bun Native `RedisClient`

```ts
import { RedisClient } from "bun";
import { CacheModule, RedisCacheStore } from "modwire/cache";

@Module({
  imports: [
    CacheModule.forRoot({
      global: true,
      store: new RedisCacheStore(new RedisClient(process.env.REDIS_URL)),
      keyPrefix: "myapp:",
      ttlMs: 60_000,
      retry: { attempts: 3, delayMs: 500 },
    }),
  ],
})
export class AppModule {}
```

### `ioredis`

```ts
import Redis from "ioredis";
import { CacheModule, RedisCacheStore } from "modwire/cache";

CacheModule.forRoot({
  global: true,
  store: new RedisCacheStore(new Redis(process.env.REDIS_URL!)),
  ttlMs: 60_000,
});
```

### `node-redis` (`redis` v4+)

```ts
import { createClient } from "redis";
import { CacheModule, RedisCacheStore } from "modwire/cache";

CacheModule.forRoot({
  global: true,
  store: new RedisCacheStore(createClient({ url: process.env.REDIS_URL })),
  ttlMs: 60_000,
});
```

### Upstash HTTP Redis (`@upstash/redis`)

```ts
import { Redis } from "@upstash/redis";
import { CacheModule, RedisCacheStore } from "modwire/cache";

CacheModule.forRoot({
  global: true,
  store: new RedisCacheStore(Redis.fromEnv(), { dialect: "upstash" }),
  ttlMs: 60_000,
});
```

`RedisCacheStore.clear(prefix?)` uses cursor-based `SCAN` + chunked `DEL` (never `KEYS *`).

---

## Async Configuration (`forRootAsync`) & Named Caches

Use `forRootAsync()` to configure the cache from `ConfigService` or other providers, and pass a name string to register multiple independent caches:

```ts
import { ConfigService, Module } from "modwire";
import { CacheModule, CacheService, InjectCache, RedisCacheStore } from "modwire/cache";

@Module({
  imports: [
    // Default Redis cache configured via ConfigService
    CacheModule.forRootAsync({
      global: true,
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        store: new RedisCacheStore(new RedisClient(config.get("REDIS_URL"))),
        ttlMs: 60_000,
      }),
    }),
    // Secondary named in-memory LRU cache
    CacheModule.forRoot("local", {
      global: true,
      maxEntries: 500,
      ttlMs: 10_000,
    }),
  ],
})
export class AppModule {}

@Injectable()
export class SettingsService {
  constructor(
    private readonly redisCache: CacheService,
    @InjectCache("local") private readonly localCache: CacheService,
  ) {}
}
```

---

## `CacheService` API

| Method | Description |
| --- | --- |
| `get<T>(key)` | Read a cached value (`undefined` on miss or expiry) |
| `set<T>(key, value, ttlMs?)` | Store a value with optional per-key TTL (falls back to module `ttlMs`) |
| `del(key)` | Delete a key (`true` if removed) |
| `has(key)` | Check whether a non-expired key exists |
| `mget<T>(keys)` | Batch get in key order |
| `mset(entries)` | Batch set `{ key, value, ttlMs? }[]` |
| `mdel(keys)` | Batch delete (returns removed count) |
| `incr(key, by?, ttlMs?)` | Atomically increment a numeric counter (`by` defaults to `1`); sets `ttlMs` on creation without resetting an existing expiry |
| `decr(key, by?, ttlMs?)` | Atomically decrement a numeric counter (`by` defaults to `1`); sets `ttlMs` on creation without resetting an existing expiry |
| `ttl(key)` | Remaining TTL in milliseconds (`-1` if persistent, `undefined` if missing) |
| `expire(key, ttlMs)` | Update the TTL of an existing key in milliseconds (`false` if missing) |
| `setIfAbsent<T>(key, value, ttlMs?)` | Atomically set only if the key does not exist (`SET ... NX`) |
| `getDel<T>(key)` | Atomically read and delete a key (`GETDEL`) |
| `clear(prefix?)` | Clear all entries (or all entries matching `prefix`) |
| `wrap<T>(key, factory, opts?)` | Cache-aside lookup with **in-flight stampede protection** |
| `ping(timeoutMs?)` | Timed health check returning `{ ok, latencyMs, error? }` |

`RedisCacheStore<TClient>` is generic over its underlying client type, so when you need Redis-specific data structures (`HSET`, `ZADD`, Lua scripts, etc.), injecting `CacheService<RedisCacheStore<Redis>>` gives you typed access via `cache.store.client` without casting.

### Stampede Protection (`cache.wrap()`)

When multiple concurrent requests miss the same key simultaneously, `cache.wrap()` deduplicates them into a single `factory()` call and shares the resolved value across all waiters. If `factory()` throws, the error propagates without poisoning the cache.

Options:
- `ttlMs?: number` — override the default TTL for this key
- `skipCache?: boolean` — bypass lookup and recompute
- `cacheNullish?: boolean` — cache `null`/`undefined` results (default: `false`)

---

## HTTP Response Caching (`cacheMiddleware`)

Use `cacheMiddleware()` with Modwire's unified middleware pipeline (`@UseMiddleware()`, `@Controller({ middleware })`, `@Module({ middleware })`, or `app.use()`):

```ts
import { Controller, Get, UseMiddleware } from "modwire";
import { cacheMiddleware } from "modwire/cache";

@Controller("/posts")
export class PostsController {
  // Public endpoint: caches GET responses for 30s (sets X-Cache: MISS / HIT)
  @Get("/")
  @UseMiddleware(cacheMiddleware({ ttlMs: 30_000 }))
  list() {
    return this.posts.findAll();
  }

  // Authenticated endpoint: provide a custom key(ctx) to scope cache per user
  @Get("/me")
  @UseMiddleware(
    cacheMiddleware({
      ttlMs: 15_000,
      key: (ctx) => `posts:me:${ctx.get("user")?.sub ?? "anon"}`,
    }),
  )
  mine() {
    return this.posts.findMine();
  }
}
```

### Safety Defaults in `cacheMiddleware`

- Caches only `GET` and `HEAD` responses with `2xx` status by default.
- Automatically **skips caching when `Authorization` or `Cookie` headers are present** unless you provide an explicit `key: (ctx) => ...` function (prevents cross-user response leaks).
- Respects `Cache-Control: no-store` on both requests and responses, and never caches responses with `Set-Cookie` by default.
- Caps cached response bodies at `maxBodyBytes` (default: `1 MiB`).

| Option | Default | Description |
| --- | --- | --- |
| `ttlMs` | `CacheService` default | Response cache TTL in milliseconds |
| `cacheName` | default `CacheService` | Named cache to resolve from DI |
| `keyPrefix` | `"http:"` | Prefix prepended to HTTP cache keys |
| `key` | `METHOD:pathname+search` | Custom key function (`null`/`undefined` skips caching) |
| `methods` | `["GET", "HEAD"]` | HTTP methods eligible for caching |
| `shouldCache` | `2xx` & no `no-store`/`Set-Cookie` | Custom cacheability predicate |
| `maxBodyBytes` | `1_048_576` (1 MiB) | Maximum response body size to cache |
| `headerName` | `"x-cache"` | Header name for `HIT`/`MISS` (set `false` to disable) |

---

## Custom Stores & Testing

Implement `CacheStore` to plug in any custom backend (Cloudflare KV, Memcached, SQLite, etc.), and use `Test.createTestingModule().overrideProvider()` in tests:

```ts
import { Test } from "modwire";
import { CacheService, getCacheToken, MemoryCacheStore } from "modwire/cache";

const testing = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(CacheService)
  .useValue(new CacheService(new MemoryCacheStore()))
  .overrideProvider(getCacheToken("sessions"))
  .useValue(new CacheService(new MemoryCacheStore()))
  .compile();
```
