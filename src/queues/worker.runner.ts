import type { OnModuleDestroy, OnModuleInit } from "../core/types.ts";
import type {
  BackoffOptions,
  Job,
  QueueDriver,
  QueueWorker,
  QueueWorkerFunction,
} from "./types.ts";

export interface QueueWorkerRunnerOptions {
  readonly queueName: string;
  readonly driver: QueueDriver;
  readonly worker: QueueWorker | QueueWorkerFunction;
  readonly concurrency?: number;
  readonly pollIntervalMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly enabled?: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

function computeRetryDelay(
  backoff: BackoffOptions | undefined,
  attemptsMade: number,
): number {
  if (!backoff || backoff.delayMs <= 0) return 0;
  if (backoff.type === "exponential") {
    return Math.round(backoff.delayMs * 2 ** Math.max(0, attemptsMade - 1));
  }
  return backoff.delayMs;
}

async function runWithTimeout<T>(
  fn: () => Promise<T> | T,
  timeoutMs: number | undefined,
): Promise<T> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await fn();
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Job timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    Promise.resolve()
      .then(fn)
      .then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

/**
 * Manages concurrent execution, retries, backoff, timeouts, and graceful
 * in-flight draining for a queue worker across `OnModuleInit` / `OnModuleDestroy`.
 */
export class QueueWorkerRunner implements OnModuleInit, OnModuleDestroy {
  private readonly queueName: string;
  private readonly driver: QueueDriver;
  private readonly worker: QueueWorker | QueueWorkerFunction;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly enabled: boolean;

  private readonly activeTasks = new Set<Promise<void>>();
  private running = false;
  private pumping = false;
  private unsubscribe: (() => void) | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: QueueWorkerRunnerOptions) {
    this.queueName = options.queueName;
    this.driver = options.driver;
    this.worker = options.worker;
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    this.pollIntervalMs = Math.max(
      10,
      Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.shutdownTimeoutMs = Math.max(
      0,
      Math.floor(options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS),
    );
    this.enabled = options.enabled ?? true;
  }

  onModuleInit(): void {
    if (!this.enabled) return;
    this.running = true;

    if (typeof this.driver.subscribe === "function") {
      this.unsubscribe = this.driver.subscribe(this.queueName, () => {
        void this.pump();
      });
    } else {
      this.pollTimer = setInterval(() => {
        void this.pump();
      }, this.pollIntervalMs);
    }

    // Drain any jobs already queued before startup
    void this.pump();
  }

  async onModuleDestroy(): Promise<void> {
    this.running = false;

    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }

    if (this.activeTasks.size === 0) return;

    const drainPromise = Promise.allSettled([...this.activeTasks]).then(
      () => undefined,
    );
    if (this.shutdownTimeoutMs <= 0) {
      await drainPromise;
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.shutdownTimeoutMs);
      drainPromise.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async pump(): Promise<void> {
    if (!this.running || this.pumping) return;
    this.pumping = true;
    try {
      while (this.running && this.activeTasks.size < this.concurrency) {
        const job = await this.driver.dequeue(this.queueName);
        if (!job) break;

        const task = this.executeJob(job);
        this.activeTasks.add(task);
        void task.finally(() => {
          this.activeTasks.delete(task);
          if (this.running) {
            void this.pump();
          }
        });
      }
    } finally {
      this.pumping = false;
    }
  }

  private async executeJob(job: Job): Promise<void> {
    try {
      const result = await runWithTimeout(
        () =>
          typeof this.worker === "function"
            ? this.worker(job)
            : this.worker.process(job),
        job.options.timeoutMs,
      );

      await this.driver.markCompleted(this.queueName, job, result);

      if (typeof this.worker !== "function" && this.worker.onCompleted) {
        await this.worker.onCompleted(job, result);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const canRetry = job.attemptsMade < job.maxAttempts;
      const retryDelayMs = canRetry
        ? computeRetryDelay(job.options.backoff, job.attemptsMade)
        : undefined;

      await this.driver.markFailed(this.queueName, job, error, retryDelayMs);

      if (
        !canRetry &&
        typeof this.worker !== "function" &&
        this.worker.onFailed
      ) {
        await this.worker.onFailed(job, error);
      }
    }
  }
}
