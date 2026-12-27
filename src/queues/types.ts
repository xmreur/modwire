export type JobStatus =
  | "waiting"
  | "delayed"
  | "active"
  | "completed"
  | "failed";

export interface BackoffOptions {
  /** `"fixed"` waits `delayMs` every retry; `"exponential"` waits `delayMs * 2 ** (attemptsMade - 1)`. */
  readonly type: "fixed" | "exponential";
  /** Base delay in milliseconds before retrying a failed job. */
  readonly delayMs: number;
}

export interface JobOptions {
  /** Custom job ID for deduplication / idempotency (if a waiting/delayed/active job with this ID exists, enqueue returns it). */
  readonly jobId?: string;
  /** Delay in milliseconds before the job becomes eligible for execution. */
  readonly delayMs?: number;
  /** Total attempts including initial run (default: `1`, no retries). */
  readonly attempts?: number;
  /** Retry backoff strategy when `attempts > 1`. */
  readonly backoff?: BackoffOptions;
  /** Lower number = higher priority (default: `0`). */
  readonly priority?: number;
  /** Per-attempt execution timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** When `true`, deletes the job record immediately after completion (default: `false`). */
  readonly removeOnComplete?: boolean;
  /** When `true`, deletes the job record immediately after exhausting all retries (default: `false`). */
  readonly removeOnFail?: boolean;
}

export interface Job<TPayload = unknown, TResult = unknown> {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly data: TPayload;
  status: JobStatus;
  attemptsMade: number;
  readonly maxAttempts: number;
  readonly priority: number;
  readonly createdAt: number;
  processedAt?: number;
  finishedAt?: number;
  delayUntil?: number;
  result?: TResult;
  failedReason?: string;
  readonly options: JobOptions;
}

export interface QueueJobInput<TPayload = unknown> {
  readonly name: string;
  readonly data: TPayload;
  readonly options?: JobOptions;
}

export interface QueueCounts {
  readonly waiting: number;
  readonly delayed: number;
  readonly active: number;
  readonly completed: number;
  readonly failed: number;
}

export interface QueueHealthStatus {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface QueueRetryOptions {
  /** Total driver connection attempts before failing startup (default: `1`). */
  readonly attempts?: number;
  /** Initial delay between connection retry attempts in milliseconds (default: `500`). */
  readonly delayMs?: number;
  /** Exponential backoff multiplier (default: `2`). */
  readonly backoffMultiplier?: number;
}

/**
 * Class-based DI worker contract for processing jobs from a queue.
 */
export interface QueueWorker<TPayload = unknown, TResult = unknown> {
  process(job: Job<TPayload, TResult>): Promise<TResult> | TResult;
  onCompleted?(
    job: Job<TPayload, TResult>,
    result: TResult,
  ): Promise<void> | void;
  onFailed?(job: Job<TPayload, TResult>, error: Error): Promise<void> | void;
}

/**
 * Inline function worker for simple queues that don't require DI.
 */
export type QueueWorkerFunction<TPayload = unknown, TResult = unknown> = (
  job: Job<TPayload, TResult>,
) => Promise<TResult> | TResult;

/**
 * Pluggable queue backend contract implemented by `MemoryQueueDriver`,
 * `RedisQueueDriver`, or any custom driver.
 */
export interface QueueDriver {
  enqueue<TPayload = unknown>(
    queue: string,
    name: string,
    data: TPayload,
    options?: JobOptions,
  ): Promise<Job<TPayload>>;
  enqueueBulk<TPayload = unknown>(
    queue: string,
    items: readonly QueueJobInput<TPayload>[],
  ): Promise<Job<TPayload>[]>;
  getJob<TPayload = unknown>(
    queue: string,
    id: string,
  ): Promise<Job<TPayload> | undefined>;
  removeJob(queue: string, id: string): Promise<boolean>;
  counts(queue: string): Promise<QueueCounts>;
  drain(queue: string): Promise<void>;
  pause(queue: string): Promise<void>;
  resume(queue: string): Promise<void>;
  isPaused(queue: string): Promise<boolean>;

  dequeue<TPayload = unknown>(
    queue: string,
  ): Promise<Job<TPayload> | undefined>;
  markCompleted<TPayload = unknown, TResult = unknown>(
    queue: string,
    job: Job<TPayload, TResult>,
    result: TResult,
  ): Promise<void>;
  markFailed<TPayload = unknown>(
    queue: string,
    job: Job<TPayload>,
    error: Error,
    retryDelayMs?: number,
  ): Promise<void>;

  connect?(): Promise<void> | void;
  close?(): Promise<void> | void;
  ping?(): Promise<boolean> | boolean;
  /** Optional push notification hook so workers wake immediately without polling. */
  subscribe?(queue: string, listener: () => void): () => void;
}
