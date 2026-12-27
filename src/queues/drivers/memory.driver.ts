import type {
  Job,
  JobOptions,
  QueueCounts,
  QueueDriver,
  QueueJobInput,
} from "../types.ts";

export interface MemoryQueueDriverOptions {
  /** Maximum completed + failed jobs retained per queue for inspection (default: `1000`). */
  readonly maxHistory?: number;
}

interface QueueBucket {
  readonly jobs: Map<string, Job<unknown, unknown>>;
  readonly waiting: string[];
  readonly delayed: Set<string>;
  readonly active: Set<string>;
  readonly completed: string[];
  readonly failed: string[];
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly listeners: Set<() => void>;
  paused: boolean;
}

const DEFAULT_MAX_HISTORY = 1000;

/**
 * In-process `QueueDriver` with priority ordering, delayed job promotion,
 * `jobId` deduplication, bounded completed/failed history, instant subscriber
 * wakeups, and leak-free timer cleanup on `close()`.
 */
export class MemoryQueueDriver implements QueueDriver {
  private readonly buckets = new Map<string, QueueBucket>();
  private readonly maxHistory: number;
  private seq = 0;

  constructor(options: MemoryQueueDriverOptions = {}) {
    const cap = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    this.maxHistory =
      Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_MAX_HISTORY;
  }

  private getBucket(queue: string): QueueBucket {
    let bucket = this.buckets.get(queue);
    if (!bucket) {
      bucket = {
        jobs: new Map(),
        waiting: [],
        delayed: new Set(),
        active: new Set(),
        completed: [],
        failed: [],
        timers: new Map(),
        listeners: new Set(),
        paused: false,
      };
      this.buckets.set(queue, bucket);
    }
    return bucket;
  }

  private notify(bucket: QueueBucket): void {
    if (bucket.paused) return;
    for (const listener of bucket.listeners) {
      listener();
    }
  }

  private insertWaiting(bucket: QueueBucket, job: Job<unknown, unknown>): void {
    job.status = "waiting";
    job.delayUntil = undefined;
    // Maintain ascending priority order (lower number = higher priority), FIFO within equal priority
    let idx = bucket.waiting.length;
    for (let i = 0; i < bucket.waiting.length; i++) {
      const existing = bucket.jobs.get(bucket.waiting[i]!);
      if (existing && job.priority < existing.priority) {
        idx = i;
        break;
      }
    }
    bucket.waiting.splice(idx, 0, job.id);
    this.notify(bucket);
  }

  private scheduleDelayed(
    bucket: QueueBucket,
    job: Job<unknown, unknown>,
    delayMs: number,
  ): void {
    const existingTimer = bucket.timers.get(job.id);
    if (existingTimer) clearTimeout(existingTimer);

    job.status = "delayed";
    job.delayUntil = Date.now() + delayMs;
    bucket.delayed.add(job.id);

    const timer = setTimeout(() => {
      bucket.timers.delete(job.id);
      if (!bucket.delayed.delete(job.id)) return;
      if (!bucket.jobs.has(job.id)) return;
      this.insertWaiting(bucket, job);
    }, delayMs);

    bucket.timers.set(job.id, timer);
  }

  private trimHistory(bucket: QueueBucket, list: string[]): void {
    while (list.length > this.maxHistory) {
      const oldestId = list.shift();
      if (oldestId !== undefined) {
        bucket.jobs.delete(oldestId);
      }
    }
  }

  async enqueue<TPayload = unknown>(
    queue: string,
    name: string,
    data: TPayload,
    options: JobOptions = {},
  ): Promise<Job<TPayload>> {
    const bucket = this.getBucket(queue);
    const id = options.jobId ?? `${queue}:${++this.seq}`;

    // Deduplicate if an unfinished job with the same custom jobId already exists
    if (options.jobId) {
      const existing = bucket.jobs.get(options.jobId);
      if (
        existing &&
        (existing.status === "waiting" ||
          existing.status === "delayed" ||
          existing.status === "active")
      ) {
        return existing as Job<TPayload>;
      }
    }

    const job: Job<TPayload> = {
      id,
      queue,
      name,
      data,
      status: "waiting",
      attemptsMade: 0,
      maxAttempts: Math.max(1, Math.floor(options.attempts ?? 1)),
      priority: options.priority ?? 0,
      createdAt: Date.now(),
      options,
    };

    bucket.jobs.set(id, job as Job<unknown, unknown>);

    const delayMs = options.delayMs ?? 0;
    if (delayMs > 0) {
      this.scheduleDelayed(bucket, job as Job<unknown, unknown>, delayMs);
    } else {
      this.insertWaiting(bucket, job as Job<unknown, unknown>);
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
    return this.buckets.get(queue)?.jobs.get(id) as Job<TPayload> | undefined;
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    const bucket = this.buckets.get(queue);
    if (!bucket || !bucket.jobs.has(id)) return false;

    const timer = bucket.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      bucket.timers.delete(id);
    }

    const waitIdx = bucket.waiting.indexOf(id);
    if (waitIdx !== -1) bucket.waiting.splice(waitIdx, 1);
    bucket.delayed.delete(id);
    bucket.active.delete(id);

    const compIdx = bucket.completed.indexOf(id);
    if (compIdx !== -1) bucket.completed.splice(compIdx, 1);
    const failIdx = bucket.failed.indexOf(id);
    if (failIdx !== -1) bucket.failed.splice(failIdx, 1);

    return bucket.jobs.delete(id);
  }

  async counts(queue: string): Promise<QueueCounts> {
    const bucket = this.buckets.get(queue);
    if (!bucket) {
      return { waiting: 0, delayed: 0, active: 0, completed: 0, failed: 0 };
    }
    return {
      waiting: bucket.waiting.length,
      delayed: bucket.delayed.size,
      active: bucket.active.size,
      completed: bucket.completed.length,
      failed: bucket.failed.length,
    };
  }

  async drain(queue: string): Promise<void> {
    const bucket = this.buckets.get(queue);
    if (!bucket) return;

    for (const id of bucket.waiting) {
      bucket.jobs.delete(id);
    }
    bucket.waiting.length = 0;

    for (const id of bucket.delayed) {
      const timer = bucket.timers.get(id);
      if (timer) clearTimeout(timer);
      bucket.timers.delete(id);
      bucket.jobs.delete(id);
    }
    bucket.delayed.clear();
  }

  async pause(queue: string): Promise<void> {
    this.getBucket(queue).paused = true;
  }

  async resume(queue: string): Promise<void> {
    const bucket = this.getBucket(queue);
    bucket.paused = false;
    if (bucket.waiting.length > 0) {
      this.notify(bucket);
    }
  }

  async isPaused(queue: string): Promise<boolean> {
    return this.buckets.get(queue)?.paused ?? false;
  }

  async dequeue<TPayload = unknown>(
    queue: string,
  ): Promise<Job<TPayload> | undefined> {
    const bucket = this.buckets.get(queue);
    if (!bucket || bucket.paused || bucket.waiting.length === 0) {
      return undefined;
    }

    const id = bucket.waiting.shift();
    if (!id) return undefined;

    const job = bucket.jobs.get(id);
    if (!job) return undefined;

    job.status = "active";
    job.processedAt = Date.now();
    job.attemptsMade += 1;
    bucket.active.add(id);

    return job as Job<TPayload>;
  }

  async markCompleted<TPayload = unknown, TResult = unknown>(
    queue: string,
    job: Job<TPayload, TResult>,
    result: TResult,
  ): Promise<void> {
    const bucket = this.buckets.get(queue);
    if (!bucket) return;

    bucket.active.delete(job.id);
    job.status = "completed";
    job.result = result;
    job.finishedAt = Date.now();

    if (job.options.removeOnComplete) {
      bucket.jobs.delete(job.id);
      return;
    }

    bucket.completed.push(job.id);
    this.trimHistory(bucket, bucket.completed);
  }

  async markFailed<TPayload = unknown>(
    queue: string,
    job: Job<TPayload>,
    error: Error,
    retryDelayMs?: number,
  ): Promise<void> {
    const bucket = this.buckets.get(queue);
    if (!bucket) return;

    bucket.active.delete(job.id);
    job.failedReason = error.message;

    if (retryDelayMs !== undefined) {
      if (retryDelayMs > 0) {
        this.scheduleDelayed(bucket, job as Job<unknown, unknown>, retryDelayMs);
      } else {
        this.insertWaiting(bucket, job as Job<unknown, unknown>);
      }
      return;
    }

    job.status = "failed";
    job.finishedAt = Date.now();

    if (job.options.removeOnFail) {
      bucket.jobs.delete(job.id);
      return;
    }

    bucket.failed.push(job.id);
    this.trimHistory(bucket, bucket.failed);
  }

  subscribe(queue: string, listener: () => void): () => void {
    const bucket = this.getBucket(queue);
    bucket.listeners.add(listener);
    return () => {
      bucket.listeners.delete(listener);
    };
  }

  ping(): boolean {
    return true;
  }

  close(): void {
    for (const bucket of this.buckets.values()) {
      for (const timer of bucket.timers.values()) {
        clearTimeout(timer);
      }
      bucket.timers.clear();
      bucket.listeners.clear();
    }
    this.buckets.clear();
  }
}
