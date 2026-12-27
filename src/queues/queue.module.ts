import {
  Injectable,
  type FactoryInjectSpec,
  type Provider,
} from "../container/provider.ts";
import { createToken, type InjectionToken } from "../container/token.ts";
import type {
  Constructor,
  OnModuleDestroy,
  OnModuleInit,
} from "../core/types.ts";
import { Module } from "../modules/module.ts";
import {
  MemoryQueueDriver,
  type MemoryQueueDriverOptions,
} from "./drivers/memory.driver.ts";
import { Queue } from "./queue.ts";
import {
  getQueueToken,
  QUEUE_CONFIG_TOKEN,
  QUEUE_DRIVER_TOKEN,
  type QueueGlobalConfig,
} from "./tokens.ts";
import type {
  JobOptions,
  QueueDriver,
  QueueRetryOptions,
  QueueWorker,
  QueueWorkerFunction,
} from "./types.ts";
import { QueueWorkerRunner } from "./worker.runner.ts";

export type QueueWorkerClass<TPayload = unknown, TResult = unknown> =
  Constructor<QueueWorker<TPayload, TResult>>;

export type QueueWorkerInput<TPayload = unknown, TResult = unknown> =
  | QueueWorkerClass<TPayload, TResult>
  | QueueWorkerFunction<TPayload, TResult>;

export function isQueueWorkerClass(
  input: QueueWorkerInput,
): input is QueueWorkerClass {
  return (
    typeof input === "function" &&
    typeof (input as { prototype?: { process?: unknown } }).prototype
      ?.process === "function"
  );
}

export interface QueueModuleOptions extends MemoryQueueDriverOptions {
  /** Custom `QueueDriver` (defaults to `MemoryQueueDriver`). */
  readonly driver?: QueueDriver | (() => QueueDriver | Promise<QueueDriver>);
  /** Default job options applied to all queues unless overridden per queue or per job. */
  readonly defaultJobOptions?: JobOptions;
  /** Set `false` on producer-only API servers to disable in-process workers (default: `true`). */
  readonly runWorkers?: boolean;
  /** Max time in ms to wait for active jobs during `app.close()` (default: `10_000`). */
  readonly shutdownTimeoutMs?: number;
  /** Connect driver on `app.init()` (default: `true`). */
  readonly connectOnInit?: boolean;
  /** Close driver on `app.close()` (default: `true`). */
  readonly closeOnDestroy?: boolean;
  /** Startup driver connection retry policy. */
  readonly retry?: QueueRetryOptions;
  /** Export driver & global config across all modules (recommended: `true`). */
  readonly global?: boolean;
}

export interface QueueAsyncOptions {
  readonly global?: boolean;
  readonly imports?: readonly Constructor[];
  readonly inject?: readonly (InjectionToken | FactoryInjectSpec)[];
  readonly useFactory: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
  ) => QueueModuleOptions | Promise<QueueModuleOptions>;
}

export interface QueueRegisterOptions<TPayload = unknown, TResult = unknown> {
  /** Unique queue name (injected via `@InjectQueue(name)`). */
  readonly name: string;
  /** Optional DI class `implements QueueWorker<T>` or inline `(job) => ...` function. */
  readonly worker?: QueueWorkerInput<TPayload, TResult>;
  /** Maximum concurrent jobs processed for this queue (default: `1`). */
  readonly concurrency?: number;
  /** Polling interval in ms for drivers without `subscribe()` (default: `250`). */
  readonly pollIntervalMs?: number;
  /** Queue-level default job options (merged with global `defaultJobOptions`). */
  readonly defaultJobOptions?: JobOptions;
  /** Modules required by a class `worker` (global modules are available automatically). */
  readonly imports?: readonly Constructor[];
  /** Additional providers required by a class `worker`. */
  readonly providers?: readonly Provider[];
  /** Export this queue globally across all modules. */
  readonly global?: boolean;
}

@Injectable()
class QueueDriverLifecycle implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly driver: QueueDriver,
    private readonly options: {
      readonly connectOnInit: boolean;
      readonly closeOnDestroy: boolean;
      readonly retry?: QueueRetryOptions;
    },
  ) {}

  async onModuleInit(): Promise<void> {
    if (
      !this.options.connectOnInit ||
      typeof this.driver.connect !== "function"
    ) {
      return;
    }

    const maxAttempts = Math.max(
      1,
      Math.floor(this.options.retry?.attempts ?? 1),
    );
    const baseDelayMs = Math.max(0, this.options.retry?.delayMs ?? 500);
    const multiplier = Math.max(
      1,
      this.options.retry?.backoffMultiplier ?? 2,
    );

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.driver.connect();
        return;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          const delay = Math.round(baseDelayMs * multiplier ** (attempt - 1));
          if (delay > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
      }
    }
    throw lastError;
  }

  async onModuleDestroy(): Promise<void> {
    if (
      !this.options.closeOnDestroy ||
      typeof this.driver.close !== "function"
    ) {
      return;
    }
    await this.driver.close();
  }
}

const QUEUE_LIFECYCLE_TOKEN = createToken<QueueDriverLifecycle>(
  "MODWIRE_QUEUE_LIFECYCLE",
);
const QUEUE_RESOLVED_OPTIONS_TOKEN = createToken<QueueModuleOptions>(
  "MODWIRE_QUEUE_RESOLVED_OPTIONS",
);

async function resolveDriver(options: QueueModuleOptions): Promise<QueueDriver> {
  if (options.driver === undefined) {
    return new MemoryQueueDriver({ maxHistory: options.maxHistory });
  }
  return typeof options.driver === "function"
    ? await options.driver()
    : options.driver;
}

function toGlobalConfig(options: QueueModuleOptions): QueueGlobalConfig {
  return {
    defaultJobOptions: options.defaultJobOptions ?? {},
    runWorkers: options.runWorkers ?? true,
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? 10_000,
  };
}

/**
 * Configures Modwire's background job queues and workers:
 * - `QueueModule.forRoot()` / `forRootAsync()` — configures the shared `QueueDriver` and defaults
 * - `QueueModule.register({ name, worker })` — registers a named `Queue<T>` and optional worker
 */
export class QueueModule {
  static forRoot(options: QueueModuleOptions = {}): Constructor {
    @Module({
      global: options.global ?? true,
      providers: [
        {
          provide: QUEUE_DRIVER_TOKEN,
          useFactory: () => resolveDriver(options),
        },
        {
          provide: QUEUE_CONFIG_TOKEN,
          useValue: toGlobalConfig(options),
        },
        {
          provide: QUEUE_LIFECYCLE_TOKEN,
          inject: [QUEUE_DRIVER_TOKEN],
          useFactory: (driver: QueueDriver) =>
            new QueueDriverLifecycle(driver, {
              connectOnInit: options.connectOnInit ?? true,
              closeOnDestroy: options.closeOnDestroy ?? true,
              retry: options.retry,
            }),
        },
      ],
      exports: [QUEUE_DRIVER_TOKEN, QUEUE_CONFIG_TOKEN],
    })
    class ConfiguredQueueRootModule {}

    return ConfiguredQueueRootModule;
  }

  static forRootAsync(options: QueueAsyncOptions): Constructor {
    @Module({
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers: [
        {
          provide: QUEUE_RESOLVED_OPTIONS_TOKEN,
          inject: options.inject ?? [],
          useFactory: (...args: unknown[]) => options.useFactory(...args),
        },
        {
          provide: QUEUE_DRIVER_TOKEN,
          inject: [QUEUE_RESOLVED_OPTIONS_TOKEN],
          useFactory: (resolved: QueueModuleOptions) => resolveDriver(resolved),
        },
        {
          provide: QUEUE_CONFIG_TOKEN,
          inject: [QUEUE_RESOLVED_OPTIONS_TOKEN],
          useFactory: (resolved: QueueModuleOptions) =>
            toGlobalConfig(resolved),
        },
        {
          provide: QUEUE_LIFECYCLE_TOKEN,
          inject: [QUEUE_DRIVER_TOKEN, QUEUE_RESOLVED_OPTIONS_TOKEN],
          useFactory: (driver: QueueDriver, resolved: QueueModuleOptions) =>
            new QueueDriverLifecycle(driver, {
              connectOnInit: resolved.connectOnInit ?? true,
              closeOnDestroy: resolved.closeOnDestroy ?? true,
              retry: resolved.retry,
            }),
        },
      ],
      exports: [QUEUE_DRIVER_TOKEN, QUEUE_CONFIG_TOKEN],
    })
    class ConfiguredAsyncQueueRootModule {}

    return ConfiguredAsyncQueueRootModule;
  }

  static register<TPayload = unknown, TResult = unknown>(
    options: QueueRegisterOptions<TPayload, TResult>,
  ): Constructor {
    const queueToken = getQueueToken<TPayload, TResult>(options.name);
    const runnerToken = createToken<QueueWorkerRunner>(
      `MODWIRE_QUEUE_RUNNER:${options.name}`,
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      {
        provide: queueToken,
        inject: [QUEUE_DRIVER_TOKEN, QUEUE_CONFIG_TOKEN],
        useFactory: (driver: QueueDriver, config: QueueGlobalConfig) =>
          new Queue<TPayload, TResult>(options.name, driver, {
            ...config.defaultJobOptions,
            ...(options.defaultJobOptions ?? {}),
          }),
      },
    ];

    if (options.worker) {
      if (isQueueWorkerClass(options.worker as QueueWorkerInput)) {
        const WorkerClass = options.worker as QueueWorkerClass<TPayload, TResult>;
        providers.push(WorkerClass, {
          provide: runnerToken,
          inject: [QUEUE_DRIVER_TOKEN, QUEUE_CONFIG_TOKEN, WorkerClass],
          useFactory: (
            driver: QueueDriver,
            config: QueueGlobalConfig,
            workerInstance: QueueWorker<TPayload, TResult>,
          ) =>
            new QueueWorkerRunner({
              queueName: options.name,
              driver,
              worker: workerInstance as QueueWorker,
              concurrency: options.concurrency,
              pollIntervalMs: options.pollIntervalMs,
              shutdownTimeoutMs: config.shutdownTimeoutMs,
              enabled: config.runWorkers,
            }),
        });
      } else {
        const workerFn = options.worker as QueueWorkerFunction<TPayload, TResult>;
        providers.push({
          provide: runnerToken,
          inject: [QUEUE_DRIVER_TOKEN, QUEUE_CONFIG_TOKEN],
          useFactory: (driver: QueueDriver, config: QueueGlobalConfig) =>
            new QueueWorkerRunner({
              queueName: options.name,
              driver,
              worker: workerFn as QueueWorkerFunction,
              concurrency: options.concurrency,
              pollIntervalMs: options.pollIntervalMs,
              shutdownTimeoutMs: config.shutdownTimeoutMs,
              enabled: config.runWorkers,
            }),
        });
      }
    }

    @Module({
      global: options.global,
      imports: options.imports ?? [],
      providers,
      exports: [queueToken],
    })
    class ConfiguredQueueModule {}

    return ConfiguredQueueModule;
  }
}
