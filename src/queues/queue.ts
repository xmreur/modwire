import type {
  Job,
  JobOptions,
  QueueCounts,
  QueueDriver,
  QueueHealthStatus,
  QueueJobInput,
} from "./types.ts";

const DEFAULT_PING_TIMEOUT_MS = 5000;

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Queue health check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Typed producer handle for a named Modwire queue (`@InjectQueue("emails")`).
 */
export class Queue<TPayload = unknown, TResult = unknown> {
  readonly name: string;
  readonly driver: QueueDriver;
  private readonly defaultJobOptions: JobOptions;

  constructor(
    name: string,
    driver: QueueDriver,
    defaultJobOptions: JobOptions = {},
  ) {
    this.name = name;
    this.driver = driver;
    this.defaultJobOptions = defaultJobOptions;
  }

  private mergeOptions(options?: JobOptions): JobOptions {
    if (!options) return this.defaultJobOptions;
    return {
      ...this.defaultJobOptions,
      ...options,
    };
  }

  add(
    jobName: string,
    data: TPayload,
    options?: JobOptions,
  ): Promise<Job<TPayload, TResult>> {
    return this.driver.enqueue<TPayload>(
      this.name,
      jobName,
      data,
      this.mergeOptions(options),
    ) as Promise<Job<TPayload, TResult>>;
  }

  addBulk(
    items: readonly QueueJobInput<TPayload>[],
  ): Promise<Job<TPayload, TResult>[]> {
    const merged = items.map((item) => ({
      name: item.name,
      data: item.data,
      options: this.mergeOptions(item.options),
    }));
    return this.driver.enqueueBulk<TPayload>(this.name, merged) as Promise<
      Job<TPayload, TResult>[]
    >;
  }

  getJob(id: string): Promise<Job<TPayload, TResult> | undefined> {
    return this.driver.getJob<TPayload>(this.name, id) as Promise<
      Job<TPayload, TResult> | undefined
    >;
  }

  removeJob(id: string): Promise<boolean> {
    return this.driver.removeJob(this.name, id);
  }

  counts(): Promise<QueueCounts> {
    return this.driver.counts(this.name);
  }

  drain(): Promise<void> {
    return this.driver.drain(this.name);
  }

  pause(): Promise<void> {
    return this.driver.pause(this.name);
  }

  resume(): Promise<void> {
    return this.driver.resume(this.name);
  }

  isPaused(): Promise<boolean> {
    return this.driver.isPaused(this.name);
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<QueueHealthStatus> {
    const start = performance.now();
    try {
      const ok = await raceWithTimeout(
        Promise.resolve(
          typeof this.driver.ping === "function" ? this.driver.ping() : true,
        ),
        timeoutMs,
      );
      return {
        ok,
        latencyMs: Number((performance.now() - start).toFixed(2)),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Number((performance.now() - start).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
