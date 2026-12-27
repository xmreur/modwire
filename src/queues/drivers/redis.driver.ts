import type {
  Job,
  JobOptions,
  QueueCounts,
  QueueDriver,
  QueueJobInput,
} from "../types.ts";

/**
 * Duck-typed Redis client contract compatible with:
 * - Bun native `Bun.RedisClient` (`send(command, args)`)
 * - `ioredis` (`call(command, ...args)` or native commands)
 * - `node-redis` (`sendCommand(args)`)
 * - Upstash HTTP Redis (native methods)
 */
export interface RedisQueueClientLike {
  send?(command: string, args: readonly string[]): Promise<unknown> | unknown;
  sendCommand?(args: readonly string[]): Promise<unknown> | unknown;
  call?(command: string, ...args: readonly string[]): Promise<unknown> | unknown;
  ping?(): Promise<unknown> | unknown;
  connect?(): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  close?(): Promise<unknown> | unknown;
  disconnect?(): Promise<unknown> | unknown;
  readonly isOpen?: boolean;
  readonly status?: string;
}

export interface RedisQueueDriverOptions {
  /** Key prefix for all Redis queue keys (default: `"modwire:queue:"`). */
  readonly keyPrefix?: string;
  /** Maximum completed + failed job IDs retained per queue (default: `1000`). */
  readonly maxHistory?: number;
}

const DEFAULT_PREFIX = "modwire:queue:";
const DEFAULT_MAX_HISTORY = 1000;

/**
 * Zero-dependency Redis `QueueDriver` backed by standard Redis Lists (`waiting`),
 * Sorted Sets (`delayed`), Sets (`active`), and Hashes (`jobs`).
 * Compatible with `Bun.RedisClient`, `ioredis`, and `node-redis` v4+.
 */
export class RedisQueueDriver implements QueueDriver {
  readonly client: RedisQueueClientLike;
  private readonly keyPrefix: string;
  private readonly maxHistory: number;
  private seq = 0;

  constructor(
    client: RedisQueueClientLike,
    options: RedisQueueDriverOptions = {},
  ) {
    this.client = client;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_PREFIX;
    const cap = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    this.maxHistory =
      Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_MAX_HISTORY;
  }

  private keys(queue: string) {
    const base = `${this.keyPrefix}${queue}`;
    return {
      waiting: `${base}:waiting`,
      delayed: `${base}:delayed`,
      active: `${base}:active`,
      completed: `${base}:completed`,
      failed: `${base}:failed`,
      jobs: `${base}:jobs`,
      paused: `${base}:paused`,
    };
  }

  private async exec(command: string, ...args: string[]): Promise<unknown> {
    if (typeof this.client.send === "function") {
      return await this.client.send(command, args);
    }
    if (typeof this.client.sendCommand === "function") {
      return await this.client.sendCommand([command, ...args]);
    }
    if (typeof this.client.call === "function") {
      return await this.client.call(command, ...args);
    }
    const lower = command.toLowerCase();
    const fn = (this.client as Record<string, unknown>)[lower];
    if (typeof fn === "function") {
      return await (fn as (...a: string[]) => unknown).apply(this.client, args);
    }
    throw new Error(
      `Redis client does not support command "${command}" (expected send(), sendCommand(), call(), or .${lower}())`,
    );
  }

  private async promoteDueDelayed(queue: string): Promise<void> {
    const k = this.keys(queue);
    const now = String(Date.now());
    const due = (await this.exec(
      "ZRANGEBYSCORE",
      k.delayed,
      "-inf",
      now,
      "LIMIT",
      "0",
      "50",
    )) as string[] | null;

    if (!Array.isArray(due) || due.length === 0) return;

    for (const id of due) {
      const removed = Number(await this.exec("ZREM", k.delayed, id));
      if (removed > 0) {
        const raw = (await this.exec("HGET", k.jobs, id)) as string | null;
        if (raw) {
          const job = JSON.parse(raw) as Job;
          job.status = "waiting";
          job.delayUntil = undefined;
          await this.exec("HSET", k.jobs, id, JSON.stringify(job));
          await this.exec("RPUSH", k.waiting, id);
        }
      }
    }
  }

  async enqueue<TPayload = unknown>(
    queue: string,
    name: string,
    data: TPayload,
    options: JobOptions = {},
  ): Promise<Job<TPayload>> {
    const k = this.keys(queue);
    const id =
      options.jobId ?? `${queue}:${Date.now()}-${++this.seq}`;

    if (options.jobId) {
      const existingRaw = (await this.exec("HGET", k.jobs, id)) as string | null;
      if (existingRaw) {
        const existing = JSON.parse(existingRaw) as Job<TPayload>;
        if (
          existing.status === "waiting" ||
          existing.status === "delayed" ||
          existing.status === "active"
        ) {
          return existing;
        }
      }
    }

    const delayMs = options.delayMs ?? 0;
    const job: Job<TPayload> = {
      id,
      queue,
      name,
      data,
      status: delayMs > 0 ? "delayed" : "waiting",
      attemptsMade: 0,
      maxAttempts: Math.max(1, Math.floor(options.attempts ?? 1)),
      priority: options.priority ?? 0,
      createdAt: Date.now(),
      ...(delayMs > 0 ? { delayUntil: Date.now() + delayMs } : {}),
      options,
    };

    await this.exec("HSET", k.jobs, id, JSON.stringify(job));
    if (delayMs > 0) {
      await this.exec("ZADD", k.delayed, String(job.delayUntil!), id);
    } else {
      await this.exec("RPUSH", k.waiting, id);
    }

    return job;
  }

  async enqueueBulk<TPayload = unknown>(
    queue: string,
    items: readonly QueueJobInput<TPayload>[],
  ): Promise<Job<TPayload>[]> {
    const results: Job<TPayload>[] = [];
    for (const item of items) {
      results.push(await this.enqueue(queue, item.name, item.data, item.options));
    }
    return results;
  }

  async getJob<TPayload = unknown>(
    queue: string,
    id: string,
  ): Promise<Job<TPayload> | undefined> {
    const k = this.keys(queue);
    const raw = (await this.exec("HGET", k.jobs, id)) as string | null;
    if (!raw) return undefined;
    return JSON.parse(raw) as Job<TPayload>;
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    const k = this.keys(queue);
    const removed = Number(await this.exec("HDEL", k.jobs, id));
    await this.exec("LREM", k.waiting, "0", id);
    await this.exec("ZREM", k.delayed, id);
    await this.exec("SREM", k.active, id);
    await this.exec("LREM", k.completed, "0", id);
    await this.exec("LREM", k.failed, "0", id);
    return removed > 0;
  }

  async counts(queue: string): Promise<QueueCounts> {
    const k = this.keys(queue);
    const [waiting, delayed, active, completed, failed] = await Promise.all([
      this.exec("LLEN", k.waiting),
      this.exec("ZCARD", k.delayed),
      this.exec("SCARD", k.active),
      this.exec("LLEN", k.completed),
      this.exec("LLEN", k.failed),
    ]);
    return {
      waiting: Number(waiting) || 0,
      delayed: Number(delayed) || 0,
      active: Number(active) || 0,
      completed: Number(completed) || 0,
      failed: Number(failed) || 0,
    };
  }

  async drain(queue: string): Promise<void> {
    const k = this.keys(queue);
    const waitingIds = (await this.exec("LRANGE", k.waiting, "0", "-1")) as
      | string[]
      | null;
    const delayedIds = (await this.exec("ZRANGE", k.delayed, "0", "-1")) as
      | string[]
      | null;
    const all = [...(waitingIds ?? []), ...(delayedIds ?? [])];
    if (all.length > 0) {
      await this.exec("HDEL", k.jobs, ...all);
    }
    await this.exec("DEL", k.waiting, k.delayed);
  }

  async pause(queue: string): Promise<void> {
    await this.exec("SET", this.keys(queue).paused, "1");
  }

  async resume(queue: string): Promise<void> {
    await this.exec("DEL", this.keys(queue).paused);
  }

  async isPaused(queue: string): Promise<boolean> {
    const val = await this.exec("GET", this.keys(queue).paused);
    return val === "1" || val === 1;
  }

  async dequeue<TPayload = unknown>(
    queue: string,
  ): Promise<Job<TPayload> | undefined> {
    if (await this.isPaused(queue)) return undefined;
    await this.promoteDueDelayed(queue);

    const k = this.keys(queue);
    const id = (await this.exec("LPOP", k.waiting)) as string | null;
    if (!id) return undefined;

    const raw = (await this.exec("HGET", k.jobs, id)) as string | null;
    if (!raw) return undefined;

    const job = JSON.parse(raw) as Job<TPayload>;
    job.status = "active";
    job.processedAt = Date.now();
    job.attemptsMade += 1;

    await this.exec("SADD", k.active, id);
    await this.exec("HSET", k.jobs, id, JSON.stringify(job));
    return job;
  }

  private async trimList(queueKey: string, jobsHashKey: string): Promise<void> {
    const len = Number(await this.exec("LLEN", queueKey)) || 0;
    const excess = len - this.maxHistory;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i++) {
      const oldest = (await this.exec("LPOP", queueKey)) as string | null;
      if (oldest) {
        await this.exec("HDEL", jobsHashKey, oldest);
      }
    }
  }

  async markCompleted<TPayload = unknown, TResult = unknown>(
    queue: string,
    job: Job<TPayload, TResult>,
    result: TResult,
  ): Promise<void> {
    const k = this.keys(queue);
    await this.exec("SREM", k.active, job.id);

    job.status = "completed";
    job.result = result;
    job.finishedAt = Date.now();

    if (job.options.removeOnComplete) {
      await this.exec("HDEL", k.jobs, job.id);
      return;
    }

    await this.exec("HSET", k.jobs, job.id, JSON.stringify(job));
    await this.exec("RPUSH", k.completed, job.id);
    await this.trimList(k.completed, k.jobs);
  }

  async markFailed<TPayload = unknown>(
    queue: string,
    job: Job<TPayload>,
    error: Error,
    retryDelayMs?: number,
  ): Promise<void> {
    const k = this.keys(queue);
    await this.exec("SREM", k.active, job.id);
    job.failedReason = error.message;

    if (retryDelayMs !== undefined) {
      if (retryDelayMs > 0) {
        job.status = "delayed";
        job.delayUntil = Date.now() + retryDelayMs;
        await this.exec("HSET", k.jobs, job.id, JSON.stringify(job));
        await this.exec("ZADD", k.delayed, String(job.delayUntil), job.id);
      } else {
        job.status = "waiting";
        job.delayUntil = undefined;
        await this.exec("HSET", k.jobs, job.id, JSON.stringify(job));
        await this.exec("RPUSH", k.waiting, job.id);
      }
      return;
    }

    job.status = "failed";
    job.finishedAt = Date.now();

    if (job.options.removeOnFail) {
      await this.exec("HDEL", k.jobs, job.id);
      return;
    }

    await this.exec("HSET", k.jobs, job.id, JSON.stringify(job));
    await this.exec("RPUSH", k.failed, job.id);
    await this.trimList(k.failed, k.jobs);
  }

  async connect(): Promise<void> {
    if (typeof this.client.connect !== "function") return;
    if (this.client.isOpen === true) return;
    if (
      this.client.status === "ready" ||
      this.client.status === "connecting" ||
      this.client.status === "connect"
    ) {
      return;
    }
    await this.client.connect();
  }

  async close(): Promise<void> {
    if (typeof this.client.quit === "function") {
      await this.client.quit();
    } else if (typeof this.client.close === "function") {
      await this.client.close();
    } else if (typeof this.client.disconnect === "function") {
      await this.client.disconnect();
    }
  }

  async ping(): Promise<boolean> {
    if (typeof this.client.ping === "function") {
      const res = await this.client.ping();
      return res === "PONG" || res === true || res === "OK";
    }
    const res = await this.exec("PING");
    return res === "PONG" || res === true;
  }
}
