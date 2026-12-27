import { describe, expect, test } from "bun:test";
import {
  App,
  Controller,
  Injectable,
  Module,
  Post,
  Test,
} from "../../src/index.ts";
import {
  EventBus,
  EventsModule,
  matchEventPattern,
  OnEvent,
  RedisEventTransport,
  type EventMeta,
  type RedisPubSubClientLike,
} from "../../src/events/index.ts";

interface AppEvents {
  "user.created": { id: string; email: string };
  "user.deleted": { id: string };
  "order.item.added": { orderId: string; sku: string };
}

describe("Events Module (modwire/events)", () => {
  test("EventBus supports typed emit, emitSync, once, wildcards, waitFor, and error strategies", async () => {
    expect(matchEventPattern("user.*", "user.created", true)).toBe(true);
    expect(matchEventPattern("user.*", "user.a.b", true)).toBe(false);
    expect(matchEventPattern("order.**", "order.item.added", true)).toBe(true);
    expect(matchEventPattern("*", "anything.here", true)).toBe(true);

    const seen: string[] = [];
    const caught: string[] = [];
    const bus = new EventBus<AppEvents>({
      onError: (err, meta) => {
        caught.push(`${meta.event}:${err.message}`);
      },
    });
    await bus.onModuleInit();

    const unsub = bus.on("user.created", (payload, meta) => {
      seen.push(`exact:${payload.email}:${meta.source}`);
    });
    bus.once("user.created", (payload) => {
      seen.push(`once:${payload.id}`);
    });
    bus.on("user.*", (_payload, meta) => {
      seen.push(`wild:${meta.event}`);
    });

    // waitFor with filter
    const waitPromise = bus.waitFor("user.created", {
      timeoutMs: 1000,
      filter: (p) => p.id === "u2",
    });

    await bus.emit("user.created", { id: "u1", email: "ada@example.com" });
    await bus.emit("user.created", { id: "u2", email: "grace@example.com" });

    expect(await waitPromise).toEqual({ id: "u2", email: "grace@example.com" });
    expect(seen).toEqual([
      "exact:ada@example.com:local",
      "once:u1",
      "wild:user.created",
      "exact:grace@example.com:local",
      "wild:user.created",
    ]);

    unsub();
    expect(bus.listenerCount("user.created")).toBe(0);

    // Error strategy: "throw" on emit(), isolated on emitSync()
    bus.on("user.deleted", () => {
      throw new Error("boom");
    });

    await expect(bus.emit("user.deleted", { id: "u1" })).rejects.toThrow("boom");
    expect(caught).toContain("user.deleted:boom");

    bus.emitSync("user.deleted", { id: "u2" });
    await new Promise((r) => setTimeout(r, 20));
    expect(caught.length).toBe(2);

    // Health check
    expect((await bus.ping()).ok).toBe(true);
    await bus.onModuleDestroy();
  });

  test("EventsModule.forRoot, forRootAsync, register(), @OnEvent DI listeners, and Test.overrideProvider", async () => {
    const auditLog: string[] = [];

    @Injectable()
    class AuditService {
      record(entry: string) {
        auditLog.push(entry);
      }
    }

    @Module({
      providers: [AuditService],
      exports: [AuditService],
    })
    class AuditModule {}

    @Injectable()
    class UserAuditListener {
      constructor(private readonly audit: AuditService) {}

      @OnEvent("user.created")
      onUserCreated(payload: AppEvents["user.created"], meta: EventMeta) {
        this.audit.record(`${meta.event}:${payload.email}`);
      }

      @OnEvent("order.**")
      onAnyOrder(payload: { orderId: string }, meta: EventMeta) {
        this.audit.record(`${meta.event}:${payload.orderId}`);
      }
    }

    @Injectable()
    class FeatureListener {
      @OnEvent("user.created", { once: true })
      onFirstUser(payload: AppEvents["user.created"]) {
        auditLog.push(`first:${payload.id}`);
      }
    }

    @Controller("/users")
    class UsersController {
      constructor(private readonly events: EventBus<AppEvents>) {}

      @Post("/")
      async create() {
        await this.events.emit("user.created", {
          id: "1",
          email: "ada@example.com",
        });
        await this.events.emit("order.item.added", {
          orderId: "ord_1",
          sku: "BOOK",
        });
        return { ok: true };
      }
    }

    @Module({
      imports: [
        EventsModule.forRoot({
          global: true,
          listeners: [UserAuditListener],
          imports: [AuditModule],
        }),
        EventsModule.register({
          listeners: [FeatureListener],
        }),
      ],
      controllers: [UsersController],
    })
    class AppModule {}

    const app = new App({ module: AppModule, metadata: false });
    await app.init();

    const res = await app.fetch(
      new Request("http://localhost/users", { method: "POST" }),
    );
    expect(res.status).toBe(200);
    expect(auditLog).toEqual([
      "user.created:ada@example.com",
      "first:1",
      "order.item.added:ord_1",
    ]);

    // Second call should NOT trigger `once: true` FeatureListener again
    await app.fetch(new Request("http://localhost/users", { method: "POST" }));
    expect(auditLog.filter((e) => e === "first:1").length).toBe(1);

    await app.close();

    // Testing override via Test.createTestingModule().overrideProvider(EventBus)
    const emitted: string[] = [];
    const fakeBus = new EventBus<AppEvents>();
    fakeBus.on("*", (_p, meta) => {
      emitted.push(meta.event);
    });

    const testing = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EventBus)
      .useValue(fakeBus)
      .compile();

    const testRes = await testing.fetch(
      new Request("http://localhost/users", { method: "POST" }),
    );
    expect(testRes.status).toBe(200);
    expect(emitted).toEqual(["user.created", "order.item.added"]);
    await testing.close();
  });

  test("RedisEventTransport delivers cross-node events via pub/sub and skips own originId to prevent loops", async () => {
    // Shared in-memory Redis pub/sub broker connecting two nodes
    const patternHandlers: Array<(pattern: string, channel: string, msg: string) => void> = [];

    function createPubSubPair(): {
      pub: RedisPubSubClientLike;
      sub: RedisPubSubClientLike;
    } {
      const listeners: Array<(pattern: string, channel: string, msg: string) => void> = [];
      const pub: RedisPubSubClientLike = {
        status: "ready",
        async publish(channel: string, message: string) {
          for (const h of patternHandlers) {
            h("app:*", channel, message);
          }
          return 1;
        },
        async ping() {
          return "PONG";
        },
        async quit() {},
      };
      const sub: RedisPubSubClientLike = {
        status: "ready",
        on(event: string, listener: (p: string, c: string, m: string) => void) {
          if (event === "pmessage") {
            listeners.push(listener);
            patternHandlers.push(listener);
          }
        },
        off(event: string, listener: (p: string, c: string, m: string) => void) {
          if (event === "pmessage") {
            const idx = patternHandlers.indexOf(listener);
            if (idx !== -1) patternHandlers.splice(idx, 1);
          }
        },
        async psubscribe() {},
        async punsubscribe() {},
        async quit() {},
      };
      return { pub, sub };
    }

    const pairA = createPubSubPair();
    const pairB = createPubSubPair();

    const transportA = new RedisEventTransport({
      publisher: pairA.pub,
      subscriber: pairA.sub,
      channelPrefix: "app:",
      originId: "node-a",
    });
    const transportB = new RedisEventTransport({
      publisher: pairB.pub,
      subscriber: pairB.sub,
      channelPrefix: "app:",
      originId: "node-b",
    });

    const busA = new EventBus<AppEvents>({ transport: transportA });
    const busB = new EventBus<AppEvents>({ transport: transportB });
    await busA.onModuleInit();
    await busB.onModuleInit();

    const receivedA: string[] = [];
    const receivedB: string[] = [];

    busA.on("user.created", (p, meta) => {
      receivedA.push(`${meta.source}:${p.id}`);
    });
    busB.on("user.created", (p, meta) => {
      receivedB.push(`${meta.source}:${p.id}`);
    });

    await busA.emit("user.created", { id: "u42", email: "ada@example.com" });
    await new Promise((r) => setTimeout(r, 15));

    // Node A gets only local delivery (no duplicate from Redis); Node B gets remote delivery!
    expect(receivedA).toEqual(["local:u42"]);
    expect(receivedB).toEqual(["remote:u42"]);
    expect((await busA.ping()).ok).toBe(true);

    await busA.onModuleDestroy();
    await busB.onModuleDestroy();
  });
});
