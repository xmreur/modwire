import { describe, expect, test } from "bun:test";
import {
  App,
  Controller,
  Get,
  Injectable,
  Module,
  Test,
  UseMiddleware,
} from "../../src/index.ts";
import {
  CacheModule,
  CacheService,
  cacheMiddleware,
  getCacheToken,
  InjectCache,
  MemoryCacheStore,
  RedisCacheStore,
  type RedisClientLike,
} from "../../src/cache/index.ts";

describe("Caching Module (modwire/cache)", () => {
  test("MemoryCacheStore enforces LRU eviction, per-key TTL, batch ops, prefix clear, and optional clone", async () => {
    const store = new MemoryCacheStore({ maxEntries: 2 });

    store.set("a", { n: 1 });
    store.set("b", { n: 2 });
    // Access "a" so "b" becomes least-recently used
    expect(store.get<{ n: number }>("a")).toEqual({ n: 1 });

    // Adding "c" evicts "b", preserving "a"
    store.set("c", { n: 3 });
    expect(store.has("b")).toBe(false);
    expect(store.has("a")).toBe(true);
    expect(store.has("c")).toBe(true);

    // TTL expiration
    store.set("ephemeral", "soon-gone", 20);
    expect(store.get("ephemeral")).toBe("soon-gone");
    await new Promise((r) => setTimeout(r, 35));
    expect(store.get("ephemeral")).toBeUndefined();
    expect(store.has("ephemeral")).toBe(false);

    // Batch operations & prefix clear
    const batchStore = new MemoryCacheStore({ maxEntries: 10 });
    batchStore.mset([
      { key: "user:1", value: "Ada" },
      { key: "user:2", value: "Grace" },
      { key: "note:1", value: "Hello" },
    ]);
    expect(batchStore.mget(["user:1", "user:2", "missing"])).toEqual([
      "Ada",
      "Grace",
      undefined,
    ]);
    batchStore.clear("user:");
    expect(batchStore.has("user:1")).toBe(false);
    expect(batchStore.has("user:2")).toBe(false);
    expect(batchStore.has("note:1")).toBe(true);
    expect(batchStore.mdel(["note:1", "missing"])).toBe(1);
    expect(batchStore.size()).toBe(0);

    // Reference storage by default vs opt-in clone: true
    const refStore = new MemoryCacheStore();
    const original = { tags: ["a"] };
    refStore.set("obj", original);
    expect(refStore.get("obj")).toBe(original);

    const cloneStore = new MemoryCacheStore({ clone: true });
    cloneStore.set("obj", original);
    const copy = cloneStore.get<{ tags: string[] }>("obj");
    expect(copy).not.toBe(original);
    expect(copy).toEqual(original);
    copy?.tags.push("b");
    expect(cloneStore.get<{ tags: string[] }>("obj")).toEqual({ tags: ["a"] });
  });

  test("RedisCacheStore supports ioredis, node-redis, bun, and upstash dialects with SCAN clear & lifecycle", async () => {
    // 1. ioredis mock
    const ioData = new Map<string, string>();
    const ioCalls: string[] = [];
    const ioredisMock: RedisClientLike = {
      status: "wait",
      async connect() {
        ioCalls.push("connect");
      },
      async get(k: string) {
        return ioData.get(k) ?? null;
      },
      async set(k: string, v: string, mode?: string, ms?: number) {
        ioCalls.push(`set:${k}:${mode ?? ""}:${ms ?? ""}`);
        ioData.set(k, v);
        return "OK";
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) if (ioData.delete(k)) n++;
        return n;
      },
      async exists(k: string) {
        return ioData.has(k) ? 1 : 0;
      },
      async mget(...keys: string[]) {
        return keys.map((k) => ioData.get(k) ?? null);
      },
      async scan(_cursor: string, _match: string, pattern: string) {
        const prefix = pattern.replace(/\*$/, "");
        const matched = [...ioData.keys()].filter((k) => k.startsWith(prefix));
        return ["0", matched];
      },
      async ping() {
        return "PONG";
      },
      async quit() {
        ioCalls.push("quit");
      },
    };

    const ioStore = new RedisCacheStore(ioredisMock, { keyPrefix: "app:" });
    await ioStore.connect();
    await ioStore.set("k1", { ok: true }, 5000);
    expect(ioCalls).toContain("set:app:k1:PX:5000");
    expect(await ioStore.get<{ ok: boolean }>("k1")).toEqual({ ok: true });
    expect(await ioStore.has("k1")).toBe(true);
    expect(await ioStore.mget(["k1", "k2"])).toEqual([{ ok: true }, undefined]);
    expect(await ioStore.ping()).toBe(true);
    await ioStore.clear("k");
    expect(await ioStore.has("k1")).toBe(false);
    await ioStore.close();
    expect(ioCalls).toContain("connect");
    expect(ioCalls).toContain("quit");

    // 2. node-redis v4 mock (uses { PX } and mGet and object scan)
    const nodeData = new Map<string, string>();
    let lastNodeSetOpts: unknown;
    const nodeRedisMock: RedisClientLike = {
      isOpen: true,
      async get(k: string) {
        return nodeData.get(k) ?? null;
      },
      async set(k: string, v: string, opts?: unknown) {
        lastNodeSetOpts = opts;
        nodeData.set(k, v);
        return "OK";
      },
      async del(keys: string | string[]) {
        const list = Array.isArray(keys) ? keys : [keys];
        let n = 0;
        for (const k of list) if (nodeData.delete(k)) n++;
        return n;
      },
      async mGet(keys: readonly string[]) {
        return keys.map((k) => nodeData.get(k) ?? null);
      },
      async scan() {
        return { cursor: "0", keys: [...nodeData.keys()] };
      },
      async ping() {
        return "PONG";
      },
    };

    const nodeStore = new RedisCacheStore(nodeRedisMock);
    await nodeStore.set("a", 42, 1500);
    expect(lastNodeSetOpts).toEqual({ PX: 1500 });
    expect(await nodeStore.mget<number>(["a", "b"])).toEqual([42, undefined]);
    await nodeStore.clear();
    expect(nodeData.size).toBe(0);

    // 3. Bun.RedisClient mock (uses send("SET", [...]))
    const bunData = new Map<string, string>();
    const bunSent: [string, readonly string[]][] = [];
    const bunMock: RedisClientLike = {
      async get(k: string) {
        return bunData.get(k) ?? null;
      },
      async set(k: string, v: string) {
        bunData.set(k, v);
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) if (bunData.delete(k)) n++;
        return n;
      },
      async send(cmd: string, args: readonly string[]) {
        bunSent.push([cmd, args]);
        if (cmd === "SET" && args[0] && args[1]) {
          bunData.set(args[0], args[1]);
          return "OK";
        }
        if (cmd === "PING") return "PONG";
        if (cmd === "SCAN") return ["0", [...bunData.keys()]];
        return null;
      },
    };

    const bunStore = new RedisCacheStore(bunMock);
    await bunStore.set("x", "hello", 2500);
    expect(bunSent[0]).toEqual(["SET", ["x", '"hello"', "PX", "2500"]]);
    expect(await bunStore.ping()).toBe(true);

    // 4. Upstash mock (uses { px } and auto-deserialized get)
    const upstashData = new Map<string, unknown>();
    let lastUpstashOpts: unknown;
    const upstashMock: RedisClientLike = {
      async get(k: string) {
        return upstashData.get(k) ?? null;
      },
      async set(k: string, v: string, opts?: unknown) {
        lastUpstashOpts = opts;
        upstashData.set(k, JSON.parse(v));
        return "OK";
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) if (upstashData.delete(k)) n++;
        return n;
      },
      async ping() {
        return "PONG";
      },
    };

    const upstashStore = new RedisCacheStore(upstashMock);
    await upstashStore.set("u", { id: 1 }, 900);
    expect(lastUpstashOpts).toEqual({ px: 900 });
    expect(await upstashStore.get<{ id: number }>("u")).toEqual({ id: 1 });
  });

  test("CacheService.wrap() deduplicates concurrent misses (stampede protection) and handles ping() timeouts", async () => {
    const cache = new CacheService(new MemoryCacheStore(), { ttlMs: 10_000 });
    let calls = 0;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        cache.wrap("expensive", async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 15));
          return { computed: calls };
        }),
      ),
    );

    expect(calls).toBe(1);
    for (const r of results) {
      expect(r).toEqual({ computed: 1 });
    }

    // Subsequent call hits cache without invoking factory
    const hit = await cache.wrap("expensive", () => {
      calls++;
      return { computed: 999 };
    });
    expect(calls).toBe(1);
    expect(hit).toEqual({ computed: 1 });

    // Error in factory does not poison cache or leave stuck inFlight promise
    await expect(
      cache.wrap("failing", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await cache.has("failing")).toBe(false);
    expect(await cache.wrap("failing", () => "recovered")).toBe("recovered");

    // Slow store ping times out cleanly
    const slowStore = new MemoryCacheStore();
    slowStore.ping = () =>
      new Promise<boolean>((r) => setTimeout(() => r(true), 200)) as unknown as boolean;
    const slowCache = new CacheService(slowStore);
    const status = await slowCache.ping(20);
    expect(status.ok).toBe(false);
    expect(status.error).toContain("timed out");
  });

  test("CacheModule.forRoot, forRootAsync, named caches (@InjectCache), and Test.overrideProvider work seamlessly", async () => {
    @Injectable()
    class DemoService {
      constructor(
        private readonly defaultCache: CacheService,
        @InjectCache("local") private readonly localCache: CacheService,
      ) {}

      async run() {
        await this.defaultCache.set("k", "from-default");
        await this.localCache.set("k", "from-local");
        return {
          def: await this.defaultCache.get<string>("k"),
          loc: await this.localCache.get<string>("k"),
          health: await this.defaultCache.ping(),
        };
      }
    }

    @Controller("/demo")
    class DemoController {
      constructor(private readonly svc: DemoService) {}

      @Get("/")
      get() {
        return this.svc.run();
      }
    }

    @Module({
      imports: [
        CacheModule.forRootAsync({
          global: true,
          useFactory: () => ({ ttlMs: 30_000, keyPrefix: "def:" }),
        }),
        CacheModule.forRoot("local", { global: true, maxEntries: 50 }),
      ],
      controllers: [DemoController],
      providers: [DemoService],
    })
    class AppModule {}

    const app = new App({ module: AppModule, metadata: false });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/demo"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      def: string;
      loc: string;
      health: { ok: boolean };
    };
    expect(body.def).toBe("from-default");
    expect(body.loc).toBe("from-local");
    expect(body.health.ok).toBe(true);
    await app.close();

    // Testing override via getCacheToken("local")
    const fakeLocal = new CacheService(new MemoryCacheStore());
    fakeLocal.get = async <T>() => "mocked" as T;
    const testing = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getCacheToken("local"))
      .useValue(fakeLocal)
      .compile();

    const mockedRes = await testing.fetch(new Request("http://localhost/demo"));
    expect(mockedRes.status).toBe(200);
    expect(((await mockedRes.json()) as { loc: string }).loc).toBe("mocked");
    await testing.close();
  });

  test("cacheMiddleware caches GET responses (MISS -> HIT), skips Authorization/Cookie by default, and supports custom key(ctx)", async () => {
    let publicHits = 0;
    let privateHits = 0;

    @Controller("/articles")
    class ArticlesController {
      @Get("/")
      @UseMiddleware(cacheMiddleware({ ttlMs: 60_000 }))
      list() {
        publicHits++;
        return { count: publicHits };
      }

      @Get("/me")
      @UseMiddleware(
        cacheMiddleware({
          ttlMs: 60_000,
          key: (ctx) => `me:${ctx.headers.get("authorization") ?? "anon"}`,
        }),
      )
      me() {
        privateHits++;
        return { count: privateHits };
      }
    }

    @Module({
      imports: [CacheModule.forRoot({ global: true })],
      controllers: [ArticlesController],
    })
    class ArticlesModule {}

    const app = new App({ module: ArticlesModule, metadata: false });
    await app.init();

    // 1. Public GET: MISS then HIT
    const r1 = await app.fetch(new Request("http://localhost/articles"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-cache")).toBe("MISS");
    expect(await r1.json()).toEqual({ count: 1 });

    const r2 = await app.fetch(new Request("http://localhost/articles"));
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-cache")).toBe("HIT");
    expect(await r2.json()).toEqual({ count: 1 });
    expect(publicHits).toBe(1);

    // 2. Cache-Control: no-store bypasses cache
    const noStore = await app.fetch(
      new Request("http://localhost/articles", {
        headers: { "cache-control": "no-store" },
      }),
    );
    expect(noStore.headers.get("x-cache")).toBeNull();
    expect(await noStore.json()).toEqual({ count: 2 });

    // 3. Authorization header bypasses default cacheMiddleware to prevent user leaks
    const authed = await app.fetch(
      new Request("http://localhost/articles", {
        headers: { authorization: "Bearer secret" },
      }),
    );
    expect(authed.headers.get("x-cache")).toBeNull();
    expect(await authed.json()).toEqual({ count: 3 });

    // 4. Custom key(ctx) caches per user safely
    const u1a = await app.fetch(
      new Request("http://localhost/articles/me", {
        headers: { authorization: "Bearer user-1" },
      }),
    );
    expect(u1a.headers.get("x-cache")).toBe("MISS");
    expect(await u1a.json()).toEqual({ count: 1 });

    const u1b = await app.fetch(
      new Request("http://localhost/articles/me", {
        headers: { authorization: "Bearer user-1" },
      }),
    );
    expect(u1b.headers.get("x-cache")).toBe("HIT");
    expect(await u1b.json()).toEqual({ count: 1 });

    const u2 = await app.fetch(
      new Request("http://localhost/articles/me", {
        headers: { authorization: "Bearer user-2" },
      }),
    );
    expect(u2.headers.get("x-cache")).toBe("MISS");
    expect(await u2.json()).toEqual({ count: 2 });

    await app.close();
  });
});
