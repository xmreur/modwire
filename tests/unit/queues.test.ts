import { describe, expect, test } from "bun:test";
import {
  App,
  Controller,
  Get,
  Injectable,
  Module,
  Post,
  Test,
} from "../../src/index.ts";
import {
  getQueueToken,
  InjectQueue,
  MemoryQueueDriver,
  Queue,
  QueueModule,
  RedisQueueDriver,
  type Job,
  type QueueWorker,
  type RedisQueueClientLike,
} from "../../src/queues/index.ts";

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function createMockRedisClient(): RedisQueueClientLike {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const zsets = new Map<string, Map<string, number>>();

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };
  const getList = (k: string) => {
    let l = lists.get(k);
    if (!l) {
      l = [];
      lists.set(k, l);
    }
    return l;
  };
  const getSet = (k: string) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };
  const getZset = (k: string) => {
    let z = zsets.get(k);
    if (!z) {
      z = new Map();
      zsets.set(k, z);
    }
    return z;
  };

  return {
    async send(cmd: string, args: readonly string[]): Promise<unknown> {
      switch (cmd) {
        case "PING":
          return "PONG";
        case "SET":
          strings.set(args[0]!, args[1]!);
          return "OK";
        case "GET":
          return strings.get(args[0]!) ?? null;
        case "DEL": {
          let n = 0;
          for (const k of args) {
            if (
              strings.delete(k) ||
              lists.delete(k) ||
              zsets.delete(k) ||
              sets.delete(k) ||
              hashes.delete(k)
            ) {
              n++;
            }
          }
          return n;
        }
        case "HSET":
          getHash(args[0]!).set(args[1]!, args[2]!);
          return 1;
        case "HGET":
          return hashes.get(args[0]!)?.get(args[1]!) ?? null;
        case "HDEL": {
          const h = hashes.get(args[0]!);
          if (!h) return 0;
          let n = 0;
          for (const f of args.slice(1)) if (h.delete(f)) n++;
          return n;
        }
        case "RPUSH":
          getList(args[0]!).push(args[1]!);
          return getList(args[0]!).length;
        case "LPOP":
          return lists.get(args[0]!)?.shift() ?? null;
        case "LLEN":
          return lists.get(args[0]!)?.length ?? 0;
        case "LRANGE":
          return [...(lists.get(args[0]!) ?? [])];
        case "LREM": {
          const l = lists.get(args[0]!);
          if (!l) return 0;
          const target = args[2]!;
          let removed = 0;
          for (let i = l.length - 1; i >= 0; i--) {
            if (l[i] === target) {
              l.splice(i, 1);
              removed++;
            }
          }
          return removed;
        }
        case "SADD":
          getSet(args[0]!).add(args[1]!);
          return 1;
        case "SREM":
          return sets.get(args[0]!)?.delete(args[1]!) ? 1 : 0;
        case "SCARD":
          return sets.get(args[0]!)?.size ?? 0;
        case "ZADD":
          getZset(args[0]!).set(args[2]!, Number(args[1]!));
          return 1;
        case "ZREM":
          return zsets.get(args[0]!)?.delete(args[1]!) ? 1 : 0;
        case "ZCARD":
          return zsets.get(args[0]!)?.size ?? 0;
        case "ZRANGE":
          return [...(zsets.get(args[0]!)?.keys() ?? [])];
        case "ZRANGEBYSCORE": {
          const z = zsets.get(args[0]!);
          if (!z) return [];
          const max = Number(args[2]!);
          return [...z.entries()]
            .filter(([, score]) => score <= max)
            .sort((a, b) => a[1] - b[1])
            .map(([member]) => member);
        }
        default:
          throw new Error(`Unsupported mock Redis command: ${cmd}`);
      }
    },
  };
}

describe("Queues Module (modwire/queues)", () => {
  test("MemoryQueueDriver handles priority ordering, jobId deduplication, delayMs, pause/resume, drain, and bounded history", async () => {
    const driver = new MemoryQueueDriver({ maxHistory: 2 });

    // Priority ordering: lower number = higher priority
    await driver.enqueue("jobs", "low", { v: "low" }, { priority: 10 });
    await driver.enqueue("jobs", "high", { v: "high" }, { priority: 1 });
    await driver.enqueue("jobs", "mid", { v: "mid" }, { priority: 5 });

    const first = await driver.dequeue<{ v: string }>("jobs");
    const second = await driver.dequeue<{ v: string }>("jobs");
    const third = await driver.dequeue<{ v: string }>("jobs");
    expect(first?.data.v).toBe("high");
    expect(second?.data.v).toBe("mid");
    expect(third?.data.v).toBe("low");

    // Bounded history (maxHistory: 2)
    await driver.markCompleted("jobs", first!, "ok1");
    await driver.markCompleted("jobs", second!, "ok2");
    await driver.markCompleted("jobs", third!, "ok3");
    expect((await driver.counts("jobs")).completed).toBe(2);
    expect(await driver.getJob("jobs", first!.id)).toBeUndefined();

    // Deduplication via jobId
    const d1 = await driver.enqueue("jobs", "sync", { n: 1 }, { jobId: "sync-1" });
    const d2 = await driver.enqueue("jobs", "sync", { n: 2 }, { jobId: "sync-1" });
    expect(d2.id).toBe(d1.id);
    expect((await driver.counts("jobs")).waiting).toBe(1);

    // Pause / resume & drain
    await driver.pause("jobs");
    expect(await driver.isPaused("jobs")).toBe(true);
    expect(await driver.dequeue("jobs")).toBeUndefined();
    await driver.resume("jobs");
    await driver.drain("jobs");
    expect((await driver.counts("jobs")).waiting).toBe(0);

    // Delayed job promotion
    await driver.enqueue("jobs", "later", { delayed: true }, { delayMs: 25 });
    expect((await driver.counts("jobs")).delayed).toBe(1);
    expect(await driver.dequeue("jobs")).toBeUndefined();
    await waitFor(async () => (await driver.counts("jobs")).waiting === 1);
    const promoted = await driver.dequeue<{ delayed: boolean }>("jobs");
    expect(promoted?.data.delayed).toBe(true);

    driver.close();
  });

  test("QueueModule with DI QueueWorker processes jobs with concurrency, retries, backoff, timeouts, and graceful shutdown", async () => {
    const sent: string[] = [];
    const failedEvents: string[] = [];
    let flakyAttempts = 0;
    let activeNow = 0;
    let maxActive = 0;

    @Injectable()
    class MailerService {
      deliver(to: string) {
        sent.push(to);
      }
    }

    @Module({
      providers: [MailerService],
      exports: [MailerService],
    })
    class MailerModule {}

    interface EmailPayload {
      to: string;
      flaky?: boolean;
      slow?: boolean;
      alwaysFail?: boolean;
    }

    @Injectable()
    class EmailWorker implements QueueWorker<EmailPayload, string> {
      constructor(private readonly mailer: MailerService) {}

      async process(job: Job<EmailPayload, string>): Promise<string> {
        activeNow++;
        maxActive = Math.max(maxActive, activeNow);
        try {
          if (job.data.slow) {
            await new Promise((r) => setTimeout(r, 80));
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          if (job.data.alwaysFail) {
            throw new Error("permanent failure");
          }
          if (job.data.flaky) {
            flakyAttempts++;
            if (flakyAttempts < 2) {
              throw new Error("transient failure");
            }
          }
          this.mailer.deliver(job.data.to);
          return `sent:${job.data.to}`;
        } finally {
          activeNow--;
        }
      }

      onFailed(job: Job<EmailPayload, string>, error: Error): void {
        failedEvents.push(`${job.data.to}:${error.message}`);
      }
    }

    @Controller("/emails")
    class EmailsController {
      constructor(
        @InjectQueue("emails") private readonly queue: Queue<EmailPayload, string>,
      ) {}

      @Post("/send")
      async send() {
        const j1 = await this.queue.add("welcome", { to: "a@example.com" });
        const j2 = await this.queue.add("welcome", { to: "b@example.com" });
        const j3 = await this.queue.add("welcome", { to: "c@example.com" });
        const flaky = await this.queue.add(
          "flaky",
          { to: "flaky@example.com", flaky: true },
          { attempts: 3, backoff: { type: "fixed", delayMs: 10 } },
        );
        const timedOut = await this.queue.add(
          "timeout",
          { to: "slow@example.com", slow: true },
          { timeoutMs: 20 },
        );
        const permanent = await this.queue.add(
          "perm",
          { to: "fail@example.com", alwaysFail: true },
          { attempts: 2, backoff: { type: "exponential", delayMs: 5 } },
        );
        return {
          ids: [j1.id, j2.id, j3.id, flaky.id, timedOut.id, permanent.id],
          health: await this.queue.ping(),
        };
      }

      @Get("/counts")
      counts() {
        return this.queue.counts();
      }
    }

    @Module({
      imports: [
        QueueModule.forRoot({ global: true }),
        QueueModule.register({
          name: "emails",
          worker: EmailWorker,
          imports: [MailerModule],
          concurrency: 3,
        }),
      ],
      controllers: [EmailsController],
    })
    class AppModule {}

    const app = new App({ module: AppModule, metadata: false });
    await app.init();

    const res = await app.fetch(
      new Request("http://localhost/emails/send", { method: "POST" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ids: string[];
      health: { ok: boolean };
    };
    expect(body.health.ok).toBe(true);

    await waitFor(async () => {
      const c = (await (
        await app.fetch(new Request("http://localhost/emails/counts"))
      ).json()) as { completed: number; failed: number };
      return c.completed === 4 && c.failed === 2;
    });

    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(sent).toContain("a@example.com");
    expect(sent).toContain("b@example.com");
    expect(sent).toContain("c@example.com");
    expect(sent).toContain("flaky@example.com");
    expect(flakyAttempts).toBe(2);
    expect(failedEvents.some((e) => e.includes("slow@example.com:Job timed out"))).toBe(
      true,
    );
    expect(
      failedEvents.some((e) => e.includes("fail@example.com:permanent failure")),
    ).toBe(true);

    await app.close();
  });

  test("supports inline function worker, runWorkers: false producer-only mode, and Test.overrideProvider", async () => {
    const processed: string[] = [];

    @Controller("/tasks")
    class TasksController {
      constructor(
        @InjectQueue("tasks") private readonly queue: Queue<{ label: string }>,
      ) {}

      @Post("/")
      async enqueue() {
        const job = await this.queue.add("run", { label: "build" });
        return { id: job.id };
      }

      @Get("/counts")
      counts() {
        return this.queue.counts();
      }
    }

    // 1. Inline function worker with forRootAsync
    @Module({
      imports: [
        QueueModule.forRootAsync({
          global: true,
          useFactory: () => ({ defaultJobOptions: { attempts: 1 } }),
        }),
        QueueModule.register<{ label: string }>({
          name: "tasks",
          worker: (job) => {
            processed.push(job.data.label);
          },
        }),
      ],
      controllers: [TasksController],
    })
    class WorkerAppModule {}

    const workerApp = new App({ module: WorkerAppModule, metadata: false });
    await workerApp.init();
    await workerApp.fetch(
      new Request("http://localhost/tasks", { method: "POST" }),
    );
    await waitFor(() => processed.includes("build"));
    expect(processed).toEqual(["build"]);
    await workerApp.close();

    // 2. Producer-only mode (`runWorkers: false`) leaves jobs in waiting state
    @Module({
      imports: [
        QueueModule.forRoot({ global: true, runWorkers: false }),
        QueueModule.register<{ label: string }>({
          name: "tasks",
          worker: () => {
            throw new Error("Should not run in producer-only mode");
          },
        }),
      ],
      controllers: [TasksController],
    })
    class ProducerOnlyModule {}

    const producerApp = new App({ module: ProducerOnlyModule, metadata: false });
    await producerApp.init();
    await producerApp.fetch(
      new Request("http://localhost/tasks", { method: "POST" }),
    );
    await new Promise((r) => setTimeout(r, 30));
    const counts = (await (
      await producerApp.fetch(new Request("http://localhost/tasks/counts"))
    ).json()) as { waiting: number };
    expect(counts.waiting).toBe(1);
    await producerApp.close();

    // 3. Test.createTestingModule().overrideProvider(getQueueToken("tasks"))
    const fakeQueue = new Queue<{ label: string }>(
      "tasks",
      new MemoryQueueDriver(),
    );
    const testing = await Test.createTestingModule({
      imports: [ProducerOnlyModule],
    })
      .overrideProvider(getQueueToken("tasks"))
      .useValue(fakeQueue)
      .compile();

    const r = await testing.fetch(
      new Request("http://localhost/tasks", { method: "POST" }),
    );
    expect(r.status).toBe(200);
    expect((await fakeQueue.counts()).waiting).toBe(1);
    await testing.close();
  });

  test("RedisQueueDriver supports enqueue, delayed promotion, dequeue, retry, counts, pause/resume, and ping", async () => {
    const mockRedis = createMockRedisClient();
    const driver = new RedisQueueDriver(mockRedis, { keyPrefix: "test:q:" });

    expect(await driver.ping()).toBe(true);

    const job = await driver.enqueue("emails", "send", { to: "ada@example.com" });
    expect((await driver.counts("emails")).waiting).toBe(1);

    const dequeued = await driver.dequeue<{ to: string }>("emails");
    expect(dequeued?.id).toBe(job.id);
    expect(dequeued?.attemptsMade).toBe(1);
    expect((await driver.counts("emails")).active).toBe(1);

    // Retry with 0 delay puts back in waiting
    await driver.markFailed("emails", dequeued!, new Error("temp"), 0);
    expect((await driver.counts("emails")).waiting).toBe(1);

    const retryJob = await driver.dequeue<{ to: string }>("emails");
    expect(retryJob?.attemptsMade).toBe(2);
    await driver.markCompleted("emails", retryJob!, "delivered");
    expect((await driver.counts("emails")).completed).toBe(1);

    const stored = await driver.getJob<{ to: string }>("emails", job.id);
    expect(stored?.status).toBe("completed");
    expect(stored?.result).toBe("delivered");

    // Delayed job promotion on dequeue
    await driver.enqueue("emails", "delayed", { to: "later@example.com" }, { delayMs: 15 });
    expect((await driver.counts("emails")).delayed).toBe(1);
    await new Promise((r) => setTimeout(r, 25));
    const promoted = await driver.dequeue<{ to: string }>("emails");
    expect(promoted?.data.to).toBe("later@example.com");

    // Pause / resume
    await driver.pause("emails");
    expect(await driver.isPaused("emails")).toBe(true);
    await driver.enqueue("emails", "paused", { to: "hold@example.com" });
    expect(await driver.dequeue("emails")).toBeUndefined();
    await driver.resume("emails");
    expect((await driver.dequeue<{ to: string }>("emails"))?.data.to).toBe(
      "hold@example.com",
    );
  });
});
