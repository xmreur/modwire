import { Injectable } from "../container/provider.ts";
import { ModwireError } from "../core/errors.ts";
import type { OnModuleDestroy, OnModuleInit } from "../core/types.ts";
import {
  isDatabaseAdapter,
  type DatabaseAdapter,
  type DatabaseHealthStatus,
  type DatabaseTransaction,
  type ExecuteResult,
  type NeoOrmClientLike,
  type QueryResult,
  type SqlParam,
} from "./types.ts";

export interface DatabaseRetryOptions {
  /** Total connection attempts before failing startup (default: `1`, no retries). */
  readonly attempts?: number;
  /** Initial delay between retry attempts in milliseconds (default: `500`). */
  readonly delayMs?: number;
  /** Exponential backoff multiplier applied after each failed attempt (default: `2`). */
  readonly backoffMultiplier?: number;
}

export interface DatabaseHooks<TClient = unknown> {
  readonly connectOnInit?: boolean;
  readonly closeOnDestroy?: boolean;
  readonly retry?: DatabaseRetryOptions;
  readonly onConnect?: (client: TClient) => void | Promise<void>;
  readonly onClose?: (client: TClient) => void | Promise<void>;
  readonly healthCheck?: (client: TClient) => boolean | Promise<boolean>;
}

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
      reject(new Error(`Health check timed out after ${timeoutMs}ms`));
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
 * Unified injectable database handle managing connection lifecycle (`OnModuleInit` /
 * `OnModuleDestroy`), timed health checks (`ping(timeoutMs)`), direct SQL methods
 * (when backed by a `DatabaseAdapter`), and typed ORM client access (`db.client`
 * for NeoORM, Prisma, Drizzle, and TypeORM).
 */
@Injectable()
export class Database<TClient = DatabaseAdapter>
  implements OnModuleInit, OnModuleDestroy
{
  readonly client: TClient;
  // Stored as DatabaseHooks<never> so Database<TClient> remains covariant in TClient.
  private readonly hooks: DatabaseHooks<never>;
  private connected = false;

  constructor(client: TClient, hooks: DatabaseHooks<TClient> = {}) {
    this.client = client;
    this.hooks = hooks;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async onModuleInit(): Promise<void> {
    if (this.hooks.connectOnInit === false) {
      return;
    }
    const maxAttempts = Math.max(1, Math.floor(this.hooks.retry?.attempts ?? 1));
    const baseDelayMs = Math.max(0, this.hooks.retry?.delayMs ?? 500);
    const multiplier = Math.max(1, this.hooks.retry?.backoffMultiplier ?? 2);

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.connectOnce();
        this.connected = true;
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

  private async connectOnce(): Promise<void> {
    if (this.hooks.onConnect) {
      await this.hooks.onConnect(this.client as never);
      return;
    }
    if (isDatabaseAdapter(this.client)) {
      await this.client.connect();
      return;
    }
    const maybeClient = this.client as NeoOrmClientLike | null | undefined;
    if (typeof maybeClient?.connect === "function") {
      await maybeClient.connect();
    } else if (typeof maybeClient?.$connect === "function") {
      await maybeClient.$connect();
    } else if (typeof maybeClient?.initialize === "function") {
      if (!maybeClient.isInitialized) {
        await maybeClient.initialize();
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.hooks.closeOnDestroy === false) {
      return;
    }
    try {
      if (this.hooks.onClose) {
        await this.hooks.onClose(this.client as never);
        return;
      }
      if (isDatabaseAdapter(this.client)) {
        await this.client.close();
        return;
      }
      const maybeClient = this.client as NeoOrmClientLike | null | undefined;
      if (typeof maybeClient?.close === "function") {
        await maybeClient.close();
      } else if (typeof maybeClient?.disconnect === "function") {
        await maybeClient.disconnect();
      } else if (typeof maybeClient?.$disconnect === "function") {
        await maybeClient.$disconnect();
      } else if (typeof maybeClient?.destroy === "function") {
        if (maybeClient.isInitialized !== false) {
          await maybeClient.destroy();
        }
      } else if (typeof maybeClient?.$client?.end === "function") {
        await maybeClient.$client.end();
      } else if (typeof maybeClient?.$client?.close === "function") {
        await maybeClient.$client.close();
      }
    } finally {
      this.connected = false;
    }
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<DatabaseHealthStatus> {
    const start = performance.now();
    try {
      const ok = await raceWithTimeout(this.runHealthCheck(), timeoutMs);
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

  private async runHealthCheck(): Promise<boolean> {
    if (this.hooks.healthCheck) {
      return await this.hooks.healthCheck(this.client as never);
    }
    if (isDatabaseAdapter(this.client)) {
      return await this.client.ping();
    }
    const maybeClient = this.client as NeoOrmClientLike | null | undefined;
    if (typeof maybeClient?.ping === "function") {
      return await maybeClient.ping();
    }
    // Prisma: $queryRawUnsafe("SELECT 1")
    if (typeof maybeClient?.$queryRawUnsafe === "function") {
      await maybeClient.$queryRawUnsafe("SELECT 1");
      return true;
    }
    // NeoORM: execute({ text: "SELECT 1", params: [] })
    if (
      typeof maybeClient?.execute === "function" &&
      typeof maybeClient?.$disconnect === "function"
    ) {
      await maybeClient.execute({ text: "SELECT 1", params: [] });
      return true;
    }
    // TypeORM DataSource: query("SELECT 1")
    if (typeof maybeClient?.query === "function") {
      await maybeClient.query("SELECT 1");
      return true;
    }
    // Drizzle >= 0.34 underlying driver ($client)
    if (maybeClient?.$client) {
      if (typeof maybeClient.$client.unsafe === "function") {
        await maybeClient.$client.unsafe("SELECT 1");
        return true;
      }
      if (typeof maybeClient.$client.query === "function") {
        const res = maybeClient.$client.query("SELECT 1");
        if (res && typeof (res as { get?: unknown }).get === "function") {
          (res as { get: () => unknown }).get();
        } else {
          await res;
        }
        return true;
      }
      if (typeof maybeClient.$client.prepare === "function") {
        maybeClient.$client.prepare("SELECT 1").get();
        return true;
      }
    }
    return this.connected;
  }

  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    return this.requireAdapter("query").query<TRow>(sql, params);
  }

  queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    return this.requireAdapter("queryOne").queryOne<TRow>(sql, params);
  }

  execute(sql: string, params?: readonly SqlParam[]): Promise<ExecuteResult> {
    return this.requireAdapter("execute").execute(sql, params);
  }

  transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.requireAdapter("transaction").transaction(fn);
  }

  private requireAdapter(method: string): DatabaseAdapter {
    if (!isDatabaseAdapter(this.client)) {
      throw new ModwireError(
        "DATABASE_NOT_ADAPTER",
        `db.${method}() requires a DatabaseAdapter (e.g. BunSqliteDriver, BunSqlDriver, PrismaAdapter, DrizzleAdapter, or TypeOrmAdapter). For raw ORM clients, use \`db.client\` or \`@InjectDb()\`.`,
      );
    }
    return this.client;
  }
}
