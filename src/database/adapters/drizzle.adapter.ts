import { ModwireError } from "../../core/errors.ts";
import type {
  DatabaseAdapter,
  DatabaseDialect,
  DatabaseTransaction,
  ExecuteResult,
  QueryResult,
  SqlParam,
} from "../types.ts";

/**
 * Structural subset of a Drizzle underlying driver (`pg.Pool`, `postgres.Sql`,
 * `mysql2.Pool`, `bun:sqlite`, `better-sqlite3`, or `Bun.SQL`).
 */
export interface DrizzleDriverLike {
  query?(sql: string, params?: unknown[]): unknown | Promise<unknown>;
  unsafe?(sql: string, params?: unknown[]): Promise<unknown>;
  prepare?(sql: string): {
    all?: (...params: unknown[]) => unknown[];
    get?: (...params: unknown[]) => unknown;
    run?: (...params: unknown[]) => {
      changes?: number;
      lastInsertRowid?: number | bigint;
    };
  };
  end?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

/**
 * Structural subset of a Drizzle ORM instance (zero runtime dependency on `drizzle-orm`).
 */
export interface DrizzleClientLike {
  readonly $client?: DrizzleDriverLike;
  execute?(query: unknown): Promise<unknown>;
  transaction?<T>(fn: (tx: DrizzleClientLike) => Promise<T>): Promise<T>;
}

export interface DrizzleAdapterOptions {
  readonly dialect?: DatabaseDialect;
  /** Optional explicit driver/pool handle if using Drizzle < 0.34 (which lacks `$client`). */
  readonly driver?: DrizzleDriverLike;
  /** Optional custom close callback (defaults to closing `$client` / `driver`). */
  readonly onClose?: () => void | Promise<void>;
}

function extractRows<TRow>(result: unknown): TRow[] {
  if (Array.isArray(result)) {
    return result as TRow[];
  }
  if (result && typeof result === "object" && "rows" in result) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) {
      return rows as TRow[];
    }
  }
  return [];
}

function extractExecuteResult(result: unknown): ExecuteResult {
  if (result && typeof result === "object") {
    const obj = result as {
      rowCount?: number;
      changes?: number;
      affectedRows?: number;
      count?: number;
      lastInsertRowid?: number | bigint;
      insertId?: number | bigint;
    };
    return {
      rowCount:
        obj.rowCount ?? obj.changes ?? obj.affectedRows ?? obj.count ?? 0,
      lastInsertRowId: obj.lastInsertRowid ?? obj.insertId,
    };
  }
  return { rowCount: 0 };
}

async function runDriverQuery<TRow>(
  driver: DrizzleDriverLike | undefined,
  sql: string,
  params?: readonly SqlParam[],
): Promise<QueryResult<TRow>> {
  const args = params ? [...params] : [];
  if (driver?.unsafe) {
    const res = await driver.unsafe(sql, args);
    const rows = extractRows<TRow>(res);
    return { rows, rowCount: rows.length };
  }
  if (driver?.prepare) {
    const stmt = driver.prepare(sql);
    if (stmt.all) {
      const rows = stmt.all(...args) as TRow[];
      return { rows, rowCount: rows.length };
    }
  }
  if (driver?.query) {
    const res = driver.query(sql, args);
    if (res && typeof (res as { all?: unknown }).all === "function") {
      const rows = (res as { all: (...a: unknown[]) => TRow[] }).all(...args);
      return { rows, rowCount: rows.length };
    }
    const awaited = await res;
    const rows = extractRows<TRow>(awaited);
    return { rows, rowCount: rows.length };
  }
  throw new ModwireError(
    "DRIZZLE_DRIVER_UNAVAILABLE",
    `DrizzleAdapter requires an underlying driver ($client or options.driver) to run raw SQL queries.`,
  );
}

async function runDriverExecute(
  driver: DrizzleDriverLike | undefined,
  sql: string,
  params?: readonly SqlParam[],
): Promise<ExecuteResult> {
  const args = params ? [...params] : [];
  if (driver?.unsafe) {
    const res = await driver.unsafe(sql, args);
    return extractExecuteResult(res);
  }
  if (driver?.prepare) {
    const stmt = driver.prepare(sql);
    if (stmt.run) {
      return extractExecuteResult(stmt.run(...args));
    }
  }
  if (driver?.query) {
    const res = driver.query(sql, args);
    if (res && typeof (res as { run?: unknown }).run === "function") {
      return extractExecuteResult(
        (res as { run: (...a: unknown[]) => unknown }).run(...args),
      );
    }
    return extractExecuteResult(await res);
  }
  throw new ModwireError(
    "DRIZZLE_DRIVER_UNAVAILABLE",
    `DrizzleAdapter requires an underlying driver ($client or options.driver) to run raw SQL statements.`,
  );
}

/**
 * Zero-dependency `DatabaseAdapter` wrapper for Drizzle ORM instances.
 *
 * Works with `DatabaseModule.forRoot(new DrizzleAdapter(drizzleDb), { global: true })`
 * — automatically pings and closes the underlying `$client` (or `options.driver`).
 */
export class DrizzleAdapter<
  TDrizzle extends DrizzleClientLike = DrizzleClientLike,
> implements DatabaseAdapter
{
  readonly dialect: DatabaseDialect;
  readonly drizzle: TDrizzle;
  private readonly driver: DrizzleDriverLike | undefined;
  private readonly onCloseHook: (() => void | Promise<void>) | undefined;

  constructor(drizzle: TDrizzle, options: DrizzleAdapterOptions = {}) {
    this.drizzle = drizzle;
    this.dialect = options.dialect ?? "postgres";
    this.driver = options.driver ?? drizzle.$client;
    this.onCloseHook = options.onClose;
  }

  async connect(): Promise<void> {
    if (this.driver) {
      await this.ping();
    }
  }

  async close(): Promise<void> {
    if (this.onCloseHook) {
      await this.onCloseHook();
      return;
    }
    if (this.driver?.end) {
      await this.driver.end();
    } else if (this.driver?.close) {
      await this.driver.close();
    }
  }

  async ping(): Promise<boolean> {
    await runDriverQuery(this.driver, "SELECT 1");
    return true;
  }

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    return runDriverQuery<TRow>(this.driver, sql, params);
  }

  async queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    const res = await this.query<TRow>(sql, params);
    return res.rows[0] ?? null;
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<ExecuteResult> {
    return runDriverExecute(this.driver, sql, params);
  }

  async transaction<T>(
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    if (!this.drizzle.transaction) {
      throw new ModwireError(
        "DRIZZLE_TRANSACTION_UNSUPPORTED",
        `Drizzle client does not expose a transaction() method.`,
      );
    }
    const wrapTx = (drizzleTx: DrizzleClientLike): DatabaseTransaction => {
      const txDriver = drizzleTx.$client ?? this.driver;
      const handle: DatabaseTransaction = {
        query: (sql, params) => runDriverQuery(txDriver, sql, params),
        queryOne: async (sql, params) => {
          const res = await runDriverQuery(txDriver, sql, params);
          return (res.rows[0] ?? null) as never;
        },
        execute: (sql, params) => runDriverExecute(txDriver, sql, params),
        transaction: (nestedFn) => {
          if (drizzleTx.transaction) {
            return drizzleTx.transaction((nested) => nestedFn(wrapTx(nested)));
          }
          return nestedFn(handle);
        },
      };
      return handle;
    };

    return this.drizzle.transaction((drizzleTx) => fn(wrapTx(drizzleTx)));
  }
}
