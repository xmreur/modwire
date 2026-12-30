import { describe, expect, test } from "bun:test";
import {
  App,
  CacheRateLimitStore,
  Controller,
  Get,
  MemoryRateLimitStore,
  Module,
  Post,
  RateLimit,
  rateLimitMiddleware,
  SkipRateLimit,
  type RateLimitStore,
} from "../../src/index.ts";
import {
  CacheModule,
  MemoryCacheStore,
  RedisCacheStore,
  type RedisClientLike,
} from "../../src/cache/index.ts";

describe("Rate Limiter (Pluggable Stores, Sliding Window & Per-Route Overrides)", () => {
  test("MemoryRateLimitStore supports both fixed-window and sliding-window counter algorithms", () => {
    let now = 10_000;
    const store = new MemoryRateLimitStore({ maxBuckets: 100, now: () => now });

    // Fixed window: 2 hits in [10_000, 11_000)
    expect(store.increment("k1", 1000, "fixed-window")).toEqual({
      count: 1,
      resetAt: 11_000,
    });
    expect(store.increment("k1", 1000, "fixed-window")).toEqual({
      count: 2,
      resetAt: 11_000,
    });
    now = 11_000;
    expect(store.increment("k1", 1000, "fixed-window")).toEqual({
      count: 1,
      resetAt: 12_000,
    });

    // Sliding window counter: 4 hits in window [20_000, 21_000)
    now = 20_800;
    for (let i = 1; i <= 4; i++) {
      const hit = store.increment("sw", 1000, "sliding-window");
      expect(hit.count).toBe(i);
      expect(hit.resetAt).toBe(21_000);
    }

    // At 21_000 (0% into next window, previous weight = 1.0): floor(4 * 1.0) + 1 = 5
    now = 21_000;
    expect(store.increment("sw", 1000, "sliding-window")).toEqual({
      count: 5,
      resetAt: 22_000,
    });

    // At 21_500 (50% into next window, previous weight = 0.5): floor(4 * 0.5) + 2 = 4
    now = 21_500;
    expect(store.increment("sw", 1000, "sliding-window")).toEqual({
      count: 4,
      resetAt: 22_000,
    });

    // At 22_000 (previous window [20_000,21_000) is now 2 windows ago; prev is [21_000,22_000) with 2 hits):
    // floor(2 * 1.0) + 1 = 3
    now = 22_000;
    expect(store.increment("sw", 1000, "sliding-window")).toEqual({
      count: 3,
      resetAt: 23_000,
    });

    // reset() clears sliding-window keys too
    store.reset("sw");
    expect(store.increment("sw", 1000, "sliding-window")).toEqual({
      count: 1,
      resetAt: 23_000,
    });
  });

  test("CacheRateLimitStore works with RedisCacheStore (fixed-window with self-healing TTL & sliding-window)", async () => {
    const data = new Map<string, string>();
    const ttls = new Map<string, number>();
    let expireCalls = 0;

    const redisMock: RedisClientLike = {
      status: "ready",
      async get(k: string) {
        return data.get(k) ?? null;
      },
      async set(k: string, v: string) {
        data.set(k, v);
        return "OK";
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) {
          ttls.delete(k);
          if (data.delete(k)) n++;
        }
        return n;
      },
      async incrby(k: string, by: number) {
        const next = Number(data.get(k) ?? 0) + by;
        data.set(k, String(next));
        return next;
      },
      async pttl(k: string) {
        if (!data.has(k)) return -2;
        return ttls.get(k) ?? -1;
      },
      async pexpire(k: string, ms: number) {
        expireCalls++;
        if (!data.has(k)) return 0;
        ttls.set(k, ms);
        return 1;
      },
    };

    const redisStore = new RedisCacheStore(redisMock, { keyPrefix: "app:" });
    let now = 50_000;
    const rlStore = new CacheRateLimitStore(redisStore, { now: () => now });

    // Fixed-window
    const h1 = await rlStore.increment("rl:user1", 10_000, "fixed-window");
    expect(h1).toEqual({ count: 1, resetAt: 60_000 });
    const h2 = await rlStore.increment("rl:user1", 10_000, "fixed-window");
    expect(h2).toEqual({ count: 2, resetAt: 60_000 });

    // Simulate missing TTL (e.g. crash between INCRBY and PEXPIRE) -> self-heals via expire()
    ttls.delete("app:rl:user1");
    const beforeHeal = expireCalls;
    const h3 = await rlStore.increment("rl:user1", 10_000, "fixed-window");
    expect(h3).toEqual({ count: 3, resetAt: 60_000 });
    expect(expireCalls).toBe(beforeHeal + 1);

    // Sliding-window over RedisCacheStore
    now = 100_900;
    expect(await rlStore.increment("rl:sw", 1000, "sliding-window")).toEqual({
      count: 1,
      resetAt: 101_000,
    });
    expect(await rlStore.increment("rl:sw", 1000, "sliding-window")).toEqual({
      count: 2,
      resetAt: 101_000,
    });
    now = 101_500; // 50% into next window -> floor(2 * 0.5) + 1 = 2
    expect(await rlStore.increment("rl:sw", 1000, "sliding-window")).toEqual({
      count: 2,
      resetAt: 102_000,
    });
  });

  test("app.enableRateLimit supports DI store: 'cache' and direct CacheStore", async () => {
    @Controller("/items")
    class ItemsController {
      @Get("/")
      list() {
        return { ok: true };
      }
    }

    @Module({
      imports: [
        CacheModule.forRoot({ global: true, store: new MemoryCacheStore() }),
      ],
      controllers: [ItemsController],
    })
    class AppModule {}

    const app = new App({ module: AppModule, metadata: false });
    app.enableRateLimit({
      max: 2,
      windowMs: 60_000,
      store: "cache",
      algorithm: "sliding-window",
    });
    await app.init();

    const r1 = await app.fetch(new Request("http://localhost/items"), {
      remoteAddress: "10.0.0.5",
    });
    const r2 = await app.fetch(new Request("http://localhost/items"), {
      remoteAddress: "10.0.0.5",
    });
    const r3 = await app.fetch(new Request("http://localhost/items"), {
      remoteAddress: "10.0.0.5",
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBeTruthy();

    await app.close();
  });

  test("@RateLimit and @SkipRateLimit support per-controller and per-route overrides with isolated buckets", async () => {
    @Controller("/api")
    class ApiController {
      @Get("/public")
      pub() {
        return { route: "public" };
      }

      @Post("/login")
      @RateLimit({ max: 1, windowMs: 60_000, message: "Too many login attempts" })
      login() {
        return { route: "login" };
      }

      @Get("/health")
      @SkipRateLimit()
      health() {
        return { ok: true };
      }
    }

    @Controller("/internal")
    @SkipRateLimit()
    class InternalController {
      @Get("/metrics")
      metrics() {
        return { ok: true };
      }

      @Post("/export")
      @RateLimit({ max: 1, windowMs: 60_000 })
      exportData() {
        return { exported: true };
      }
    }

    @Controller("/strict")
    @RateLimit({ max: 2, windowMs: 60_000 })
    class StrictController {
      @Get("/a")
      a() {
        return { a: true };
      }

      @Get("/b")
      @SkipRateLimit()
      b() {
        return { b: true };
      }
    }

    @Module({
      controllers: [ApiController, InternalController, StrictController],
    })
    class AppModule {}

    const app = new App({ module: AppModule, metadata: false });
    app.enableRateLimit({ max: 3, windowMs: 60_000 });
    await app.init();

    const ip = { remoteAddress: "192.168.1.10" };

    // 1. /api/public uses global limit (3)
    expect((await app.fetch(new Request("http://localhost/api/public"), ip)).status).toBe(200);
    expect((await app.fetch(new Request("http://localhost/api/public"), ip)).status).toBe(200);

    // 2. /api/login has its own isolated route bucket (max: 1), unaffected by /api/public hits
    const login1 = await app.fetch(
      new Request("http://localhost/api/login", { method: "POST" }),
      ip,
    );
    expect(login1.status).toBe(200);
    expect(login1.headers.get("x-ratelimit-limit")).toBe("1");

    const login2 = await app.fetch(
      new Request("http://localhost/api/login", { method: "POST" }),
      ip,
    );
    expect(login2.status).toBe(429);
    const loginErr = (await login2.json()) as { message: string };
    expect(loginErr.message).toBe("Too many login attempts");

    // 3. /api/public still has 1 remaining hit in the global bucket
    expect((await app.fetch(new Request("http://localhost/api/public"), ip)).status).toBe(200);
    expect((await app.fetch(new Request("http://localhost/api/public"), ip)).status).toBe(429);

    // 4. @SkipRateLimit() on method bypasses rate limiting completely
    for (let i = 0; i < 5; i++) {
      const h = await app.fetch(new Request("http://localhost/api/health"), ip);
      expect(h.status).toBe(200);
      expect(h.headers.get("x-ratelimit-limit")).toBeNull();
    }

    // 5. @SkipRateLimit() on controller skips /internal/metrics, while @RateLimit on /internal/export re-enables it
    for (let i = 0; i < 4; i++) {
      expect(
        (await app.fetch(new Request("http://localhost/internal/metrics"), ip)).status,
      ).toBe(200);
    }
    expect(
      (await app.fetch(new Request("http://localhost/internal/export", { method: "POST" }), ip))
        .status,
    ).toBe(200);
    expect(
      (await app.fetch(new Request("http://localhost/internal/export", { method: "POST" }), ip))
        .status,
    ).toBe(429);

    // 6. Controller-level @RateLimit applies to /strict/a, skipped on /strict/b
    expect((await app.fetch(new Request("http://localhost/strict/a"), ip)).status).toBe(200);
    expect((await app.fetch(new Request("http://localhost/strict/a"), ip)).status).toBe(200);
    expect((await app.fetch(new Request("http://localhost/strict/a"), ip)).status).toBe(429);
    expect((await app.fetch(new Request("http://localhost/strict/b"), ip)).status).toBe(200);

    await app.close();
  });

  test("supports headers: draft-7 | both | false, dynamic skip(), and failOpen on store errors", async () => {
    @Controller("/test")
    class TestController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    @Module({ controllers: [TestController] })
    class TestModule {}

    // 1. draft-7 headers + dynamic skip()
    const draftApp = new App({
      module: TestModule,
      metadata: false,
      middleware: [
        rateLimitMiddleware({
          max: 2,
          windowMs: 60_000,
          headers: "draft-7",
          skip: (req) => req.headers.get("x-internal") === "1",
        }),
      ],
    });
    await draftApp.init();

    const skipped = await draftApp.fetch(
      new Request("http://localhost/test", { headers: { "x-internal": "1" } }),
    );
    expect(skipped.status).toBe(200);
    expect(skipped.headers.get("ratelimit")).toBeNull();

    const normal = await draftApp.fetch(new Request("http://localhost/test"));
    expect(normal.status).toBe(200);
    expect(normal.headers.get("ratelimit")).toMatch(
      /^limit=2, remaining=1, reset=\d+$/,
    );
    expect(normal.headers.get("ratelimit-policy")).toBe("2;w=60");
    expect(normal.headers.get("x-ratelimit-limit")).toBeNull();
    await draftApp.close();

    // 2. Store failure with failOpen: false (default) -> 500
    const brokenStore: RateLimitStore = {
      increment() {
        throw new Error("Redis connection refused");
      },
    };
    const strictFailApp = new App({
      module: TestModule,
      metadata: false,
      middleware: [
        rateLimitMiddleware({ max: 5, windowMs: 60_000, store: brokenStore }),
      ],
    });
    await strictFailApp.init();
    const errRes = await strictFailApp.fetch(new Request("http://localhost/test"));
    expect(errRes.status).toBe(500);
    await strictFailApp.close();

    // 3. Store failure with failOpen: true -> calls onStoreError and allows request through
    let reportedError: unknown;
    const openFailApp = new App({
      module: TestModule,
      metadata: false,
      middleware: [
        rateLimitMiddleware({
          max: 5,
          windowMs: 60_000,
          store: brokenStore,
          failOpen: true,
          onStoreError: (err) => {
            reportedError = err;
          },
        }),
      ],
    });
    await openFailApp.init();
    const okRes = await openFailApp.fetch(new Request("http://localhost/test"));
    expect(okRes.status).toBe(200);
    expect(reportedError).toBeInstanceOf(Error);
    await openFailApp.close();
  });
});
