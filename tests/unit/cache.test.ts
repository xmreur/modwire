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

  test("MemoryCacheStore and CacheService support incr, decr, ttl, expire, setIfAbsent, and getDel", async () => {
    const store = new MemoryCacheStore({ maxEntries: 10 });
    const cache = new CacheService(store, { keyPrefix: "app:" });

    // incr / decr on missing keys and existing counters
    expect(await cache.incr("hits")).toBe(1);
    expect(await cache.incr("hits", 4)).toBe(5);
    expect(await cache.decr("hits")).toBe(4);
    expect(await cache.decr("hits", 6)).toBe(-2);
    expect(await cache.get<number>("hits")).toBe(-2);
    expect(store.get<number>("app:hits")).toBe(-2);
    expect(await cache.ttl("hits")).toBe(-1);

    // decr on missing key starts from 0
    expect(await cache.decr("missing-counter", 3)).toBe(-3);

    // Fixed-window TTL on incr: sets TTL on creation without extending on subsequent hits
    expect(await cache.incr("rl:ip1", 1, 80)).toBe(1);
    const initialTtl = await cache.ttl("rl:ip1");
    expect(initialTtl).toBeDefined();
    expect(initialTtl!).toBeGreaterThan(0);
    expect(initialTtl!).toBeLessThanOrEqual(80);

    await new Promise((r) => setTimeout(r, 25));
    expect(await cache.incr("rl:ip1", 1, 500)).toBe(2);
    const afterTtl = await cache.ttl("rl:ip1");
    expect(afterTtl!).toBeLessThanOrEqual(initialTtl!);

    // expire() explicitly updates TTL, and ttlMs <= 0 deletes the key
    expect(await cache.expire("rl:ip1", 5000)).toBe(true);
    expect((await cache.ttl("rl:ip1"))!).toBeGreaterThan(1000);
    expect(await cache.expire("nonexistent", 1000)).toBe(false);
    expect(await cache.expire("rl:ip1", 0)).toBe(true);
    expect(await cache.ttl("rl:ip1")).toBeUndefined();
    expect(await cache.has("rl:ip1")).toBe(false);

    // Non-numeric value & non-integer delta validation
    await cache.set("str", "hello");
    await expect(cache.incr("str")).rejects.toThrow(TypeError);
    await expect(cache.incr("hits", 1.5)).rejects.toThrow(RangeError);
    await expect(cache.decr("hits", Number.NaN)).rejects.toThrow(RangeError);

    // setIfAbsent (SET NX)
    expect(await cache.setIfAbsent("lock:1", "owner-a", 30)).toBe(true);
    expect(await cache.setIfAbsent("lock:1", "owner-b", 30)).toBe(false);
    expect(await cache.get<string>("lock:1")).toBe("owner-a");
    await new Promise((r) => setTimeout(r, 45));
    expect(await cache.setIfAbsent("lock:1", "owner-b", 1000)).toBe(true);
    expect(await cache.get<string>("lock:1")).toBe("owner-b");

    // getDel (atomic read + delete)
    expect(await cache.getDel<string>("lock:1")).toBe("owner-b");
    expect(await cache.getDel<string>("lock:1")).toBeUndefined();
    expect(await cache.has("lock:1")).toBe(false);

    // Minimal custom CacheStore without optional atomic methods
    const bareMap = new Map<string, unknown>();
    const bareCache = new CacheService({
      get: <T>(k: string) => bareMap.get(k) as T | undefined,
      set: (k: string, v: unknown) => {
        bareMap.set(k, v);
      },
      del: (k: string) => bareMap.delete(k),
      has: (k: string) => bareMap.has(k),
    });
    await expect(bareCache.incr("k")).rejects.toThrow(/does not support incr/);
    await expect(bareCache.decr("k")).rejects.toThrow(/does not support decr/);
    await expect(bareCache.ttl("k")).rejects.toThrow(/does not support ttl/);
    await expect(bareCache.expire("k", 100)).rejects.toThrow(/does not support expire/);
    await expect(bareCache.setIfAbsent("k", 1)).rejects.toThrow(
      /does not support setIfAbsent/,
    );
    await bareCache.set("nonce", "abc");
    expect(await bareCache.getDel<string>("nonce")).toBe("abc");
    expect(await bareCache.has("nonce")).toBe(false);
  });

  test("RedisCacheStore supports atomic incr, decr, ttl, expire, setIfAbsent, getDel across dialects and preserves TClient type", async () => {
    // 1. ioredis dialect + custom typed client method preserved via generic TClient
    const ioData = new Map<string, string>();
    const ioTtl = new Map<string, number>();
    const ioCalls: string[] = [];
    interface CustomIoRedis extends RedisClientLike {
      readonly status: string;
      hgetall(key: string): Promise<Record<string, string>>;
    }
    const ioredisClient: CustomIoRedis = {
      status: "ready",
      async get(k: string) {
        return ioData.get(k) ?? null;
      },
      async set(k: string, v: string, ...args: unknown[]) {
        ioCalls.push(`set:${k}:${args.join(":")}`);
        if (args.includes("NX") && ioData.has(k)) return null;
        ioData.set(k, v);
        const pxIdx = args.indexOf("PX");
        if (pxIdx !== -1) ioTtl.set(k, Number(args[pxIdx + 1]));
        return "OK";
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) {
          ioTtl.delete(k);
          if (ioData.delete(k)) n++;
        }
        return n;
      },
      async incrby(k: string, by: number) {
        const next = Number(ioData.get(k) ?? 0) + by;
        ioData.set(k, String(next));
        return next;
      },
      async decrby(k: string, by: number) {
        const next = Number(ioData.get(k) ?? 0) - by;
        ioData.set(k, String(next));
        return next;
      },
      async pttl(k: string) {
        if (!ioData.has(k)) return -2;
        return ioTtl.get(k) ?? -1;
      },
      async pexpire(k: string, ms: number) {
        if (!ioData.has(k)) return 0;
        ioTtl.set(k, ms);
        return 1;
      },
      async getdel(k: string) {
        const val = ioData.get(k) ?? null;
        ioData.delete(k);
        ioTtl.delete(k);
        return val;
      },
      async hgetall(key: string) {
        return { key };
      },
    };

    const ioStore = new RedisCacheStore(ioredisClient, { keyPrefix: "p:" });
    const ioCache = new CacheService(ioStore);
    // Generic TClient preserves native methods on cache.store.client without casting
    expect(await ioCache.store.client.hgetall("profile:1")).toEqual({
      key: "profile:1",
    });

    expect(await ioCache.incr("views", 1, 5000)).toBe(1);
    expect(await ioCache.ttl("views")).toBe(5000);
    // Subsequent increment does not overwrite existing TTL
    expect(await ioCache.incr("views", 2, 9999)).toBe(3);
    expect(await ioCache.ttl("views")).toBe(5000);
    expect(await ioCache.decr("views", 1)).toBe(2);
    expect(await ioCache.expire("views", 10_000)).toBe(true);
    expect(await ioCache.ttl("views")).toBe(10_000);
    expect(await ioCache.ttl("missing")).toBeUndefined();

    expect(await ioCache.setIfAbsent("once", { id: 1 }, 3000)).toBe(true);
    expect(await ioCache.setIfAbsent("once", { id: 2 }, 3000)).toBe(false);
    expect(ioCalls).toContain("set:p:once:PX:3000:NX");
    expect(await ioCache.getDel<{ id: number }>("once")).toEqual({ id: 1 });
    expect(await ioCache.getDel<{ id: number }>("once")).toBeUndefined();

    // 2. node-redis v4 dialect (camelCase incrBy / decrBy / pTTL / pExpire / getDel / { NX, PX })
    const nodeData = new Map<string, string>();
    const nodeTtl = new Map<string, number>();
    let lastNodeOpts: unknown;
    const nodeClient: RedisClientLike = {
      isOpen: true,
      async get(k: string) {
        return nodeData.get(k) ?? null;
      },
      async set(k: string, v: string, opts?: { NX?: boolean; PX?: number }) {
        lastNodeOpts = opts;
        if (opts?.NX && nodeData.has(k)) return null;
        nodeData.set(k, v);
        if (opts?.PX) nodeTtl.set(k, opts.PX);
        return "OK";
      },
      async del(keys: string | string[]) {
        const list = Array.isArray(keys) ? keys : [keys];
        let n = 0;
        for (const k of list) {
          nodeTtl.delete(k);
          if (nodeData.delete(k)) n++;
        }
        return n;
      },
      async incrBy(k: string, by: number) {
        const next = Number(nodeData.get(k) ?? 0) + by;
        nodeData.set(k, String(next));
        return next;
      },
      async decrBy(k: string, by: number) {
        const next = Number(nodeData.get(k) ?? 0) - by;
        nodeData.set(k, String(next));
        return next;
      },
      async pTTL(k: string) {
        if (!nodeData.has(k)) return -2;
        return nodeTtl.get(k) ?? -1;
      },
      async pExpire(k: string, ms: number) {
        if (!nodeData.has(k)) return false;
        nodeTtl.set(k, ms);
        return true;
      },
      async getDel(k: string) {
        const v = nodeData.get(k) ?? null;
        nodeData.delete(k);
        return v;
      },
    };
    const nodeStore = new RedisCacheStore(nodeClient);
    expect(await nodeStore.incr("c", 5, 2000)).toBe(5);
    expect(await nodeStore.decr("c", 2)).toBe(3);
    expect(await nodeStore.ttl("c")).toBe(2000);
    expect(await nodeStore.expire("c", 4000)).toBe(true);
    expect(await nodeStore.ttl("c")).toBe(4000);
    expect(await nodeStore.setIfAbsent("k", "v", 1500)).toBe(true);
    expect(lastNodeOpts).toEqual({ NX: true, PX: 1500 });
    expect(await nodeStore.setIfAbsent("k", "v2", 1500)).toBe(false);
    expect(await nodeStore.getDel<string>("k")).toBe("v");

    // 3. Bun.RedisClient dialect (send("INCRBY" | "DECRBY" | "PTTL" | "PEXPIRE" | "SET ... NX" | "GETDEL"))
    const bunData = new Map<string, string>();
    const bunTtl = new Map<string, number>();
    const bunSent: [string, readonly string[]][] = [];
    const bunClient: RedisClientLike = {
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
        const key = args[0] ?? "";
        if (cmd === "INCRBY") {
          const next = Number(bunData.get(key) ?? 0) + Number(args[1]);
          bunData.set(key, String(next));
          return next;
        }
        if (cmd === "DECRBY") {
          const next = Number(bunData.get(key) ?? 0) - Number(args[1]);
          bunData.set(key, String(next));
          return next;
        }
        if (cmd === "PEXPIRE") {
          if (!bunData.has(key)) return 0;
          bunTtl.set(key, Number(args[1]));
          return 1;
        }
        if (cmd === "PTTL") {
          if (!bunData.has(key)) return -2;
          return bunTtl.get(key) ?? -1;
        }
        if (cmd === "SET") {
          if (args.includes("NX") && bunData.has(key)) return null;
          bunData.set(key, args[1] ?? "");
          return "OK";
        }
        if (cmd === "GETDEL") {
          const val = bunData.get(key) ?? null;
          bunData.delete(key);
          return val;
        }
        return null;
      },
    };
    const bunStore = new RedisCacheStore(bunClient);
    expect(await bunStore.incr("n", 2, 3000)).toBe(2);
    expect(await bunStore.decr("n", 1)).toBe(1);
    expect(await bunStore.ttl("n")).toBe(3000);
    expect(await bunStore.setIfAbsent("nx", 42, 1000)).toBe(true);
    expect(await bunStore.setIfAbsent("nx", 99, 1000)).toBe(false);
    expect(await bunStore.getDel<number>("nx")).toBe(42);
    expect(bunSent).toContainEqual(["INCRBY", ["n", "2"]]);
    expect(bunSent).toContainEqual(["PEXPIRE", ["n", "3000"]]);
    expect(bunSent).toContainEqual(["DECRBY", ["n", "1"]]);
    expect(bunSent).toContainEqual(["PTTL", ["n"]]);
    expect(bunSent).toContainEqual(["SET", ["nx", "42", "PX", "1000", "NX"]]);
    expect(bunSent).toContainEqual(["GETDEL", ["nx"]]);

    // 4. Upstash dialect ({ nx, px })
    const upData = new Map<string, unknown>();
    let lastUpOpts: unknown;
    const upClient: RedisClientLike = {
      async get(k: string) {
        return upData.get(k) ?? null;
      },
      async set(k: string, v: string, opts?: { nx?: boolean; px?: number }) {
        lastUpOpts = opts;
        if (opts?.nx && upData.has(k)) return null;
        upData.set(k, JSON.parse(v));
        return "OK";
      },
      async del(...keys: string[]) {
        let n = 0;
        for (const k of keys) if (upData.delete(k)) n++;
        return n;
      },
      async incrby(k: string, by: number) {
        const next = Number(upData.get(k) ?? 0) + by;
        upData.set(k, next);
        return next;
      },
      async decrby(k: string, by: number) {
        const next = Number(upData.get(k) ?? 0) - by;
        upData.set(k, next);
        return next;
      },
      async pttl(k: string) {
        return upData.has(k) ? -1 : -2;
      },
    };
    const upStore = new RedisCacheStore(upClient);
    expect(await upStore.incr("u", 3)).toBe(3);
    expect(await upStore.decr("u", 1)).toBe(2);
    expect(await upStore.ttl("u")).toBe(-1);
    expect(await upStore.setIfAbsent("u2", { ok: true }, 750)).toBe(true);
    expect(lastUpOpts).toEqual({ nx: true, px: 750 });
    expect(await upStore.getDel<{ ok: boolean }>("u2")).toEqual({ ok: true });
  });
});
