# Background Queues & Workers (`modwire/queues`)

`modwire/queues` provides a zero-dependency, runtime-portable background job queue and worker system with a built-in **in-memory driver** (priority queue, delayed jobs, retries/backoff, concurrency, graceful shutdown) and a zero-dependency **Redis driver** compatible with Bun `RedisClient`, `ioredis`, and `node-redis`.

---

## Quick Start

1. Register `QueueModule.forRoot()` once in `AppModule` (defaults to `MemoryQueueDriver`).
2. Register named queues (with an optional DI `QueueWorker` class or inline function) via `QueueModule.register(...)`.
3. Inject `@InjectQueue("emails")` anywhere to enqueue jobs.

```ts
import { Controller, Injectable, Module, Post } from "modwire";
import {
  InjectQueue,
  QueueModule,
  type Job,
  type Queue,
  type QueueWorker,
} from "modwire/queues";

export interface SendEmailJob {
  to: string;
  subject: string;
}

@Injectable()
export class EmailWorker implements QueueWorker<SendEmailJob> {
  constructor(private readonly mailer: MailerService) {}

  async process(job: Job<SendEmailJob>): Promise<void> {
    await this.mailer.send(job.data.to, job.data.subject);
  }

  onFailed(job: Job<SendEmailJob>, error: Error): void {
    console.error(`Job ${job.id} failed:`, error.message);
  }
}

@Controller("/emails")
export class EmailsController {
  constructor(
    @InjectQueue("emails") private readonly emailQueue: Queue<SendEmailJob>,
  ) {}

  @Post("/welcome")
  async welcome() {
    const job = await this.emailQueue.add(
      "welcome",
      { to: "ada@example.com", subject: "Welcome!" },
      { delayMs: 5_000, jobId: "welcome:ada@example.com" },
    );
    return { jobId: job.id };
  }
}

@Module({
  imports: [
    QueueModule.forRoot({
      global: true,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delayMs: 1_000 },
      },
    }),
    QueueModule.register({
      name: "emails",
      worker: EmailWorker,
      imports: [MailerModule], // dependencies needed by EmailWorker (global modules work automatically)
      concurrency: 5,
    }),
  ],
  controllers: [EmailsController],
})
export class AppModule {}
```

For simple queues that don't need DI, you can pass an inline function as `worker`:

```ts
QueueModule.register<{ userId: string }>({
  name: "audit",
  worker: async (job) => {
    console.log("Audited user:", job.data.userId);
  },
})
```

---

## Using Redis (`RedisQueueDriver`)

`RedisQueueDriver` has **zero third-party runtime dependencies** — pass any compatible Redis client (`Bun.RedisClient`, `ioredis`, or `node-redis` v4+):

```ts
import { RedisClient } from "bun"; // or ioredis / redis
import { QueueModule, RedisQueueDriver } from "modwire/queues";

QueueModule.forRoot({
  global: true,
  driver: new RedisQueueDriver(new RedisClient(process.env.REDIS_URL), {
    keyPrefix: "myapp:queue:",
  }),
  retry: { attempts: 3, delayMs: 500 },
});
```

Or configure asynchronously from `ConfigService`:

```ts
QueueModule.forRootAsync({
  global: true,
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    driver: new RedisQueueDriver(new RedisClient(config.get("REDIS_URL"))),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delayMs: 1_000 },
    },
  }),
});
```

---

## Producer-Only API Servers vs. Dedicated Worker Processes

Set `runWorkers: false` on API servers that should only enqueue jobs, and `runWorkers: true` (default) on worker processes:

```ts
QueueModule.forRoot({
  global: true,
  driver: new RedisQueueDriver(redis),
  runWorkers: process.env.ENABLE_WORKERS !== "false",
  shutdownTimeoutMs: 15_000, // wait up to 15s for in-flight jobs on app.close()
});
```

---

## Job Options (`JobOptions`)

| Option | Default | Description |
| --- | --- | --- |
| `jobId` | auto-generated | Custom ID for deduplication (returns existing unfinished job if present) |
| `delayMs` | `0` | Delay in ms before the job becomes eligible for execution |
| `attempts` | `1` | Total attempts including initial run |
| `backoff` | — | `{ type: "fixed" \| "exponential", delayMs }` between retries |
| `priority` | `0` | Lower number = higher priority (`MemoryQueueDriver`) |
| `timeoutMs` | — | Per-attempt execution timeout in ms |
| `removeOnComplete` | `false` | Delete job record immediately on completion |
| `removeOnFail` | `false` | Delete job record immediately after exhausting retries |

---

## `Queue<TPayload>` API

| Method | Description |
| --- | --- |
| `add(name, data, options?)` | Enqueue a single job |
| `addBulk(items)` | Enqueue multiple jobs |
| `getJob(id)` | Inspect a job's current status, attempts, result, or failure reason |
| `removeJob(id)` | Remove a job by ID |
| `counts()` | Return `{ waiting, delayed, active, completed, failed }` |
| `pause()` / `resume()` / `isPaused()` | Pause or resume job consumption |
| `drain()` | Remove all waiting and delayed jobs |
| `ping(timeoutMs?)` | Timed health check returning `{ ok, latencyMs, error? }` |

---

## Testing

Swap any queue in tests using `Test.createTestingModule().overrideProvider(getQueueToken(name))`:

```ts
import { Test } from "modwire";
import { getQueueToken, MemoryQueueDriver, Queue } from "modwire/queues";

const fakeQueue = new Queue("emails", new MemoryQueueDriver());

const testing = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(getQueueToken("emails"))
  .useValue(fakeQueue)
  .compile();
```
